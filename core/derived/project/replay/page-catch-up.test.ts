import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { openPageProject, receiveProjectPayload, replaceProjectSnapshot } from '../../../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot } from '../../../../adapters/web/project.ts'
import { open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { artifactQuote, resultInput, send, taskLine, toWorking } from '../../../../src/store/task.probe.ts'
import { observeSession } from '../../../actions/staff-session.ts'
import type { Journal } from '../../../services/project.ts'
import { Name, Projection, ProposalValue, QuestionKey, ReadPosition, StoredEvents, TaskKey, type Of, type Project, type StoredEvent } from '../../../schema/project.ts'
import { continuingBatch, fold, foldWithHistory, readPosition } from '../../../state/project.ts'
import { integer, readTrace, record, registeredChecks } from './driver.ts'
import { picked } from './itf.probe.ts'

const check = 'pageCatchUp'
const kinds = ['success', 'fault', 'mutant'] as const
const root = resolve(import.meta.dir, '../../../..')
const modelFile = join(root, 'core/model/checks/pageCatchUp.qnt')
const traceOf = (kind: (typeof kinds)[number]) =>
  join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz')
// The traces carry the root case's revision, so a partial regeneration cannot pass.
const modelRevision = () => {
  const revision = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, 'model-revision.ts'), modelFile], { cwd: root },
  )
  if (revision.exitCode !== 0) throw new Error(revision.stderr.toString())
  return revision.stdout.toString().trim()
}
// The page receives the same JSON the server writes: a snapshot is the folded project
// beside the whole journal, and an event batch is the encoded stored events. The
// deterministic test below checks this mirror against the server's own snapshot JSON.
const Snapshot = Schema.Struct({ project: Projection, events: StoredEvents, guidance: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Unknown })) })
const encodeSnapshot = Schema.encodeSync(Snapshot)
// The server carries the shared guidance snapshot beside the journal, and the page folds
// with it; the witness keeps the server's own JSON whole.
const snapshotPayload = (journal: Journal) =>
  Effect.flatMap(projectSnapshot(journal), (response) =>
    Effect.promise(async () => {
      return (await response.json()) as ReturnType<typeof encodeSnapshot>
    }))
const eventsPayload = (journal: Journal, after: number) =>
  Effect.flatMap(projectEvents(journal, ReadPosition.make(after)), (response) =>
    Effect.promise(async () => {
      const body = await response.json() as { events?: readonly unknown[] } | readonly unknown[]
      if (Array.isArray(body)) return body
      return (body as { events?: readonly unknown[] }).events ?? []
    }))
const snapshotAt = (
  events: readonly StoredEvent[], read: number,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
) => {
  const kept = events.filter(({ number }) => number <= read)
  return encodeSnapshot({
    project: Result.getOrThrow(foldWithHistory(kept, null, guidance)).state, events: kept,
    guidance: [...guidance].map(([key, value]) => ({ key, value: Schema.encodeSync(ProposalValue)(value) })),
  })
}
const drop = (journal: Journal, state: Project) => ownerInput(journal, {
  ...taskLine, read: state.read, move: 'drop',
  input: { why: 'The intended work has changed.', found: { _tag: 'NotStarted', evidence: [artifactQuote] } },
})

// The page asks for the next events; a batch that starts at the read continues it, and
// only an overlapped batch may be empty. A front gap names a read the journal no longer
// serves, and a hole or repeat is refused before anything is folded.
test('a batch continues only from the next event', () => {
  const event = (number: number) => ({ number } as never)
  const at = ReadPosition.make(2)
  expect(Result.getOrThrow(continuingBatch(at, [event(1), event(2)]))).toEqual([])
  expect(Result.getOrThrow(continuingBatch(at, [event(2), event(3), event(4)]))).toEqual([event(3), event(4)])
  expect(continuingBatch(at, [event(4)])).toMatchObject({ _tag: 'Failure', failure: { code: 'Stale' } })
  expect(continuingBatch(at, [event(3), event(5)])).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
  expect(continuingBatch(at, [event(3), event(4), event(4)])).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
})

test('the snapshot and event responses are never cached', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const snapshot = yield* projectSnapshot(journal)
    const events = yield* projectEvents(journal, ReadPosition.make(0))
    expect(snapshot.headers.get('cache-control')).toBe('no-store')
    expect(events.headers.get('cache-control')).toBe('no-store')
  }))),
))

test('an incomplete multi-line batch is refused whole and recovered from the snapshot', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const first = (yield* toWorking(journal)).state
    const other = TaskKey.make('task:continue')
    const sent = (yield* send(journal, first.read, other)).state
    const working = (yield* staffInput(journal, { line: 'Task', key: other, read: sent.read, move: 'next', input: {} })).state
    const pending = (yield* drop(journal, working)).state
    const paused = (yield* observeSession(journal, pending, session.key, 'Paused')).state
    const resumed = (yield* observeSession(journal, paused, session.key, 'Live')).state
    const resumedSnapshot = yield* snapshotPayload(journal)
    const stale = yield* Effect.result(staffInput(journal, { ...resultInput(paused.read), key: other }))
    expect(stale).toMatchObject({ _tag: 'Failure', failure: { code: 'Stale' } })
    const ended = yield* observeSession(journal, resumed, session.key, 'Ended')
    expect(ended.following.map(({ move }) => move)).toEqual(['close', 'restart'])

    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const before = ended.state.read
    const batch = [ended.event, ...ended.following]
    expect(batch).toHaveLength(3)
    expect(batch.map(({ number }) => Number(number))).toEqual([resumed.read + 1, resumed.read + 2, resumed.read + 3])
    // The page opens and recovers through the server's own JSON: the fold of the events
    // it carries, not a projection alone.
    const endedSnapshot = yield* snapshotPayload(journal)
    const batchPayload = yield* eventsPayload(journal, resumed.read)
    expect(batchPayload).toHaveLength(3)
    expect(batchPayload.map((event: unknown) => Number((event as { number: unknown }).number)))
      .toEqual(batch.map(({ number }) => Number(number)))
    // The local mirror the witness replay uses is the server's own snapshot JSON.
    expect(snapshotAt(events, resumed.read, journalGuidance(journal).snapshot())).toEqual(resumedSnapshot)
    expect(snapshotAt(events, before, journalGuidance(journal).snapshot())).toEqual(endedSnapshot)
    const page = Result.getOrThrow(openPageProject(resumedSnapshot, () => {}))
    const shown = page.current()
    if (!shown) throw new Error('Expected the resumed Project')

    // A first gap names the wrong next event and leaves the page untouched.
    expect(receiveProjectPayload(page, batchPayload.slice(1))).toMatchObject({
      _tag: 'Failure', failure: { code: 'Stale' },
    })
    expect(page.current()).toEqual(shown)
    // A hole in the middle is refused whole, not applied up to the hole.
    expect(receiveProjectPayload(page, [batchPayload[0], batchPayload[2]])).toMatchObject({
      _tag: 'Failure', failure: { code: 'InvalidInput' },
    })
    expect(page.current()).toEqual(shown)
    // A reordered batch begins after its own first event.
    expect(receiveProjectPayload(page, [batchPayload[1], batchPayload[0], batchPayload[2]])).toMatchObject({
      _tag: 'Failure', failure: { code: 'Stale' },
    })
    expect(page.current()).toEqual(shown)
    // A repeated event is not a continuation.
    expect(receiveProjectPayload(page, [batchPayload[0], batchPayload[0], batchPayload[1], batchPayload[2]])).toMatchObject({
      _tag: 'Failure', failure: { code: 'InvalidInput' },
    })
    expect(page.current()).toEqual(shown)

    // The whole batch advances to the authoritative fold, never past a skipped event.
    const complete = receiveProjectPayload(page, batchPayload)
    expect(Result.isSuccess(complete)).toBe(true)
    expect(page.current()).toEqual(ended.state)
    expect(page.events()).toEqual(events.filter(({ number }) => number <= before))
    expect(Result.getOrThrow(fold(events, null, journalGuidance(journal).snapshot()))).toEqual(ended.state)

    // An older snapshot is refused; an equal snapshot reinstalls the same facts.
    const older = replaceProjectSnapshot(page, resumedSnapshot)
    expect(older).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    expect(page.current()).toEqual(ended.state)
    expect(Result.getOrThrow(replaceProjectSnapshot(page, endedSnapshot))).toEqual(ended.state)
    expect(page.current()).toEqual(ended.state)

    // An unopened page accepts an unopened snapshot as a no-op.
    const unopenedPayload = encodeSnapshot({ project: null, events: [], guidance: [] })
    const unopened = Result.getOrThrow(openPageProject(unopenedPayload, () => {}))
    expect(Result.getOrThrow(replaceProjectSnapshot(unopened, unopenedPayload))).toBeNull()
    expect(unopened.current()).toBeNull()

    // A gapped batch recovers from the journal snapshot at the authoritative read.
    const gapped = Result.getOrThrow(openPageProject(resumedSnapshot, () => {}))
    expect(receiveProjectPayload(gapped, batchPayload.slice(1))).toMatchObject({
      _tag: 'Failure', failure: { code: 'Stale' },
    })
    expect(Result.getOrThrow(replaceProjectSnapshot(gapped, endedSnapshot))).toEqual(ended.state)
    expect(gapped.current()).toEqual(ended.state)

    // A newer snapshot installs; a later read moves the page on.
    const later = (yield* ownerInput(journal, {
      read: before, line: 'Question', owner: { _tag: 'Project' }, key: QuestionKey.make('question:later'),
      move: 'open', input: { to: { _tag: 'Human' }, text: 'Later?', expects: { _tag: 'ShortAnswer' } },
    })).state
    const newer = replaceProjectSnapshot(page, yield* snapshotPayload(journal))
    expect(Result.isSuccess(newer)).toBe(true)
    expect(page.current()).toEqual(later)
    expect(readPosition(page.current())).toBe(later.read)
  }))),
))

for (const kind of kinds) test('page catch-up witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    yield* toWorking(journal)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    expect(events.length).toBeGreaterThan(3)
    const trace = readTrace(traceOf(kind), check, kind)
    expect(trace.modelRevision).toBe(modelRevision())
    expect(registeredChecks(root)).toContain(check)
    const actions = trace.states.map(({ action }) => action)
    if (kind === 'success') {
      expect(actions).toEqual(['init', 'disconnect', 'replace'])
      expect(integer(picked(trace.states[2]!.picks.read)!)).toBeGreaterThan(0)
    }
    if (kind === 'fault') expect(actions).toEqual(['init', 'gap', 'replace'])
    const page = Result.getOrThrow(openPageProject(snapshotAt(events, 0, journalGuidance(journal).snapshot()), () => {}))
    let blocked = false
    for (const step of trace.states.slice(1)) {
      const model = record(step.state)
      const modelRead = integer(record(model.page!).read)
      if (step.action === 'receive') {
        const first = integer(picked(step.picks.first)!)
        const last = integer(picked(step.picks.last)!)
        const batch = (yield* eventsPayload(journal, first - 1))
          .filter((event) => Number((event as { number: unknown }).number) <= last)
        expect(Result.isSuccess(receiveProjectPayload(page, batch))).toBe(true)
      } else if (step.action === 'replace') {
        const read = integer(picked(step.picks.read)!)
        const readBefore = readPosition(page.current())
        const replaced = replaceProjectSnapshot(page, snapshotAt(events, read, journalGuidance(journal).snapshot()))
        if (read < readBefore) {
          // The mutant installs a delayed older snapshot; the page keeps the newer facts.
          expect(replaced).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
          blocked = kind === 'mutant'
          break
        }
        expect(Result.isSuccess(replaced)).toBe(true)
      } else if (step.action === 'gap') {
        const first = integer(picked(step.picks.first)!)
        const readBefore = readPosition(page.current())
        const batch = (yield* eventsPayload(journal, first - 1))
          .filter((event) => Number((event as { number: unknown }).number) <= 3)
        expect(receiveProjectPayload(page, batch)).toMatchObject({
          _tag: 'Failure', failure: { code: 'Stale' },
        })
        expect(readPosition(page.current())).toBe(readBefore)
      } else if (step.action === 'submit') {
        // The model only submits at an older read; the page already shows the newer one.
        expect(integer(picked(step.picks.basis)!)).toBeLessThan(readPosition(page.current()))
      } else if (step.action === 'disconnect') {
        // The page keeps the projection it shows; the next replace catches up.
        expect(Number(readPosition(page.current()))).toBe(modelRead)
        expect(page.events()).toHaveLength(modelRead)
      } else throw new Error('Unexpected page catch-up action: ' + step.action)
      expect(Number(readPosition(page.current()))).toBe(modelRead)
      expect(page.events()).toHaveLength(modelRead)
    }
    expect(blocked).toBe(kind === 'mutant')
  }))),
))
