import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Deferred, Effect, Fiber, Schema } from 'effect'
import { Authority, submit } from '../../../actions/project.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import {
  Direction, DirectionVersion, OptionIndex, Rationale, TaskKey, acceptedVersion, refuse,
  promptCriteriaIn, taskCommandRules, taskPromptCriteria,
  type LiveSession, type Of, type Project, type Refusal, type Task,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { readCommandCapture } from '../../../services/project.ts'
import { open, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import {
  acceptDirection, artifactQuote, promptDirection, resultInput, reviewAs, taskKey, taskLine, toWorking,
} from '../../../../src/store/task.probe.ts'
import { runReadyTaskCommands, runTaskCommands } from '../../../effects/project-commands.ts'
import { liveTaskCommands } from '../../../../adapters/live/task-commands.ts'
import { runProjectCli } from '../../../../adapters/cli/project.ts'

const rule = promptDirection.standards[0]!.rules[0]!
const assigned = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession = session): Effect.Effect<Project, Refusal> =>
  Effect.map(startChild(journal, project, key, live, 'Review'), (committed) => committed.state)
const reviewFacts = (
  criteria: readonly ReturnType<typeof taskPromptCriteria>[number][],
  verdict: 'Holds' | 'Breaks' = 'Holds', evidence: unknown = artifactQuote,
) => ({
  outcomes: criteria.map((criterion) => criterion._tag === 'Rule'
    ? { _tag: verdict, criterion, evidence }
    : { _tag: verdict, criterion, evidence }),
  findings: [],
})
const currentFacts = (
  project: Project, key: Of<typeof TaskKey>, verdict: 'Holds' | 'Breaks' = 'Holds', evidence: unknown = artifactQuote,
) => reviewFacts(taskPromptCriteria(project, project.tasks.get(key)!), verdict, evidence)
const changedFacts = (
  project: Project, key: Of<typeof TaskKey>, verdict: 'Holds' | 'Breaks' = 'Holds', evidence: unknown = artifactQuote,
) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.basis._tag !== 'Recheck') throw new Error('Expected a recheck basis')
  return reviewFacts(promptCriteriaIn(taskPromptCriteria(project, project.tasks.get(key)!), phase.basis.changed), verdict, evidence)
}
const reviewed = (journal: Journal, project: Project, key: Of<typeof TaskKey>, facts: unknown) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Expected an assigned review')
  const live = project.sessions.get(phase.assignment.actor.key)
  if (live?._tag !== 'Live') throw new Error('Expected the live review session')
  return submit(journal, { ...taskLine, key, read: project.read, move: 'review', input: { facts } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, { line: 'Task', key }, live)) }),
  )
}
const latestAccepted = (project: Project): Of<typeof DirectionVersion> => {
  let found: Of<typeof DirectionVersion> | undefined
  let latest = 0
  for (const proposal of project.proposals.values()) {
    const version = acceptedVersion(proposal)
    if (version?.value._tag !== 'Direction') continue
    if (version.acceptedIn > latest) {
      latest = version.acceptedIn
      found = { number: version.number, value: version.value }
    }
  }
  return found ?? project.tasks.get(taskKey)!.direction
}
const accept = (journal: Journal, project: Project, value: Direction) =>
  acceptDirection(journal, project, value, latestAccepted(project))
const commandDirection = (first: string, second: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [
      { ...rule, name: 'A', brief: 'The first command passes.', verification: { _tag: 'Command', text: first } },
      { ...rule, name: 'B', brief: 'The second command passes.', verification: { _tag: 'Command', text: second } },
    ],
  })),
})
const mixedDirection = (commandText: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [
      standard.rules[0]!,
      { ...standard.rules[0]!, name: 'Command check', brief: 'The command passes.', verification: { _tag: 'Command', text: commandText } },
    ],
  })),
})
const commandRuleOf = (project: Project, task: Task) => {
  const found = taskCommandRules(project, task).find(({ verification }) => verification._tag === 'Command')
  if (!found || found.verification._tag !== 'Command') throw new Error('Expected a command rule')
  return found
}

// Finding 9 and B15: a recheck names its receipts by the rule and its own moment, so A and C
// are re-observed rather than aliased by position or reused from an earlier review.
test('a second recheck re-observes unchanged command rules by identity', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const commands = liveTaskCommands(directory)
    const a = "printf 'A\\n' >> counter"
    const b = "printf 'B\\n' >> counter"
    const c = "printf 'C\\n' >> counter"
    const working = yield* toWorking(journal, commandDirection(a, b))
    yield* staffInput(journal, resultInput(working.state.read))
    const queued = (yield* runTaskCommands(journal, taskKey, commands)).state
    const first = yield* assigned(journal, queued, taskKey)
    const done = yield* reviewed(journal, first, taskKey, currentFacts(first, taskKey))
    expect(done.state.tasks.get(taskKey)?.phase._tag).toBe('Done')

    const changed = commandDirection(a, c)
    yield* accept(journal, done.state, changed)
    const rerun = (yield* runTaskCommands(journal, taskKey, commands)).state
    const second = yield* assigned(journal, rerun, taskKey)
    const doneAgain = yield* reviewed(journal, second, taskKey, changedFacts(second, taskKey))
    expect(doneAgain.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    // The changed recheck re-observed A as well as C; the first review's captures are history.
    expect(readFileSync(join(directory, 'counter'), 'utf8')).toBe('A\nB\nA\nC\n')

    const third = yield* accept(journal, doneAgain.state, { ...changed, brief: 'Revised purpose.' } as Direction)
    expect(third.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'ReadyToReview', basis: { _tag: 'Recheck' } })
    const reviewing = (yield* runTaskCommands(journal, taskKey, commands)).state
    expect(reviewing.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Reviewing',
      outcomes: [{ criterion: { name: 'A' } }, { criterion: { name: 'B', verification: { text: c } } }],
    })
    // A further recheck is a new observation moment: A and C run once more.
    expect(readFileSync(join(directory, 'counter'), 'utf8')).toBe('A\nB\nA\nC\nA\nC\n')
  })))), 30_000)

// Finding 8: the capture lives in the journal, so losing the workspace receipt area does
// not turn an issued command into a fresh one. The engine, not the reporting caller,
// drives the queued result to review.
test('the engine resumes a captured command after the receipt area is lost', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, mixedDirection("printf 'resumed\\n' >> engine-count"))
    const ready = yield* staffInput(journal, resultInput(working.state.read))
    const db = new Database(join(path, 'journal.db'))
    try {
      db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON project_event BEGIN SELECT RAISE(ABORT, 'lost write'); END")
      expect(yield* Effect.result(runTaskCommands(journal, taskKey, liveTaskCommands(directory))))
        .toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
      expect((yield* journal.eventsAfter(ready.state.read))).toEqual([])
      db.exec('DROP TRIGGER interrupted')
    } finally { db.close() }
    rmSync(join(directory, '.work', 'command-receipts'), { recursive: true, force: true })

    const reopened = yield* open(path)
    const committed = yield* runReadyTaskCommands(reopened, liveTaskCommands(directory))
    expect(committed).toHaveLength(1)
    expect(committed[0]!.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Reviewing', outcomes: [{ evidence: { observed: { _tag: 'CommandOutput', exit: 0, stdout: '' } } }],
    })
    expect(readFileSync(join(directory, 'engine-count'), 'utf8')).toBe('resumed\n')
  })))), 30_000)

// B20: a review command whose reply was lost is simply run again. The receipt is not an
// unconfirmed state and there is no reconciliation entry: the runner observes again.
test('a review command whose reply was lost is simply run again', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, mixedDirection("printf 'issued\\n' >> rerun-count"))
    const ready = yield* staffInput(journal, resultInput(working.state.read))
    const task = ready.state.tasks.get(taskKey)!
    const rule = commandRuleOf(ready.state, task)
    if (task.phase._tag !== 'ReadyToReview') throw new Error('Expected the reported result')
    const receipt = {
      directory: journal.directory, database: journal.database,
      reportedIn: task.phase.result.reportedIn, slot: OptionIndex.make(0), rule,
    }
    const commands = liveTaskCommands(directory)
    // The effect ran but its reply never reached the caller, so no capture was saved.
    const lossy = { ...commands, run: (command: Parameters<typeof commands.run>[0]) =>
      Effect.flatMap(commands.run(command), () =>
        Effect.fail(refuse('Unavailable', Rationale.make('The reply was lost.')))) }
    expect(yield* Effect.result(runTaskCommands(journal, taskKey, lossy)))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
    expect(readFileSync(join(directory, 'rerun-count'), 'utf8')).toBe('issued\n')
    expect(yield* readCommandCapture(directory, receipt)).toEqual({ _tag: 'NotStarted' })

    const reopened = yield* open(path)
    const reviewed = yield* runTaskCommands(reopened, taskKey, liveTaskCommands(directory))
    expect(reviewed.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing' })
    // Observe-only: the lost reply is recovered by running the command again.
    expect(readFileSync(join(directory, 'rerun-count'), 'utf8')).toBe('issued\nissued\n')
  })))), 30_000)

// Finding 7: a reservation that waits while guidance is replaced must not start the
// external command for the old basis.
test('a command reserved before a basis replacement is not started', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const commands = liveTaskCommands(directory)
    const working = yield* toWorking(journal, mixedDirection("printf 'old\\n' >> live-output"))
    const ready = yield* staffInput(journal, resultInput(working.state.read))
    const begun = yield* Deferred.make<void>()
    const go = yield* Deferred.make<void>()
    const pausing = {
      ...commands,
      reserve: (receipt: Parameters<typeof commands.reserve>[0]) => Effect.andThen(Deferred.succeed(begun, undefined),
        Effect.andThen(Deferred.await(go), commands.reserve(receipt))),
    }
    const pending = yield* Effect.forkScoped(Effect.result(runTaskCommands(journal, taskKey, pausing)))
    yield* Deferred.await(begun)
    const oldTask = ready.state.tasks.get(taskKey)!
    const oldRule = commandRuleOf(ready.state, oldTask)
    if (oldTask.phase._tag !== 'ReadyToReview') throw new Error('Expected the reported result')
    const oldReceipt = {
      directory: journal.directory, database: journal.database,
      reportedIn: oldTask.phase.result.reportedIn, slot: OptionIndex.make(0), rule: oldRule,
    }
    const replaced = yield* accept(journal, ready.state, mixedDirection("printf 'new\\n' >> live-output"))
    expect(replaced.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'ReadyToReview' })
    yield* Deferred.succeed(go, undefined)
    expect(yield* Fiber.join(pending)).toMatchObject({ _tag: 'Failure', failure: { code: 'Stale' } })
    expect(existsSync(join(directory, 'live-output'))).toBe(false)
    // The reservation belonged to a command that never started, so it is released.
    expect(yield* readCommandCapture(directory, oldReceipt)).toEqual({ _tag: 'NotStarted' })
  })))), 30_000)

// Finding 10: the reporter is not the only driver. `work wait` is the engine's poll, so it
// resumes a captured run whose reporter died before the review append.
test('work wait resumes a captured command whose reporter died', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, mixedDirection('cat output'))
    const reported = (yield* staffInput(journal, resultInput(working.state.read))).state
    const commands = liveTaskCommands(directory)
    const db = new Database(join(path, 'journal.db'))
    try {
      db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON project_event BEGIN SELECT RAISE(ABORT, 'lost write'); END")
      expect(yield* Effect.result(runTaskCommands(journal, taskKey, commands)))
        .toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
      db.exec('DROP TRIGGER interrupted')
      expect(yield* journal.eventsAfter(reported.read)).toEqual([])
      const printed: string[] = []
      const status = yield* Effect.promise(() => runProjectCli(['wait'], {
        cwd: directory, isTTY: true, env: { ...process.env },
        out: (text) => printed.push(text), err: (text) => printed.push(text),
      }))
      expect(status).toBe(0)
      const after = yield* readOpenProject(journal)
      expect(after.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Waiting' } })
      // The capture is appended; the external command never runs twice.
      expect(readFileSync(join(directory, 'output'), 'utf8')).toBe('7')
    } finally { db.close() }
  })))), 30_000)
