import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Schema } from 'effect'
import { waitOnProject } from '../../../../adapters/cli/commands/project.ts'
import { projectTaskWords } from '../../../../adapters/words/project.ts'
import { create, host, open, ownerInput, session, staffInput, startSession, withJournal } from '../../../../src/store/project.probe.ts'
import { direction } from '../../../../src/store/proposal.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import {
  activateTasks, artifactQuote, draftFor, promptDirection, reportReview, resultInput, send, taskKey, toWorking,
} from '../../../../src/store/task.probe.ts'
import { RetryLimit } from '../../../actions/project.ts'
import { observeSession, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  AttemptNumber, Direction, PartOrder, RetryLimit as Limit, StaffSessionKey, TaskKey, observationWaits, staffedIn, taskAdmission,
  unsettledAttempt, type Of, type Project,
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
// The model's first pickup starts attempt 1. Real starts from a Sent task.
const sentProject = (journal: Journal) => Effect.gen(function* () {
  const project = yield* projectFor(journal)
  return (yield* send(journal, project.read)).state
})

for (const kind of ['success', 'fault', 'mutant'] as const) test('unsettled attempt witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const check = 'unsettledAttempt'
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const final = record(trace.states.at(-1)!.state)
    const journal = yield* open(path)
    let project = yield* sentProject(journal)
    let actor = live(project)
    let brief = ''
    let disagreement = false
    for (const step of trace.states.slice(1)) {
      switch (step.action) {
        case '': break
        case 'begin':
          brief = projectTaskWords(project, project.tasks.get(taskKey)!)
          project = (yield* pickup(journal, project, taskKey, actor)).state
          break
        case 'crash':
        case 'partial':
          project = (yield* endAttempt(journal, project)).state
          expect(project.tasks.get(taskKey)?.phase._tag).toBe('Sent')
          break
        case 'pickup': {
          const choice = picked(step.picks.brief)
          const attempt = unsettledAttempt(project.tasks.get(taskKey)!)
          brief = projectTaskWords(project, project.tasks.get(taskKey)!)
          if (attempt !== undefined) {
            expect(brief).toContain(`Observe what attempt ${attempt} left and report it.`)
            if (choice === 'Fresh') {
              // The mutant restores plain restart-to-Sent; the real derivation
              // still tells the next attempt to observe, so the two disagree.
              disagreement = true
              break
            }
          }
          if (project.sessions.get(actor.key)?._tag !== 'Live') {
            const replaced = yield* replace(journal, project)
            project = replaced.state
            actor = live(project, replaced.key)
          }
          project = (yield* pickup(journal, project, taskKey, actor)).state
          break
        }
        case 'finish':
          project = (yield* staffInput(journal, resultInput(project.read), actor)).state
          break
        default: throw new Error('Unexpected witness action: ' + step.action)
      }
      if (disagreement) break
    }
    const handed = final.handed
    if (!Array.isArray(handed)) throw new Error('Missing handout set')
    expect(handed.map((value) => typeof value === 'string' ? value : record(value).tag))
      .toContain(kind === 'mutant' ? 'Fresh' : 'Observe')
    expect(final.crashed).toBe(true)
    if (kind === 'fault') expect(final.partial).toBe(true)
    if (kind === 'success') {
      expect(disagreement).toBe(false)
      expect(brief).toContain('Already done: that is the result; do not redo it.')
      expect(project.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 2 } })
    }
    if (kind === 'fault') {
      expect(disagreement).toBe(false)
      expect(unsettledAttempt(project.tasks.get(taskKey)!)).toBe(AttemptNumber.make(2))
      expect(projectTaskWords(project, project.tasks.get(taskKey)!))
        .toContain('Observe what attempt 2 left and report it.')
    }
    if (kind === 'mutant') {
      expect(disagreement).toBe(true)
      expect(final.freshOnDirty).toBe(true)
    }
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
    expect(unsettledAttempt(pickedUp.tasks.get(taskKey)!)).toBeUndefined()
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
  })))),
)

test('a started drop leaves the Finished successor waiting until an observation is reported', () =>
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
    project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'drop',
      input: { why: 'The part is no longer needed.' } }, live(project))).state
    project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'stopped',
      input: { _tag: 'Work', attempt: 1 } }, live(project))).state
    expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped' })
    expect(unsettledAttempt(project.tasks.get(first)!)).toBe(AttemptNumber.make(1))
    expect(observationWaits(project, project.tasks.get(second)!)).toEqual([first])
    expect(taskAdmission(project, project.tasks.get(second)!, project.read)).toBe('Allowed')
    expect(yield* Effect.result(pickup(journal, project, second, live(project))))
      .toMatchObject({ _tag: 'Failure', failure: { why: expect.stringContaining('Observe what ' + first + ' attempt 1') } })
    const wait = yield* waitOnProject(journal, Effect.succeed(session.key), project.read)
    expect(wait.step).toEqual({ _tag: 'Awaiting' })
    const words = projectTaskWords(project, project.tasks.get(second)!)
    expect(words).toContain(`Observe what attempt 1 of ${first} left and report it.`)
    expect(words).toContain(`This part waits until ${first} attempt 1 is observed and reported.`)
  })))),
)

// B13/finding 6: local ownership and remote settlement are different. A drop that carries a
// reported observation is settled, so a Serial Finished successor may start; a drop from work
// without one stays unsettled (the test above).
test('a drop after its observation is reported lets the Finished successor start', () =>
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
    project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'drop',
      input: { why: 'The observation is enough.' } }, live(project))).state
    const dropped = project.tasks.get(first)
    expect(dropped?.phase).toMatchObject({ _tag: 'Dropped', observed: { _tag: 'Present' } })
    expect(unsettledAttempt(dropped!)).toBeUndefined()
    expect(observationWaits(project, project.tasks.get(second)!)).toEqual([])
    const started = yield* pickup(journal, project, second, live(project))
    expect(started.state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1 } })
  })))),
)
