import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Schema } from 'effect'
import { waitOnProject } from '../../../../adapters/cli/commands/project.ts'
import { projectTaskWords } from '../../../../adapters/words/project.ts'
import { create, host, open, ownerInput, session, staffInput, startSession, withJournal } from '../../../../src/store/project.probe.ts'
import { direction } from '../../../../src/store/proposal.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import {
  activateTasks, artifactQuote, draftFor, promptDirection, reportReview, resultInput, taskKey, toWorking,
} from '../../../../src/store/task.probe.ts'
import { RetryLimit } from '../../../actions/project.ts'
import { observeSession, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  AttemptNumber, Direction, PartOrder, RetryLimit as Limit, StaffSessionKey, TaskKey, attemptToDrop, attemptToObserve,
  inheritedAttempt, observationWaits, staffedIn, taskAdmission, unsettledAttempt, type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { readTrace, record } from './driver.ts'
import { picked } from './itf.probe.ts'

const part = (key: string, order: Of<typeof PartOrder> = { _tag: 'Independent' }) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, goal: 'Complete the part.', role: host.key,
  order, why: 'This part fits one attempt.',
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'Separate the work by purpose.', reviewFit: 'The handoff can be reviewed in one pass.', parts,
})
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], stages: ['First', 'Second', 'Third'].map((name) => ({ ...direction.stages[0], name })),
  })
  const opened = yield* create(journal)
  return (yield* startWork(journal, yield* activateTasks(journal, opened.state, selected))).state
})
const openParent = (journal: Journal, project: Project, partition: ReturnType<typeof plan>) => Effect.gen(function* () {
  const { key, ...draft } = draftFor(project)
  return (yield* ownerInput(journal, {
    line: 'Task', key, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
})
const live = (project: Project, key = session.key) => {
  const found = project.sessions.get(key)
  if (found?._tag !== 'Live') throw new Error('Expected a live session')
  return found
}
const pickup = (journal: Journal, project: Project, key: Of<typeof TaskKey>, actor = session) =>
  staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} }, actor)
const endAttempt = (journal: Journal, project: Project, key = taskKey) => Effect.gen(function* () {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Working') throw new Error('Expected an active attempt')
  return yield* observeSession(journal, project, phase.attempt.actor.key, 'Ended')
})
const replace = (journal: Journal, project: Project) => Effect.gen(function* () {
  const key = StaffSessionKey.make('session:replacement-' + project.read)
  const committed = yield* startSession(journal, project, {
    key, staff: session.staff.key, pane: session.pane, staffedIn: staffedIn(project),
  })
  return { state: committed.state, key }
})
const finding = (tag: 'Finished' | 'NotStarted' | 'Partly') => ({ _tag: tag, evidence: [artifactQuote] }) as const
// A split part names its serial successor so the witness can start it after the drop.
const branchPlan = (name: string) => {
  const before = TaskKey.make('task:' + name)
  return plan(part(name), part(name + '-after', { _tag: 'Serial', after: [before], needs: 'Finished' }))
}
// The witness walks a serial successor chain through a crash, the next wait and a
// started drop at the second split depth. Every descendant keeps the ancestor's duty,
// and the drop carries its finding with observation evidence; only then may the
// Finished successor start. The mutant loses the duty below the first split, so the
// grandchild would treat unknown work as fresh; the real derivation keeps the notice.
for (const kind of ['success', 'fault', 'mutant'] as const) test('unsettled attempt witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const check = 'unsettledAttempt'
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const final = record(trace.states.at(-1)!.state)
    const journal = yield* open(path)
    const first = TaskKey.make('task:first')
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, branchPlan('first'))
    let current = first
    let actor = live(project)
    let brief = ''
    let disagreement = false
    let sawWait = false
    let dropped = false
    let successor: Of<typeof TaskKey> | undefined
    const task = () => project.tasks.get(current)!
    const liveActor = () => Effect.gen(function* () {
      if (project.sessions.get(actor.key)?._tag === 'Live') return
      const replaced = yield* replace(journal, project)
      project = replaced.state
      actor = live(project, replaced.key)
    })
    const disagrees = (state: Readonly<Record<string, unknown>>) =>
      state.lostDuty === true || state.unproven === true
    for (const step of trace.states.slice(1)) {
      if (disagrees(record(step.state))) disagreement = true
      switch (step.action) {
        case '': break
        case 'pickup': {
          yield* liveActor()
          const choice = picked(step.picks.brief)
          const duty = attemptToObserve(project, task())
          const inherited = inheritedAttempt(project, task())
          const owner = inherited !== undefined && Number(inherited.attempt) === Number(duty) &&
            inherited.task.key !== task().key ? ` of ${inherited.task.key}` : ''
          brief = projectTaskWords(project, task())
          if (duty !== undefined) {
            expect(brief).toContain(`Observe what attempt ${duty}${owner} left and report it.`)
            expect(choice).toBe('Observe')
            if (owner !== '') expect(brief).toContain(owner)
          }
          project = (yield* pickup(journal, project, current, actor)).state
          if (duty !== undefined) expect(attemptToObserve(project, task())).toBe(duty)
          break
        }
        case 'crash':
        case 'partial':
          project = (yield* endAttempt(journal, project, current)).state
          expect(task().phase._tag).toBe('Sent')
          break
        case 'branch': {
          yield* liveActor()
          const name = String(current).slice('task:'.length)
          project = (yield* staffInput(journal, { line: 'Task', key: current, read: project.read,
            move: 'split', input: branchPlan(name + '-left') }, actor)).state
          expect(task().phase._tag).toBe('Split')
          current = TaskKey.make('task:' + name + '-left')
          expect(task().phase._tag).toBe('Sent')
          break
        }
        case 'wait': {
          const duty = attemptToObserve(project, task())
          const inherited = inheritedAttempt(project, task())
          const owner = inherited !== undefined && Number(inherited.attempt) === Number(duty) &&
            inherited.task.key !== task().key ? ` of ${inherited.task.key}` : ''
          expect(duty).not.toBeUndefined()
          expect(projectTaskWords(project, task())).toContain(`Observe what attempt ${duty}${owner} left and report it.`)
          sawWait = true
          break
        }
        case 'report': {
          yield* liveActor()
          const found = picked(step.picks.found)
          const evidence = picked(step.picks.evidence)
          if (found !== 'Finished' && found !== 'NotStarted' && found !== 'Partly')
            throw new Error('Unknown finding: ' + found)
          const working = task().phase
          if (working._tag !== 'Working') throw new Error('Expected a working attempt')
          if (evidence === true) {
            project = (yield* staffInput(journal, { line: 'Task', key: current, read: project.read, move: 'next',
              input: { attempt: working.attempt.number, summary: 'The attempt reported what it found.',
                found: finding(found) } }, actor)).state
            expect(task().phase).toMatchObject({ _tag: 'ReadyToReview', result: { found: { _tag: found } } })
          } else {
            expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: current, read: project.read,
              move: 'next', input: { attempt: working.attempt.number, summary: 'The attempt reported no evidence.',
                found: { _tag: found } } }, actor)))
              .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
          }
          break
        }
        case 'drop': {
          yield* liveActor()
          const found = picked(step.picks.found)
          const evidence = picked(step.picks.evidence)
          if (found !== 'Finished' && found !== 'NotStarted' && found !== 'Partly')
            throw new Error('Unknown finding: ' + found)
          const working = task().phase
          if (working._tag !== 'Working') throw new Error('Expected a working attempt')
          expect(attemptToDrop(project, task())).toBe(working.attempt.number)
          expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: current, read: project.read,
            move: 'drop', input: { why: 'The part is no longer needed.' } }, actor)))
            .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
          if (evidence === true) {
            project = (yield* staffInput(journal, { line: 'Task', key: current, read: project.read, move: 'drop',
              input: { why: 'The part is no longer needed.', found: finding(found) } }, actor)).state
            project = (yield* staffInput(journal, { line: 'Task', key: current, read: project.read, move: 'stopped',
              input: { _tag: 'Work', attempt: working.attempt.number } }, actor)).state
            expect(task().phase).toMatchObject({ _tag: 'Dropped', found: { _tag: found } })
            expect(projectTaskWords(project, task())).toContain(`Found: ${found} · artifact:1–1 7`)
            dropped = true
            successor = TaskKey.make(String(current) + '-after')
          } else {
            expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: current, read: project.read,
              move: 'drop', input: { why: 'The part is no longer needed.', found: { _tag: found } } }, actor)))
              .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
          }
          break
        }
        case 'succeed': {
          if (successor === undefined) throw new Error('No dropped part to succeed')
          expect(observationWaits(project, project.tasks.get(successor)!)).toEqual([])
          project = (yield* pickup(journal, project, successor, live(project, actor.key))).state
          expect(project.tasks.get(successor)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1 } })
          break
        }
        default: throw new Error('Unexpected witness action: ' + step.action)
      }
      if (disagreement) break
    }
    if (disagrees(final)) disagreement = true
    const handed = final.handed
    if (!Array.isArray(handed)) throw new Error('Missing handout set')
    expect(handed).toContain('Observe')
    if (kind === 'mutant') {
      expect(final.lostDuty === true || final.unproven === true).toBe(true)
      expect(disagreement).toBe(true)
      return
    }
    expect(final.crashed).toBe(true)
    expect(final.depth).toBe(2)
    expect(disagreement).toBe(false)
    expect(sawWait).toBe(true)
    expect(dropped).toBe(true)
    expect(final.successor).toBe(true)
    if (kind === 'fault') expect(final.partial).toBe(true)
    expect(brief).toContain('Already done: that is the result; do not redo it.')
  })))),
)

test('a crashed attempt is unsettled and the next wait reports before work', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal)).state
    const ended = yield* endAttempt(journal, working)
    const sent = ended.state.tasks.get(taskKey)
    expect(sent?.phase._tag).toBe('Sent')
    expect(unsettledAttempt(sent!)).toBe(AttemptNumber.make(1))
    const words = projectTaskWords(ended.state, sent!)
    expect(words.startsWith('Observe what attempt 1 left and report it.')).toBe(true)
    expect(words).toContain('Already done: that is the result; do not redo it.')
    expect(words).toContain('Not done: do it.')
    expect(words).toContain('Partly done: report what stands first, then finish it.')
    expect(words).toContain('Attempt 1 has no reported result; it stays unsettled.')
    const next = yield* replace(journal, ended.state)
    const wait = yield* waitOnProject(journal, Effect.succeed(next.key), next.state.read)
    expect(wait.step).toMatchObject({ _tag: 'Available', for: 'Report' })
    const pickedUp = (yield* pickup(journal, next.state, taskKey, live(next.state, next.key))).state
    expect(pickedUp.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 2 } })
    expect(attemptToObserve(pickedUp, pickedUp.tasks.get(taskKey)!)).toBe(AttemptNumber.make(1))
    const continued = yield* waitOnProject(journal, Effect.succeed(next.key), pickedUp.read)
    expect(continued.step).toMatchObject({ _tag: 'Available', for: 'Report' })
    // The duty survives the pickup: the next wait still hands out the observation.
    expect(projectTaskWords(pickedUp, pickedUp.tasks.get(taskKey)!)).toContain('Observe what attempt 1 left and report it.')
  })))),
)

test('a result or raise after an unsettled attempt reports its finding', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal)).state
    const ended = yield* endAttempt(journal, working)
    const next = yield* replace(journal, ended.state)
    const pickedUp = (yield* pickup(journal, next.state, taskKey, live(next.state, next.key))).state
    const actor = live(pickedUp, next.key)
    expect(attemptToObserve(pickedUp, pickedUp.tasks.get(taskKey)!)).toBe(AttemptNumber.make(1))
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: taskKey, read: pickedUp.read,
      move: 'next', input: { attempt: 2, summary: 'Observed the earlier attempt.' } }, actor)))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: taskKey, read: pickedUp.read,
      move: 'raise', input: { attempt: 2, reason: 'TooBig', evidence: [artifactQuote] } }, actor)))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: taskKey, read: pickedUp.read,
      move: 'raise', input: { attempt: 2, reason: 'TooBig', evidence: [artifactQuote], found: { _tag: 'Partly' } } },
    actor))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    // A finding without the observation it is based on proves nothing.
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: taskKey, read: pickedUp.read,
      move: 'next', input: { attempt: 2, summary: 'Observed the earlier attempt.', found: { _tag: 'Finished' } } },
    actor))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    const reported = (yield* staffInput(journal, { line: 'Task', key: taskKey, read: pickedUp.read,
      move: 'next', input: { attempt: 2, summary: 'Observed the earlier attempt.', found: finding('Finished') } },
    actor)).state
    expect(reported.tasks.get(taskKey)?.phase)
      .toMatchObject({ _tag: 'ReadyToReview', result: { found: { _tag: 'Finished' } } })
  })))),
)

test('a raise after an unsettled attempt accepts its finding', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal)).state
    const ended = yield* endAttempt(journal, working)
    const next = yield* replace(journal, ended.state)
    const pickedUp = (yield* pickup(journal, next.state, taskKey, live(next.state, next.key))).state
    const raised = (yield* staffInput(journal, { line: 'Task', key: taskKey, read: pickedUp.read,
      move: 'raise', input: { attempt: 2, reason: 'TooBig', evidence: [artifactQuote], found: finding('Partly') } },
    live(pickedUp, next.key))).state
    expect(raised.tasks.get(taskKey)?.phase)
      .toMatchObject({ _tag: 'Raised', reason: 'TooBig', found: { _tag: 'Partly', evidence: [artifactQuote] } })
    expect(projectTaskWords(raised, raised.tasks.get(taskKey)!)).toContain('Found: Partly · artifact:1–1 7')
  })))),
)

test('try again keeps its result and still opens with the observation duty', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal, promptDirection)).state
    const reported = (yield* staffInput(journal, resultInput(working.read))).state
    const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
    const assigned = (yield* startChild(journal, ready, taskKey, live(ready), 'Review')).state
    const raised = (yield* reportReview(journal, assigned, 'Breaks').pipe(
      Effect.provideService(RetryLimit, Limit.make(0)),
    )).state
    expect(raised.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Raised', reason: 'Tries' })
    const assessed = (yield* staffInput(journal, { line: 'Task', key: taskKey, read: raised.read, move: 'assess',
      input: { missed: 'MovingTarget', why: 'The target changed after the attempt.' } })).state
    const retried = (yield* staffInput(journal, { line: 'Task', key: taskKey, read: assessed.read, move: 'tryAgain', input: {} })).state
    const task = retried.tasks.get(taskKey)
    expect(task?.phase).toMatchObject({ _tag: 'Sent', previous: { _tag: 'Present' } })
    expect(unsettledAttempt(task!)).toBeUndefined()
    const words = projectTaskWords(retried, task!)
    expect(words.startsWith('Observe what attempt 1 left and report it.')).toBe(true)
    expect(words).toContain('Previous result: Result')
    expect(words).not.toContain('has no reported result')
  })))),
)

test('a corrected brief keeps a raised attempt unsettled', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal)).state
    const raised = (yield* staffInput(journal, { line: 'Task', key: taskKey, read: working.read, move: 'raise',
      input: { attempt: 1, reason: 'TooBig', evidence: [artifactQuote] } })).state
    expect(raised.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Raised', retained: { _tag: 'NoResult' } })
    const corrected = (yield* ownerInput(journal, { line: 'Task', key: taskKey, read: raised.read, move: 'back',
      input: { goal: 'Do the smaller corrected task', why: 'Cut the work to one attempt.' } })).state
    const task = corrected.tasks.get(taskKey)
    expect(task?.phase).toMatchObject({ _tag: 'Sent', previous: { _tag: 'None' } })
    expect(unsettledAttempt(task!)).toBe(AttemptNumber.make(1))
    const words = projectTaskWords(corrected, task!)
    expect(words.startsWith('Observe what attempt 1 left and report it.')).toBe(true)
    expect(words).toContain('has no reported result; it stays unsettled')
  })))),
)

test('a re-split after a started attempt keeps the observation duty', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal)).state
    const raised = (yield* staffInput(journal, { line: 'Task', key: taskKey, read: working.read, move: 'raise',
      input: { attempt: 1, reason: 'TooBig', evidence: [artifactQuote] } })).state
    const split = (yield* ownerInput(journal, { line: 'Task', key: taskKey, read: raised.read, move: 'split',
      input: plan(part('new-left'), part('new-right')) })).state
    const task = split.tasks.get(taskKey)
    expect(task?.phase._tag).toBe('Split')
    expect(unsettledAttempt(task!)).toBeUndefined()
    const words = projectTaskWords(split, task!)
    expect(words.startsWith('Observe what attempt 1 left and report it.')).toBe(true)
    const child = TaskKey.make('task:new-left')
    // A part of a re-split started attempt inherits the duty for its slice.
    expect(projectTaskWords(split, split.tasks.get(child)!))
      .toContain(`Observe what attempt 1 of ${taskKey} left and report it.`)
    const picked = (yield* pickup(journal, split, child, live(split))).state
    expect(picked.tasks.get(child)?.phase._tag).toBe('Working')
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: child, read: picked.read, move: 'next',
      input: { attempt: 1, summary: 'The part observed the parent attempt.' } }, live(picked))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: child, read: picked.read, move: 'next',
      input: { attempt: 1, summary: 'The part observed the parent attempt.', found: { _tag: 'Partly' } } },
    live(picked)))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    const reported = (yield* staffInput(journal, { line: 'Task', key: child, read: picked.read, move: 'next',
      input: { attempt: 1, summary: 'The part observed the parent attempt.', found: finding('Partly') } },
    live(picked))).state
    expect(reported.tasks.get(child)?.phase).toMatchObject({ _tag: 'ReadyToReview', result: { found: { _tag: 'Partly' } } })
  })))),
)

test('a started drop requires its finding and settles the Finished successor', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, plan(
      part('first'), part('second', { _tag: 'Serial', after: [first], needs: 'Finished' }),
    ))
    project = (yield* pickup(journal, project, first, live(project))).state
    expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1 } })
    // A started drop without a finding is refused; the successor stays waiting.
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: first, read: project.read,
      move: 'drop', input: { why: 'The part is no longer needed.' } }, live(project))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(unsettledAttempt(project.tasks.get(first)!)).toBeUndefined()
    expect(observationWaits(project, project.tasks.get(second)!)).toEqual([])
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'drop',
      input: { why: 'The part is no longer needed.', found: { _tag: 'NotStarted' } } }, live(project))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'drop',
      input: { why: 'The part is no longer needed.', found: finding('NotStarted') } }, live(project))).state
    project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'stopped',
      input: { _tag: 'Work', attempt: 1 } }, live(project))).state
    const dropped = project.tasks.get(first)
    expect(dropped?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'NotStarted' } })
    expect(unsettledAttempt(dropped!)).toBeUndefined()
    expect(observationWaits(project, project.tasks.get(second)!)).toEqual([])
    expect(taskAdmission(project, project.tasks.get(second)!, project.read)).toBe('Allowed')
    const started = yield* pickup(journal, project, second, live(project))
    expect(started.state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1 } })
  })))),
)

// B20/finding 6: a started task in ReadyToReview still carries the finding in its drop.
// A prior result can justify the drop, but it is not the submitted finding; the finding
// and its observation settle the attempt, so a Serial Finished successor may start.
test('a started drop from ReadyToReview carries its finding and settles', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, plan(
      part('first'), part('second', { _tag: 'Serial', after: [first], needs: 'Finished' }),
    ))
    project = (yield* pickup(journal, project, first, live(project))).state
    project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'next',
      input: { attempt: 1, summary: 'The part observed the target.' } }, live(project))).state
    expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'ReadyToReview' })
    expect(attemptToDrop(project, project.tasks.get(first)!)).toBe(AttemptNumber.make(1))
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'drop',
      input: { why: 'The observation is enough.' } }, live(project))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'drop',
      input: { why: 'The observation is enough.', found: finding('Finished') } }, live(project))).state
    const dropped = project.tasks.get(first)
    expect(dropped?.phase).toMatchObject({ _tag: 'Dropped', observed: { _tag: 'Present' }, found: { _tag: 'Finished' } })
    expect(unsettledAttempt(dropped!)).toBeUndefined()
    expect(observationWaits(project, project.tasks.get(second)!)).toEqual([])
    const started = yield* pickup(journal, project, second, live(project))
    expect(started.state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1 } })
  })))),
)

// Finding 5: the duty rides down the whole split tree. A grandchild of the split
// tree inherits the attempt, reports it with evidence, and is refused without it.
test('the observation duty reaches a grandchild of the split tree', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal)).state
    const raised = (yield* staffInput(journal, { line: 'Task', key: taskKey, read: working.read, move: 'raise',
      input: { attempt: 1, reason: 'TooBig', evidence: [artifactQuote] } })).state
    const first = (yield* ownerInput(journal, { line: 'Task', key: taskKey, read: raised.read, move: 'split',
      input: plan(part('left'), part('right')) })).state
    const left = TaskKey.make('task:left')
    expect(projectTaskWords(first, first.tasks.get(left)!)).toContain(`Observe what attempt 1 of ${taskKey} left`)
    const nested = (yield* staffInput(journal, { line: 'Task', key: left, read: first.read, move: 'split',
      input: plan(part('deep-left'), part('deep-right')) }, live(first))).state
    const deep = TaskKey.make('task:deep-left')
    expect(inheritedAttempt(nested, nested.tasks.get(deep)!))
      .toMatchObject({ attempt: AttemptNumber.make(1), task: { key: taskKey } })
    expect(projectTaskWords(nested, nested.tasks.get(deep)!)).toContain(`Observe what attempt 1 of ${taskKey} left and report it.`)
    const picked = (yield* pickup(journal, nested, deep, live(nested))).state
    expect(attemptToObserve(picked, picked.tasks.get(deep)!)).toBe(AttemptNumber.make(1))
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: deep, read: picked.read, move: 'next',
      input: { attempt: 1, summary: 'Looks done.' } }, live(picked))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    const reported = (yield* staffInput(journal, { line: 'Task', key: deep, read: picked.read, move: 'next',
      input: { attempt: 1, summary: 'Looks done.', found: finding('Finished') } }, live(picked))).state
    expect(reported.tasks.get(deep)?.phase)
      .toMatchObject({ _tag: 'ReadyToReview', result: { found: { _tag: 'Finished' } } })
  })))),
)
