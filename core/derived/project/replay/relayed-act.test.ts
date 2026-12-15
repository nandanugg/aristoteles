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
import { activateTasks, artifactQuote, promptDirection, reportReview, send } from '../../../../src/store/task.probe.ts'
import { readTrace, record } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'
import { picked, type Plain } from './itf.probe.ts'

const check = 'relayedAct'
const kinds = ['success', 'fault', 'mutant'] as const
const root = join(import.meta.dir, 'traces')
const taskFrom = (name: string) => TaskKey.make('task:' + name)
const why = (text: string) => Rationale.make(text)
const words = (text: string) => Markdown.make(text)
const actKey = (name: string) => RelayedActKey.make('act:' + name)
const prodKey = (modelKey: string) => actKey('model-' + modelKey)
const foundNow = Schema.decodeUnknownSync(FoundField)({ _tag: 'NotStarted', evidence: [artifactQuote] })
const part = (key: Of<typeof TaskKey>) => ({
  task: key, name: Name.make(String(key)),
  summary: Summary.make({ lead: Words.make('Do the part.'), points: [Words.make('It fits one attempt.')] }),
  brief: Brief.make('Do the part.'),
  stage: Name.make('Write'), reviewer: 'role:pipeline' as Of<typeof PartDraft>['reviewer'], order: { _tag: 'Independent' as const },
  why: why('This fits one attempt.'), labels: [], artifact: { _tag: 'None' as const },
})
const partitionFor = (step: number) => ({
  why: why('One part per section.'), reviewFit: why('One review.'),
  parts: [part(taskFrom('part-a-' + step)), part(taskFrom('part-b-' + step))] as const,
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

type Move = 'TakeAsIs' | 'Drop' | 'Split'
type TraceState = {
  readonly domain: {
    readonly recorded: Readonly<Record<string, string>>
    readonly applied: readonly { readonly key: string; readonly move: string }[]
    readonly changed: boolean
  }
  readonly forged: boolean
  readonly duplicate: boolean
  readonly stale: boolean
  readonly refused: boolean
}
const traceState = (raw: Readonly<Record<string, Plain>>): TraceState => {
  const domain = record(raw.domain!)
  if (!(domain.recorded instanceof Map) || !Array.isArray(domain.applied))
    throw new Error('Unexpected relayed act trace state')
  return {
    domain: {
      recorded: Object.fromEntries([...domain.recorded.entries()]
        .map(([k, v]) => [String(k), String(v)] as const).sort(([a], [b]) => a < b ? -1 : 1)),
      applied: domain.applied.map((entry) => {
        const item = record(entry)
        return { key: String(item.key), move: String(item.move) }
      }),
      changed: domain.changed === true,
    },
    forged: raw.forged === true, duplicate: raw.duplicate === true,
    stale: raw.stale === true, refused: raw.refused === true,
  }
}

// One task raised for TooBig: it accepts Split, TakeAsIs and Drop relay moves.
const raisedForSplit = (journal: Journal, project: Project, name: string) => Effect.gen(function* () {
  const key = taskFrom(name)
  const sent = yield* send(journal, project.read, key)
  const raised = yield* staffInput(journal, { read: sent.state.read, line: 'Task', key, move: 'tooBig',
    input: { reason: 'TooBig', why: why('This is too broad.') } })
  return { state: raised.state, key }
})

// One task raised by a broken review: it accepts TakeAsIs and Drop, and its assessment
// moves the task's basis without changing its phase.
const raisedForTake = (journal: Journal, project: Project, name: string) => Effect.gen(function* () {
  const key = taskFrom(name)
  const sent = yield* send(journal, project.read, key)
  const began = yield* staffInput(journal, { read: sent.state.read, line: 'Task', key, move: 'next', input: {} })
  const reported = yield* staffInput(journal, { read: began.state.read, line: 'Task', key, move: 'next', input: {
    attempt: 1, answer: 'Result', files: [{ path: 'output', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
  } })
  const queued = yield* recordTaskCommands(journal, key, reported.state.read, [])
  const assigned = yield* startChild(journal, queued.state, key, session, 'Review')
  const returned = yield* reportReview(journal, assigned.state, 'Breaks', { line: 'Task', key })
  return { state: returned.state, key }
})

const moveFor = (recorded: string, target: Of<typeof TaskKey>, step: number): Of<typeof ActMove> => {
  switch (recorded) {
    case 'TakeAsIs': return { _tag: 'TakeAsIs', task: target, why: why('Enough.') }
    case 'Drop': return { _tag: 'Drop', task: target, why: why('Stop it.'), found: foundNow }
    case 'Split': return { _tag: 'Split', task: target, partition: partitionFor(step) }
    default: throw new Error('Unexpected recorded move: ' + recorded)
  }
}

for (const kind of kinds) test('relayed act replay — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state, promptDirection)
    let current = yield* acceptSettings(journal, started, settingsValue(0))
    let changed = false
    let movingKey: Of<typeof TaskKey> | undefined
    let staleRead: Of<typeof ReadPosition> | undefined
    let guardedFault = false
    const recordedMoves = new Map<string, string>()
    const flags = { duplicate: false, stale: false, forged: false, refused: false }
    const trace = readTrace(join(root, check + '-' + kind + '.itf.json.gz'), check, kind)
    const observe = (): TraceState => ({
      domain: {
        recorded: Object.fromEntries([...recordedMoves.entries()].sort(([a], [b]) => a < b ? -1 : 1)),
        applied: [...current.acts.values()].map((act) => ({
          key: String(act.key).replace(/^act:model-/, ''), move: act.move._tag,
        })),
        changed,
      },
      forged: flags.forged, duplicate: flags.duplicate, stale: flags.stale, refused: flags.refused,
    })
    expect(observe()).toEqual(traceState(trace.states[0]!.state))
    let stepIndex = 0
    for (const step of trace.states.slice(1)) {
      stepIndex += 1
      const expected = traceState(step.state)
      switch (step.action) {
        case '': break
        case 'applyMove': {
          const modelKey = String(picked(step.picks.key))
          const recorded = String(picked(step.picks.recorded)) as Move
          if ((modelKey !== 'K1' && modelKey !== 'K2') || !['TakeAsIs', 'Drop', 'Split'].includes(recorded))
            throw new Error('Unexpected applyMove picks')
          const made = recorded === 'Split'
            ? yield* raisedForSplit(journal, current, 'split-' + stepIndex)
            : yield* raisedForTake(journal, current, 'take-' + stepIndex)
          current = made.state
          const move = moveFor(recorded, made.key, stepIndex)
          const result = yield* Effect.result(hostIn(journal, current, { read: current.read, line: 'Act',
            key: prodKey(modelKey), move: 'relay', input: { words: words('The owner said so.'), move } }))
          expect(Result.isSuccess(result)).toBe(true)
          const committed = Result.getOrThrow(result)
          const act = committed.state.acts.get(prodKey(modelKey))
          expect(act).toMatchObject({ move, phase: { _tag: 'Applied' } })
          if (kind === 'mutant' && expected.domain.applied
            .some((entry) => expected.domain.recorded[entry.key] !== entry.move)) {
            // Production applied the recorded move; the mutant model applies another.
            guardedFault = true
            break
          }
          current = committed.state
          recordedMoves.set(modelKey, recorded)
          break
        }
        case 'infeasibleRelay': {
          const move: Of<typeof ActMove> = { _tag: 'Drop', task: taskFrom('missing-' + stepIndex), why: why('Stop it.'), found: foundNow }
          const result = yield* Effect.result(hostIn(journal, current, { read: current.read, line: 'Act',
            key: actKey('missing-' + stepIndex), move: 'relay', input: { words: words('The owner said so.'), move } }))
          expect(refused(result)).toBe(true)
          expect(Result.isFailure(result) && result.failure.code).toBe('InvalidInput')
          flags.refused = true
          break
        }
        case 'moveChanges': {
          const made = yield* raisedForTake(journal, current, 'move-' + stepIndex)
          if (made.state.tasks.get(made.key)?.phase._tag !== 'Raised')
            throw new Error('Expected the raised task to change')
          staleRead = made.state.read
          current = (yield* staffInput(journal, { read: made.state.read, line: 'Task', key: made.key,
            move: 'assess', input: { missed: 'Staff', why: why('The cause.') } })).state
          if (current.tasks.get(made.key)?.phase._tag !== 'Raised')
            throw new Error('Expected the assessed task to stay raised')
          movingKey = made.key
          changed = true
          break
        }
        case 'lateRelay': {
          if (!staleRead || !movingKey) throw new Error('A late relay needs a changed move basis')
          const move: Of<typeof ActMove> = { _tag: 'Drop', task: movingKey, why: why('Stop it.'), found: foundNow }
          const result = yield* Effect.result(hostIn(journal, current, { read: staleRead, line: 'Act',
            key: actKey('late-' + stepIndex), move: 'relay', input: { words: words('Again.'), move } }))
          expect(refused(result)).toBe(true)
          expect(Result.isFailure(result) && result.failure.code).toBe('Stale')
          flags.stale = true
          break
        }
        case 'forgedRelay': {
          const move: Of<typeof ActMove> = { _tag: 'Drop', task: taskFrom('forged-target'),
            why: why('Stop it.'), found: foundNow }
          const result = yield* Effect.result(ownerInput(journal, { read: current.read, line: 'Act',
            key: actKey('forged-' + stepIndex), move: 'relay', input: { words: words('I said so.'), move } }))
          expect(refused(result)).toBe(true)
          expect(Result.isFailure(result) && result.failure.code).toBe('WrongActor')
          flags.forged = true
          break
        }
        case 'duplicateRelay': {
          const modelKey = String(picked(step.picks.key))
          if (modelKey !== 'K1' && modelKey !== 'K2') throw new Error('Unexpected duplicate key')
          const existing = current.acts.get(prodKey(modelKey))
          if (!existing) throw new Error('A duplicate relay needs an applied act')
          const result = yield* Effect.result(hostIn(journal, current, { read: current.read, line: 'Act',
            key: prodKey(modelKey), move: 'relay', input: { words: words('Again.'), move: existing.move } }))
          expect(refused(result)).toBe(true)
          expect(Result.isFailure(result) && result.failure.code).toBe('Stale')
          flags.duplicate = true
          break
        }
        default: throw new Error('Unexpected relayed act action: ' + step.action)
      }
      expectConsistent(current)
      if (guardedFault) break
      expect(observe()).toEqual(expected)
    }
    const acts = [...current.acts.values()]
    for (const act of acts) {
      const recorded = recordedMoves.get(String(act.key).replace(/^act:model-/, ''))
      if (recorded) expect(String(act.move._tag)).toBe(recorded)
      expect(act.phase._tag).toBe('Applied')
    }
    if (kind === 'success') {
      expect(acts.length).toBeGreaterThan(0)
      expect(flags).toEqual({ duplicate: false, stale: false, forged: false, refused: false })
    }
    if (kind === 'fault') {
      expect(acts.length).toBeGreaterThan(0)
      expect(flags).toEqual({ duplicate: true, stale: true, forged: true, refused: true })
    }
    if (kind === 'mutant') expect(guardedFault).toBe(true)
  }))),
))
