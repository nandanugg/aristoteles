import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { openPageProject, receiveProjectPayload, replaceProjectSnapshot } from '../../../../adapters/web/app/project-state.ts'
import { projectEvents } from '../../../../adapters/web/project.ts'
import { open, withJournal } from '../../../../src/store/project.probe.ts'
import { toWorking } from '../../../../src/store/task.probe.ts'
import { Name, Projection, ProposalValue, ReadPosition, StoredEvents, type Of, type StoredEvent } from '../../../schema/project.ts'
import { journalGuidance, type Journal } from '../../../services/project.ts'
import { foldWithHistory, readPosition } from '../../../state/project.ts'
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
// beside the whole journal and shared guidance, and an event batch is the encoded stored events.
const Snapshot = Schema.Struct({ project: Projection, events: StoredEvents, guidance: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Unknown })) })
const encodeSnapshot = Schema.encodeSync(Snapshot)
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
