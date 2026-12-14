import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { startChild } from '../../../actions/staff-session.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  ActMove, FoundField, Brief, Markdown, Name, PartDraft, Rationale, ReadPosition, RelayedActKey, Risk, Summary, TaskKey, Words,
  boundHostSession, relayedRisk, type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { acceptSettings, settingsValue } from '../../../../src/store/proposal.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import {
  activateTasks, artifactQuote, promptDirection, reportReview, send,
} from '../../../../src/store/task.probe.ts'
import { integer, readTrace } from './driver.ts'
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
const accept = (journal: Journal, read: Of<typeof ReadPosition>, key: Of<typeof RelayedActKey>) =>
  ownerInput(journal, { read, line: 'Act', key, move: 'accept', input: {} })
const decline = (journal: Journal, read: Of<typeof ReadPosition>, key: Of<typeof RelayedActKey>) =>
  ownerInput(journal, { read, line: 'Act', key, move: 'decline', input: { why: why('Not now.') } })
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

type Status = 'Idle' | 'Asked' | 'Applied' | 'Declined'
type Flag = 'duplicate' | 'stale' | 'forged' | 'outOfOrder'

const observed = (project: Project, status: Status, flags: Readonly<Record<Flag, boolean>>, wrong: boolean) => {
  const acts = [...project.acts.values()]
  const capped = (n: number) => Math.min(n, 1)
  return {
    status, asks: capped(acts.filter(({ move }) => relayedRisk(move)._tag === 'Risky').length),
    direct: capped(acts.filter(({ phase, move }) => phase._tag === 'Applied' && relayedRisk(move)._tag === 'Direct').length),
    confirmed: capped(acts.filter(({ phase, move }) => phase._tag === 'Applied' && relayedRisk(move)._tag === 'Risky').length),
    duplicate: flags.duplicate, stale: flags.stale, forged: flags.forged, outOfOrder: flags.outOfOrder, wrong,
  }
}

for (const kind of kinds) test('relayed act replay — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const started = (yield* startWork(journal, yield* activateTasks(journal, opened.state, promptDirection))).state
    const active = yield* acceptSettings(journal, started, settingsValue(0))
    let fixture: Fixture = yield* fresh(journal, active, 0)
    let current = fixture.state
    let lastKey: Of<typeof RelayedActKey> | undefined
    let lastMove: Of<typeof ActMove> | undefined
    let everKey: Of<typeof RelayedActKey> | undefined
    let everMove: Of<typeof ActMove> | undefined
    let status: Status = 'Idle'
    let wrong = false
    let guardedFault = false
    const moves = new Map<string, Of<typeof ActMove>>()
    const flags: Record<Flag, boolean> = { duplicate: false, stale: false, forged: false, outOfOrder: false }
    const trace = readTrace(join(root, check + '-' + kind + '.itf.json.gz'), check, kind)
    let step = 0
    for (const state of trace.states.slice(1)) {
      step += 1
      const expected = state.state
      const statusValue = expected.status
      const expectedStatus = (typeof statusValue === 'string' ? statusValue
        : String((statusValue as { readonly tag: string }).tag)) as Status
      const actorValue = picked(state.picks.actor)
      const actor = typeof actorValue === 'number' ? actorValue : 0
      switch (state.action) {
        case '': break
        case 'relayReversible': {
          const key = actKey('rev-' + step)
          const move: Of<typeof ActMove> = { _tag: 'TakeAsIs', task: fixture.raised, why: why('Enough.') }
          const committed = yield* Effect.result(hostIn(journal, current, { read: current.read, line: 'Act', key,
            move: 'relay', input: { words: words('Take it as is.'), move } }))
          expect(Result.isSuccess(committed)).toBe(true)
          current = Result.getOrThrow(committed).state
          lastKey = key
          lastMove = move
          everKey = key
          everMove = move
          status = 'Applied'
          moves.set(key, move)
          break
        }
        case 'relayWide': {
          const key = actKey('wide-' + step)
          const move: Of<typeof ActMove> = { _tag: 'Drop', task: fixture.raised, why: why('Stop it.'), found: foundNow }
          const committed = yield* Effect.result(hostIn(journal, current, { read: current.read, line: 'Act', key,
            move: 'relay', input: { words: words('Drop it.'), move } }))
          expect(Result.isSuccess(committed)).toBe(true)
          const state = Result.getOrThrow(committed)
          expect(state.state.acts.get(key)?.phase._tag).toBe('Asked')
          expect(state.following).toEqual([])
          if (kind === 'mutant' && expectedStatus === 'Applied') {
            // The mutant applies a wide move without an ask. Production keeps it Asked.
            guardedFault = true
            break
          }
          current = state.state
          lastKey = key
          lastMove = move
          everKey = key
          everMove = move
          status = 'Asked'
          moves.set(key, move)
          break
        }
        case 'relayJudged': {
          const key = actKey('judged-' + step)
          const risk: Of<typeof Risk> = expectedStatus === 'Asked'
            ? { _tag: 'Risky', why: why('A split changes the tree.') } : { _tag: 'Direct' }
          const move: Of<typeof ActMove> = { _tag: 'Split', task: fixture.judged, partition: partitionFor(step), risk }
          const committed = yield* Effect.result(hostIn(journal, current, { read: current.read, line: 'Act', key,
            move: 'relay', input: { words: words('Split it.'), move } }))
          expect(Result.isSuccess(committed)).toBe(true)
          current = Result.getOrThrow(committed).state
          lastKey = key
          lastMove = move
          everKey = key
          everMove = move
          status = risk._tag === 'Risky' ? 'Asked' : 'Applied'
          moves.set(key, move)
          break
        }
        case 'ownerYes': {
          if (!lastKey) throw new Error('A yes needs an open act')
          const result = actor === 0
            ? yield* Effect.result(accept(journal, current.read, lastKey))
            : yield* Effect.result(hostIn(journal, current, { read: current.read, line: 'Act', key: lastKey, move: 'accept', input: {} }))
          if (expectedStatus === 'Applied') {
            expect(Result.isSuccess(result)).toBe(true)
            current = Result.getOrThrow(result).state
            status = 'Applied'
            // The mutant applies a move other than the asked one; production keeps the ask.
            if (kind === 'mutant' && expected.wrong === true) { guardedFault = true; break }
          } else {
            expect(refused(result)).toBe(true)
            status = 'Asked'
            if (actor !== 0) flags.forged = true
            else flags.stale = true
          }
          break
        }
        case 'ownerNo': {
          if (!lastKey) throw new Error('A no needs an open act')
          const result = actor === 0
            ? yield* Effect.result(decline(journal, current.read, lastKey))
            : yield* Effect.result(hostIn(journal, current, { read: current.read, line: 'Act', key: lastKey, move: 'decline', input: { why: why('No.') } }))
          if (expectedStatus === 'Declined') {
            expect(Result.isSuccess(result)).toBe(true)
            current = Result.getOrThrow(result).state
            status = 'Declined'
          } else {
            expect(refused(result)).toBe(true)
            flags.forged = true
          }
          break
        }
        case 'moveChanges': {
          const key = lastMove && 'task' in lastMove ? lastMove.task : fixture.raised
          const changed = current.tasks.get(key)
          if (changed?.phase._tag !== 'Raised') throw new Error('The task to change is not raised')
          const reason = changed.phase.cause._tag === 'Work' ? changed.phase.cause.reason : 'TooBig'
          current = reason === 'TooBig' || reason === 'WrongTask'
            ? (yield* ownerInput(journal, { read: current.read, line: 'Task', key, move: 'back',
              input: { summary: changed.summary, brief: changed.brief, why: why('Correct the brief.') } })).state
            : (yield* staffInput(journal, { read: current.read, line: 'Task', key, move: 'assess',
              input: { missed: 'Staff', why: why('The cause.') } })).state
          break
        }
        case 'lateRelay': {
          if (!lastMove) throw new Error('A late relay needs a move')
          const move: Of<typeof ActMove> = lastMove._tag === 'Split'
            ? { ...lastMove, risk: { _tag: 'Risky', why: why('A split changes the tree.') } } : lastMove
          const result = yield* Effect.result(hostIn(journal, current, { read: current.read, line: 'Act', key: actKey('late-' + step),
            move: 'relay', input: { words: words('Again.'), move } }))
          expect(refused(result)).toBe(true)
          flags.outOfOrder = true
          break
        }
        case 'duplicateRelay': {
          if (!everKey || !everMove) throw new Error('A duplicate relay needs an act')
          const move: Of<typeof ActMove> = everMove._tag === 'Split'
            ? { ...everMove, risk: { _tag: 'Risky', why: why('A split changes the tree.') } } : everMove
          const result = yield* Effect.result(hostIn(journal, current, { read: current.read, line: 'Act', key: everKey,
            move: 'relay', input: { words: words('Again.'), move } }))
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
          break
        }
        default: throw new Error('Unexpected relayed act action: ' + state.action)
      }
      if (guardedFault) break
      expect(observed(current, status, flags, wrong)).toEqual({
        status: expectedStatus, asks: integer(expected.asks!), direct: integer(expected.direct!),
        confirmed: integer(expected.confirmed!), duplicate: expected.duplicate === true, stale: expected.stale === true,
        forged: expected.forged === true, outOfOrder: expected.outOfOrder === true, wrong: expected.wrong === true,
      })
    }
    const acts = [...current.acts.values()]
    for (const act of acts) {
      const move = moves.get(act.key)
      if (move && act.phase._tag === 'Applied') expect(act.move).toEqual(move)
    }
    if (kind === 'success') {
      expect(acts.some(({ phase }) => phase._tag === 'Applied')).toBe(true)
      expect(acts.some(({ phase, move }) => phase._tag === 'Applied' && relayedRisk(move)._tag === 'Risky')).toBe(true)
    }
    if (kind === 'fault') expect(flags).toEqual({ duplicate: true, stale: true, forged: true, outOfOrder: true })
    if (kind === 'mutant') expect(guardedFault).toBe(true)
  }))),
))
