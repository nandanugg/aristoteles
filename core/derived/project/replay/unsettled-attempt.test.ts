import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Schema } from 'effect'
import { waitOnProject } from '../../../../adapters/cli/commands/project.ts'
import { projectTaskWords } from '../../../../adapters/words/project.ts'
import { dropRequiresFinding } from '../../../../adapters/web/app/task.ts'
import { taskDuty, waitReason } from '../../../derived/project/waits.ts'
import { create, open, ownerInput, session, staffInput, startSession, withJournal } from '../../../../src/store/project.probe.ts'
import { direction, settingsValue, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import {
  activateTasks, artifactQuote, draftFor, promptDirection, reportReview, resultInput, reviewAs, taskKey, taskLine, toWorking,
} from '../../../../src/store/task.probe.ts'
import { observeSession, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  AttemptNumber, Direction, PartOrder, StaffSessionKey, TaskKey, attemptToDrop, attemptToObserve,
  inheritedAttempt, observationWaits, staffedIn, taskAdmission, unsettledAttempt, type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { integer, readTrace, record } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'
import { picked } from './itf.probe.ts'

const part = (key: string, order: Of<typeof PartOrder> = { _tag: 'Independent' }, stage = 'First') => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', stage,
 reviewer: 'role:pipeline',
 labels: [], artifact: { _tag: 'None' as const },  order, why: 'This part fits one attempt.',
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'Separate the work by purpose.', reviewFit: 'The handoff can be reviewed in one pass.', parts,
})
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], ...stagesAndRelations(direction, ['First', 'Second', 'Third'].map((name) => ({ name, role: direction.stages[0]!.role }))),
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
    key, staff: session.staff, address: session.address, staffedIn: staffedIn(project),
  })
  return { state: committed.state, key }
})
const finding = (tag: 'Finished' | 'NotStarted' | 'Partly') => ({ _tag: tag, evidence: [artifactQuote] }) as const
// A split names two fresh parts; the witness descends through one side at each branch.
const splitPlan = (name: string) => plan(part(name), part(name + '-other'))
// The witness walks the split tree through a crash and a partial execution. Every
// descendant keeps the ancestor's duty, so the depth-2 pickup is handed the observation
// brief instead of fresh work. The mutant keeps the duty only for the first split level,
// so its trace picks fresh work at depth 2; the real derivation still keeps the notice.
for (const kind of ['success', 'fault', 'mutant'] as const) test('unsettled attempt witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const check = 'unsettledAttempt'
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const final = record(trace.states.at(-1)!.state)
    const journal = yield* open(path)
    const first = TaskKey.make('task:first')
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, splitPlan('first'))
    let current = first
    let actor = live(project)
    let depth = 0
    let brief = ''
    let freshPicked = false
    let disagreement = false
    const task = () => project.tasks.get(current)!
    const liveActor = () => Effect.gen(function* () {
      if (project.sessions.get(actor.key)?._tag === 'Live') return
      const replaced = yield* replace(journal, project)
      project = replaced.state
      actor = live(project, replaced.key)
    })
    for (const step of trace.states.slice(1)) {
      if (record(step.state).freshOnBegan === true) disagreement = true
      switch (step.action) {
        case '': break
        case 'pickup': {
          yield* liveActor()
          const choice = picked(step.picks.brief)
          const duty = attemptToObserve(project, task())
          if (duty !== undefined) {
            const from = inheritedAttempt(project, task())
            const inherited = from === undefined || Number(from.attempt) !== Number(duty) ? undefined : from
            const owner = inherited !== undefined ? ` of ${inherited.task.key}` : ''
            brief = projectTaskWords(project, task())
            expect(brief).toContain(`Observe what attempt ${duty}${owner} left and report it.`)
            if (owner !== '') expect(brief).toContain(owner)
            // The mutant trace hands fresh work where the journal still owes the
            // observation; production keeps the duty and reports a disagreement.
            if (choice === 'Fresh') {
              freshPicked = true
              disagreement = true
            } else {
              expect(choice).toBe('Observe')
            }
          }
          project = (yield* pickup(journal, project, current, actor)).state
          expect(task().phase._tag).toBe('Working')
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
            move: 'split', input: splitPlan(name + '-left') }, actor)).state
          expect(task().phase._tag).toBe('Split')
          current = TaskKey.make('task:' + name + '-left')
          depth += 1
          expect(depth).toBe(Number(integer(record(step.state).depth)))
          expect(task().phase._tag).toBe('Sent')
          break
        }
        default: throw new Error('Unexpected witness action: ' + step.action)
      }
      expectConsistent(project)
    }
    expect(Number(final.depth)).toBe(2)
    if (kind === 'mutant') {
      expect(final.freshOnBegan).toBe(true)
      expect(freshPicked).toBe(true)
      expect(disagreement).toBe(true)
      return
    }
    expect(final.crashed).toBe(true)
    expect(final.deepHandout).toBe(true)
    expect(final.freshOnBegan).toBe(false)
    expect(disagreement).toBe(false)
    expect(freshPicked).toBe(false)
    expect(final.partial === true).toBe(kind === 'fault')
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
      move: 'next', input: { attempt: 2, answer: 'Observed the earlier attempt.' } }, actor)))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: taskKey, read: pickedUp.read,
      move: 'raise', input: { attempt: 2, reason: 'TooBig', evidence: [artifactQuote] } }, actor)))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: taskKey, read: pickedUp.read,
      move: 'raise', input: { attempt: 2, reason: 'TooBig', evidence: [artifactQuote], found: { _tag: 'Partly' } } },
    actor))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    // A finding without the observation it is based on proves nothing.
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: taskKey, read: pickedUp.read,
      move: 'next', input: { attempt: 2, answer: 'Observed the earlier attempt.', found: { _tag: 'Finished' } } },
    actor))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    const reported = (yield* staffInput(journal, { line: 'Task', key: taskKey, read: pickedUp.read,
      move: 'next', input: { attempt: 2, answer: 'Observed the earlier attempt.', found: finding('Finished') } },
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
      .toMatchObject({ _tag: 'Raised', cause: { _tag: 'Work', reason: 'TooBig' }, found: { _tag: 'Partly', evidence: [artifactQuote] } })
    expect(projectTaskWords(raised, raised.tasks.get(taskKey)!)).toContain('Found: Partly · output:1–1 7')
  })))),
)

// H1: a Work raise names the raised attempt (2) but its finding observes the attempt it
// replaced (1). Keeping that finding must not settle attempt 2, so its own drop still asks
// what attempt 2 left and a Serial Finished successor cannot start before that answer.
test('a Work raise’s finding for the earlier attempt does not settle the raised attempt', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, plan(
      part('first'), part('second', { _tag: 'Serial', after: [first], needs: 'Finished' }),
    ))
    project = (yield* pickup(journal, project, first, live(project))).state
    project = (yield* endAttempt(journal, project, first)).state
    const replacement = yield* replace(journal, project)
    project = replacement.state
    project = (yield* pickup(journal, project, first, live(project, replacement.key))).state
    expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 2 } })
    // Attempt 2 raises while reporting what attempt 1 left.
    project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'raise',
      input: { attempt: 2, reason: 'TooBig', evidence: [artifactQuote], found: finding('Partly') } },
    live(project, replacement.key))).state
    const raised = project.tasks.get(first)!
    expect(raised.phase).toMatchObject({ _tag: 'Raised', attempt: { _tag: 'Attempted', number: 2 },
      cause: { _tag: 'Work' }, found: { _tag: 'Partly' } })
    // The carried finding settles attempt 1 only; attempt 2 still owes its own finding.
    expect(attemptToDrop(project, raised)).toBe(AttemptNumber.make(2))
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: first, read: project.read,
      move: 'drop', input: { why: 'The part is no longer needed.' } }, live(project, replacement.key))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(project.tasks.get(first)?.phase._tag).toBe('Raised')
    // The successor waits for its predecessor to finish, and that wait is not a start.
    expect(taskAdmission(project, project.tasks.get(second)!, project.read)).toBe('Predecessor')
    expect(yield* Effect.result(pickup(journal, project, second, live(project, replacement.key))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    // The sender reports what attempt 2 found; that settles the drop and frees the successor.
    project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read,
      move: 'drop', input: { why: 'The part is no longer needed.', found: finding('NotStarted') } },
    live(project, replacement.key))).state
    const dropped = project.tasks.get(first)
    expect(dropped?.phase).toMatchObject({ _tag: 'Dropped',
      lastAttempt: { _tag: 'Attempted', number: 2 }, found: { _tag: 'NotStarted' } })
    expect(unsettledAttempt(dropped!)).toBeUndefined()
    expect(taskAdmission(project, project.tasks.get(second)!, project.read)).toBe('Ready')
    const started = yield* pickup(journal, project, second, live(project, replacement.key))
    expect(started.state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1 } })
  })))),
)

// H2: a review return keeps the same attempt and carries the review's feedback. The attempt
// it replaced was already observed when this attempt began, so the return must not reopen it:
// the wait stays Ready and the next report needs no finding again.
test('a review return to Working keeps the earlier attempt settled', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal, promptDirection)).state
    const ended = yield* endAttempt(journal, working)
    const next = yield* replace(journal, ended.state)
    const pickedUp = (yield* pickup(journal, next.state, taskKey, live(next.state, next.key))).state
    const actor = live(pickedUp, next.key)
    // Attempt 2 observes attempt 1 and reports its own result.
    const reported = (yield* staffInput(journal, resultInput(pickedUp.read, 7, 2, 'Finished'), actor)).state
    expect(unsettledAttempt(reported.tasks.get(taskKey)!)).toBeUndefined()
    const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
    const assigned = (yield* startChild(journal, ready, taskKey, live(ready, next.key), 'Review')).state
    // The live attempt 2 session takes the review's break back on the same attempt.
    const returned = (yield* reportReview(journal, assigned, 'Breaks', taskLine,
      reviewAs(assigned, taskLine, live(assigned, next.key)))).state
    const task = returned.tasks.get(taskKey)!
    expect(task.phase).toMatchObject({ _tag: 'Working',
      previous: { _tag: 'Present', result: { attempt: { number: 2 } } },
      attempt: { number: 2, feedback: { _tag: 'Review' } } })
    // Attempt 1 was settled when attempt 2 began; the return does not ask for it again.
    expect(attemptToObserve(returned, task)).toBeUndefined()
    expect(waitReason(returned, task)).toEqual({ _tag: 'Ready' })
    expect(projectTaskWords(returned, task)).not.toContain('Observe what attempt 1 left')
    const again = (yield* staffInput(journal, resultInput(returned.read, 7, 2), actor)).state
    expect(again.tasks.get(taskKey)?.phase._tag).toBe('ReadyToReview')
  })))),
)

// H2 crash: the returned attempt is only settled for the attempt it continues. Once it
// crashes before reporting, the next attempt carries the same review feedback but is not the
// marked return, so it must observe the crashed returned attempt before fresh work.
test('a crash of the returned attempt keeps its observation duty for the next attempt', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal, promptDirection)).state
    const first = yield* endAttempt(journal, working)
    const second = yield* replace(journal, first.state)
    const pickedUp = (yield* pickup(journal, second.state, taskKey, live(second.state, second.key))).state
    const actor = live(pickedUp, second.key)
    const reported = (yield* staffInput(journal, resultInput(pickedUp.read, 7, 2, 'Finished'), actor)).state
    const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
    const assigned = (yield* startChild(journal, ready, taskKey, live(ready, second.key), 'Review')).state
    const returned = (yield* reportReview(journal, assigned, 'Breaks', taskLine,
      reviewAs(assigned, taskLine, live(assigned, second.key)))).state
    expect(returned.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Working',
      previous: { _tag: 'Present', result: { attempt: { number: 2 } } },
      attempt: { number: 2, feedback: { _tag: 'Review' } } })
    // The returned attempt's session ends before it reports; the task returns to Sent with
    // attempt 2 as the started, unreported attempt.
    const crashed = (yield* endAttempt(journal, returned, taskKey)).state
    const sent = crashed.tasks.get(taskKey)!
    expect(sent.phase).toMatchObject({ _tag: 'Sent', previous: { _tag: 'None' },
      lastAttempt: { _tag: 'Attempted', number: 2 }, feedback: { _tag: 'Review' } })
    expect(attemptToObserve(crashed, sent)).toBe(AttemptNumber.make(2))
    // A fresh pickup is attempt 3 with the same carried feedback, but it is not the return.
    const third = yield* replace(journal, crashed)
    const picked = (yield* pickup(journal, third.state, taskKey, live(third.state, third.key))).state
    const task = picked.tasks.get(taskKey)!
    expect(task.phase).toMatchObject({ _tag: 'Working', previous: { _tag: 'None' },
      attempt: { number: 3, feedback: { _tag: 'Review' } } })
    expect(attemptToObserve(picked, task)).toBe(AttemptNumber.make(2))
    expect(waitReason(picked, task)).toEqual({ _tag: 'Unsettled', task: taskKey, attempt: AttemptNumber.make(2) })
    expect(projectTaskWords(picked, task)).toContain('Observe what attempt 2 left')
    expect(yield* Effect.result(staffInput(journal, resultInput(picked.read, 7, 3),
      live(picked, third.key)))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    const reportedAgain = (yield* staffInput(journal, resultInput(picked.read, 7, 3, 'Finished'),
      live(picked, third.key))).state
    expect(reportedAgain.tasks.get(taskKey)?.phase._tag).toBe('ReadyToReview')
  })))),
)

test('try again keeps its result and does not reopen a settled attempt', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal, promptDirection, settingsValue(0))).state
    const reported = (yield* staffInput(journal, resultInput(working.read))).state
    const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
    const assigned = (yield* startChild(journal, ready, taskKey, live(ready), 'Review')).state
    const raised = (yield* reportReview(journal, assigned, 'Breaks')).state
    expect(raised.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Raised', cause: { _tag: 'Work', reason: 'Tries' } })
    const assessed = (yield* staffInput(journal, { line: 'Task', key: taskKey, read: raised.read, move: 'assess',
      input: { missed: 'MovingArtifact', why: 'The artifact changed after the attempt.' } })).state
    const retried = (yield* staffInput(journal, { line: 'Task', key: taskKey, read: assessed.read, move: 'tryAgain', input: {} })).state
    const task = retried.tasks.get(taskKey)
    expect(task?.phase).toMatchObject({ _tag: 'Sent', previous: { _tag: 'Present' } })
    expect(unsettledAttempt(task!)).toBeUndefined()
    const words = projectTaskWords(retried, task!)
    // The carried result settles attempt 1; the next attempt has no observation duty.
    expect(words).not.toContain('Observe what attempt')
    expect(words).toContain('Previous result: Result')
    expect(words).not.toContain('has no reported result')
  })))),
)

// D1: the tryAgain state is Sent with a retained previous result; its attempt is already
// settled. Dropping it needs no finding, and the dropped record must not look unsettled.
test('a dropped Sent task with a retained result is already settled', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal, promptDirection, settingsValue(0))).state
    const reported = (yield* staffInput(journal, resultInput(working.read))).state
    const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
    const assigned = (yield* startChild(journal, ready, taskKey, live(ready), 'Review')).state
    const raised = (yield* reportReview(journal, assigned, 'Breaks')).state
    const assessed = (yield* staffInput(journal, { line: 'Task', key: taskKey, read: raised.read, move: 'assess',
      input: { missed: 'MovingArtifact', why: 'The artifact changed after the attempt.' } })).state
    const retried = (yield* staffInput(journal, { line: 'Task', key: taskKey, read: assessed.read, move: 'tryAgain', input: {} })).state
    const sent = retried.tasks.get(taskKey)
    expect(sent?.phase).toMatchObject({ _tag: 'Sent', previous: { _tag: 'Present' } })
    expect(unsettledAttempt(sent!)).toBeUndefined()
    expect(attemptToDrop(retried, sent!)).toBeUndefined()
    const dropped = (yield* ownerInput(journal, { line: 'Task', key: taskKey, read: retried.read, move: 'drop',
      input: { why: 'The retried brief is no longer needed.' } })).state
    const task = dropped.tasks.get(taskKey)!
    expect(task.phase).toMatchObject({ _tag: 'Dropped', observed: { _tag: 'Present' }, found: { _tag: 'None' } })
    expect(unsettledAttempt(task)).toBeUndefined()
    expect(taskDuty(task)).toBe('None')
    expect(waitReason(dropped, task)).toEqual({ _tag: 'Ready' })
    expect(dropRequiresFinding(dropped, task)).toBe(false)
    const words = projectTaskWords(dropped, task)
    expect(words).not.toContain('settles the drop')
    expect(words).not.toContain('has no reported result')
    const wait = yield* waitOnProject(journal, Effect.succeed(session.key), dropped.read)
    expect(wait.step).toEqual({ _tag: 'Awaiting' })
  })))),
)

// A review raise keeps the reported result; that retained result is the raise's observation,
// so the sender may drop the raised task without reporting the same attempt again.
test('a raised review result that was retained drops without another finding', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal, promptDirection, settingsValue(0))).state
    const reported = (yield* staffInput(journal, resultInput(working.read))).state
    const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
    const assigned = (yield* startChild(journal, ready, taskKey, live(ready), 'Review')).state
    const raised = (yield* reportReview(journal, assigned, 'Breaks')).state
    expect(raised.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Raised', retained: { _tag: 'Retained', result: { _tag: 'Attempt' } },
    })
    expect(attemptToDrop(raised, raised.tasks.get(taskKey)!)).toBeUndefined()
    const dropped = (yield* ownerInput(journal, { line: 'Task', key: taskKey, read: raised.read,
      move: 'drop', input: { why: 'The retained result is enough.' } })).state
    const task = dropped.tasks.get(taskKey)!
    expect(task.phase).toMatchObject({ _tag: 'Dropped', observed: { _tag: 'Present' }, found: { _tag: 'None' } })
    expect(unsettledAttempt(task)).toBeUndefined()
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
      input: { summary: { lead: 'Do the smaller corrected task.', points: ['It fits one attempt.'] },
        brief: 'Do the smaller corrected task', why: 'Cut the work to one attempt.' } })).state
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
      input: plan(part('new-left', undefined, 'host'), part('new-right', undefined, 'host')) })).state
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
      input: { attempt: 1, answer: 'The part observed the parent attempt.' } }, live(picked))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: child, read: picked.read, move: 'next',
      input: { attempt: 1, answer: 'The part observed the parent attempt.', found: { _tag: 'Partly' } } },
    live(picked)))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    const reported = (yield* staffInput(journal, { line: 'Task', key: child, read: picked.read, move: 'next',
      input: { attempt: 1, answer: 'The part observed the parent attempt.', found: finding('Partly') } },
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
    // The sender asks the working staff to stop; the finding arrives with the stop.
    project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read,
      move: 'drop', input: { why: 'The part is no longer needed.' } }, live(project))).state
    expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Requested' })
    expect(unsettledAttempt(project.tasks.get(first)!)).toBeUndefined()
    expect(observationWaits(project, project.tasks.get(second)!)).toEqual([])
    // The staff's confirmation without its finding proves nothing.
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'stopped',
      input: { _tag: 'Work', attempt: 1 } }, live(project))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'stopped',
      input: { _tag: 'Work', attempt: 1, found: finding('NotStarted') } }, live(project))).state
    const dropped = project.tasks.get(first)
    expect(dropped?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'NotStarted' } })
    expect(unsettledAttempt(dropped!)).toBeUndefined()
    expect(observationWaits(project, project.tasks.get(second)!)).toEqual([])
    expect(taskAdmission(project, project.tasks.get(second)!, project.read)).toBe('Ready')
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
      input: { attempt: 1, answer: 'The part observed the artifact.' } }, live(project))).state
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
      input: plan(part('left', undefined, 'host'), part('right', undefined, 'host')) })).state
    const left = TaskKey.make('task:left')
    expect(projectTaskWords(first, first.tasks.get(left)!)).toContain(`Observe what attempt 1 of ${taskKey} left`)
    const nested = (yield* staffInput(journal, { line: 'Task', key: left, read: first.read, move: 'split',
      input: plan(part('deep-left', undefined, 'host'), part('deep-right', undefined, 'host')) }, live(first))).state
    const deep = TaskKey.make('task:deep-left')
    expect(inheritedAttempt(nested, nested.tasks.get(deep)!))
      .toMatchObject({ attempt: AttemptNumber.make(1), task: { key: taskKey } })
    expect(projectTaskWords(nested, nested.tasks.get(deep)!)).toContain(`Observe what attempt 1 of ${taskKey} left and report it.`)
    const picked = (yield* pickup(journal, nested, deep, live(nested))).state
    expect(attemptToObserve(picked, picked.tasks.get(deep)!)).toBe(AttemptNumber.make(1))
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: deep, read: picked.read, move: 'next',
      input: { attempt: 1, answer: 'Looks done.' } }, live(picked))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    const reported = (yield* staffInput(journal, { line: 'Task', key: deep, read: picked.read, move: 'next',
      input: { attempt: 1, answer: 'Looks done.', found: finding('Finished') } }, live(picked))).state
    expect(reported.tasks.get(deep)?.phase)
      .toMatchObject({ _tag: 'ReadyToReview', result: { found: { _tag: 'Finished' } } })
  })))),
)
