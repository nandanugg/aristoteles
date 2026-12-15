import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { startChild } from '../../../actions/staff-session.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  ActMove, FoundField, Brief, Markdown, Name, PartDraft, Rationale, ReadPosition, RelayedActKey, Summary, TaskKey, Words,
  boundHostSession, type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { acceptSettings, settingsValue } from '../../../../src/store/proposal.probe.ts'
import {
  activateTasks, artifactQuote, promptDirection, reportReview, send,
} from '../../../../src/store/task.probe.ts'
import { readTrace } from './driver.ts'
import { picked } from './itf.probe.ts'

const check = 'relayedAct'
const kinds = ['success', 'fault', 'mutant'] as const
const root = join(import.meta.dir, 'traces')
const taskFrom = (name: string) => TaskKey.make('task:' + name)
const why = (text: string) => Rationale.make(text)
const words = (text: string) => Markdown.make(text)
const actKey = (name: string) => RelayedActKey.make('act:' + name)
const foundNow = Schema.decodeUnknownSync(FoundField)({ _tag: 'NotStarted', evidence: [artifactQuote] })
const part = (key: Of<typeof TaskKey>) => ({
  task: key, name: Name.make(String(key)),
  summary: Summary.make({ lead: Words.make('Do the part.'), points: [Words.make('It fits one attempt.')] }),
  brief: Brief.make('Do the part.'),
  stage: Name.make('Write'), reviewer: 'role:pipeline' as Of<typeof PartDraft>['reviewer'], order: { _tag: 'Independent' as const },
  why: why('This fits one attempt.'), labels: [], artifact: { _tag: 'None' as const },
})
const partitionFor = (cycle: number) => ({
  why: why('One part per section.'), reviewFit: why('One review.'),
  parts: [part(taskFrom('part-a-' + cycle)), part(taskFrom('part-b-' + cycle))] as const,
})

const binding = (project: Project) => {
  const current = boundHostSession(project)
  if (!current) throw new Error('Expected the bound host session')
  return current
}
const hostIn = (journal: Journal, project: Project, input: unknown) => submit(journal, input).pipe(
  Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session: binding(project) } as const) }),
)
const refused = (result: Result.Result<unknown, unknown>) => Result.isFailure(result)

type Fixture = { readonly state: Project; readonly raised: Of<typeof TaskKey>; readonly judged: Of<typeof TaskKey> }

const fresh = (journal: Journal, project: Project, cycle: number) => Effect.gen(function* () {
  const raised = taskFrom('raised-' + cycle)
  const judged = taskFrom('judged-' + cycle)
  const sent = yield* send(journal, project.read, raised)
  const began = yield* staffInput(journal, { read: sent.state.read, line: 'Task', key: raised, move: 'next', input: {} })
  const reported = yield* staffInput(journal, { read: began.state.read, line: 'Task', key: raised, move: 'next', input: {
    attempt: 1, answer: 'Result', files: [{ path: 'output', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
  } })
  const queued = yield* recordTaskCommands(journal, raised, reported.state.read, [])
  const assigned = yield* startChild(journal, queued.state, raised, session, 'Review')
  const returned = yield* reportReview(journal, assigned.state, 'Breaks', { line: 'Task', key: raised })
  const other = yield* send(journal, returned.state.read, judged)
  const judgedRaised = yield* staffInput(journal, { read: other.state.read, line: 'Task', key: judged, move: 'tooBig',
    input: { reason: 'TooBig', why: why('This is too broad.') } })
  return { state: judgedRaised.state, raised, judged } as Fixture
})

const moveFor = (recorded: string, target: Of<typeof TaskKey>, cycle: number): Of<typeof ActMove> => {
  switch (recorded) {
    case 'TakeAsIs': return { _tag: 'TakeAsIs', task: target, why: why('Enough.') }
    case 'Drop': return { _tag: 'Drop', task: target, why: why('Stop it.'), found: foundNow }
    case 'Split': return { _tag: 'Split', task: target, partition: partitionFor(cycle) }
    default: throw new Error('Unexpected recorded move: ' + recorded)
  }
}

for (const kind of kinds) test('relayed act replay — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state, promptDirection)
    const active = yield* acceptSettings(journal, started, settingsValue(0))
    let fixture: Fixture = yield* fresh(journal, active, 0)
    let current = fixture.state
    let lastKey: Of<typeof RelayedActKey> | undefined
    let lastMove: Of<typeof ActMove> | undefined
    let staleRead: Of<typeof ReadPosition> | undefined
    let status = 'Idle'
    let wrong = false
    let refusedOnce = false
    let guardedFault = false
    const moves = new Map<string, Of<typeof ActMove>>()
    const flags = { duplicate: false, stale: false, forged: false, outOfOrder: false }
    const trace = readTrace(join(root, check + '-' + kind + '.itf.json.gz'), check, kind)
    let step = 0
    let previous = trace.states[0]!.state
    for (const state of trace.states.slice(1)) {
      step += 1
      const expected = state.state
      const expectedStatus = typeof expected.status === 'string' ? expected.status
        : String((expected.status as { readonly tag: string }).tag)
      const wasAvailable = previous.available === true
      switch (state.action) {
        case '': break
        case 'applyMove': {
          const recorded = String(picked(state.picks.recorded))
          const key = actKey((wasAvailable ? 'apply-' : 'refused-') + step)
          const target = wasAvailable
            ? (recorded === 'Split' ? fixture.judged : fixture.raised)
            : taskFrom('missing-' + step)
          const move = moveFor(recorded, target, step)
          const result = yield* Effect.result(hostIn(journal, current, { read: current.read, line: 'Act', key,
            move: 'relay', input: { words: words('The owner said so.'), move } }))
          if (!wasAvailable) {
            expect(refused(result)).toBe(true)
            refusedOnce = true
            break
          }
          expect(Result.isSuccess(result)).toBe(true)
          const committed = Result.getOrThrow(result)
          const act = committed.state.acts.get(key)
          expect(act).toMatchObject({ move, phase: { _tag: 'Applied' } })
          expect(act?.move).toEqual(move)
          if (kind === 'mutant' && expected.wrong === true) {
            // Production applied the recorded move; the mutant model substitutes another.
            guardedFault = true
            break
          }
          current = committed.state
          lastKey = key
          lastMove = move
          status = 'Applied'
          moves.set(key, move)
          break
        }
        case 'moveChanges': {
          staleRead = current.read
          const raised = current.tasks.get(fixture.raised)
          if (raised?.phase._tag !== 'Raised') throw new Error('Expected the raised task to change')
          current = (yield* staffInput(journal, { read: current.read, line: 'Task', key: fixture.raised,
            move: 'assess', input: { missed: 'Staff', why: why('The cause.') } })).state
          break
        }
        case 'lateRelay': {
          if (!staleRead) throw new Error('A late relay needs a changed basis')
          const key = actKey('late-' + step)
          const move: Of<typeof ActMove> = { _tag: 'Drop', task: fixture.raised, why: why('Stop it.'), found: foundNow }
          const result = yield* Effect.result(hostIn(journal, current, { read: staleRead, line: 'Act', key,
            move: 'relay', input: { words: words('Again.'), move } }))
          expect(refused(result)).toBe(true)
          expect(Result.isFailure(result) && result.failure.code).toBe('Stale')
          flags.outOfOrder = true
          flags.stale = true
          break
        }
        case 'forgedRelay': {
          const move: Of<typeof ActMove> = { _tag: 'Drop', task: fixture.raised, why: why('Stop it.'), found: foundNow }
          const result = yield* Effect.result(ownerInput(journal, { read: current.read, line: 'Act', key: actKey('forged-' + step),
            move: 'relay', input: { words: words('I said so.'), move } }))
          expect(refused(result)).toBe(true)
          expect(Result.isFailure(result) && result.failure.code).toBe('WrongActor')
          flags.forged = true
          break
        }
        case 'duplicateRelay': {
          if (!lastKey || !lastMove) throw new Error('A duplicate relay needs an applied act')
          const result = yield* Effect.result(hostIn(journal, current, { read: current.read, line: 'Act', key: lastKey,
            move: 'relay', input: { words: words('Again.'), move: lastMove } }))
          expect(refused(result)).toBe(true)
          flags.duplicate = true
          break
        }
        case 'reset': {
          fixture = yield* fresh(journal, current, step)
          current = fixture.state
          status = 'Idle'
          lastKey = undefined
          lastMove = undefined
          staleRead = undefined
          break
        }
        default: throw new Error('Unexpected relayed act action: ' + state.action)
      }
      if (guardedFault) break
      const observed = {
        status,
        applied: [...current.acts.values()].length,
        duplicate: flags.duplicate, stale: flags.stale, forged: flags.forged,
        outOfOrder: flags.outOfOrder, refused: refusedOnce, wrong,
      }
      expect(observed).toEqual({
        status: expectedStatus,
        applied: Number(expected.applied),
        duplicate: expected.duplicate === true, stale: expected.stale === true,
        forged: expected.forged === true, outOfOrder: expected.outOfOrder === true,
        refused: expected.refused === true, wrong: expected.wrong === true,
      })
      previous = expected
    }
    const acts = [...current.acts.values()]
    for (const act of acts) {
      const recorded = moves.get(act.key)
      if (recorded) expect(act.move).toEqual(recorded)
      expect(act.phase._tag).toBe('Applied')
    }
    if (kind === 'success') {
      expect(acts.some(({ phase }) => phase._tag === 'Applied')).toBe(true)
      expect(status).toBe('Applied')
    }
    if (kind === 'fault') expect(flags).toEqual({ duplicate: true, stale: true, forged: true, outOfOrder: true })
    if (kind === 'mutant') expect(guardedFault).toBe(true)
  }))),
))
