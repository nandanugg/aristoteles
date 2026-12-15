import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { Effect, Schema } from 'effect'
import { Authority, submit } from '../actions/project.ts'
import { readOpenProject, startChild } from '../actions/staff-session.ts'
import {
  Direction, DirectionVersion, OptionIndex, Rationale, TaskKey, acceptedVersion, refuse,
  promptCriteriaIn, taskCommandRules, taskPromptCriteria,
  type LiveSession, type Of, type Project, type Refusal, type Task,
} from '../schema/project.ts'
import type { Journal } from '../services/project.ts'
import { readCommandCapture } from '../services/project.ts'
import { open, session, staffInput, withJournal } from '../../src/store/project.probe.ts'
import {
  acceptDirection, artifactQuote, promptDirection, resultInput, reviewAs, taskKey, taskLine, toWorking,
} from '../../src/store/task.probe.ts'
import { liveTaskCommands } from '../../adapters/live/task-commands.ts'
import { runReadyTaskCommands, runTaskCommands, type TaskCommands } from './project-commands.ts'

const rule = promptDirection.standards[0]!.rules[0]!

const assigned = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession = session): Effect.Effect<Project, Refusal> =>
  Effect.map(startChild(journal, project, key, live, 'Review'), (committed) => committed.state)

const reviewFacts = (
  criteria: readonly ReturnType<typeof taskPromptCriteria>[number][],
  verdict: 'Holds' | 'Breaks' = 'Holds', evidence: unknown = artifactQuote,
) => ({
  outcomes: criteria.map((criterion) => ({ _tag: verdict, criterion, evidence })),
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

test('Recheck keys command receipts by observation moment so subsequent rechecks re-execute unchanged command rules', () => withJournal((path) =>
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
    expect(readFileSync(join(directory, 'counter'), 'utf8')).toBe('A\nB\nA\nC\n')

    const third = yield* accept(journal, doneAgain.state, { ...changed, brief: 'Revised purpose.' } as Direction)
    expect(third.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'ReadyToReview', basis: { _tag: 'Recheck' } })
    const reviewing = (yield* runTaskCommands(journal, taskKey, commands)).state
    expect(reviewing.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Reviewing',
      outcomes: [{ criterion: { name: 'A' } }, { criterion: { name: 'B', verification: { text: c } } }],
    })
    expect(readFileSync(join(directory, 'counter'), 'utf8')).toBe('A\nB\nA\nC\nA\nC\n')
  })))), 30_000)

test('runReadyTaskCommands commits a saved command capture for a ReadyToReview task without re-running the command', () => withJournal((path) =>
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
      expect(yield* journal.eventsAfter(ready.state.read)).toEqual([])
      db.exec('DROP TRIGGER interrupted')
    } finally { db.close() }

    const reopened = yield* open(path)
    const committed = yield* runReadyTaskCommands(reopened, liveTaskCommands(directory))
    expect(committed).toHaveLength(1)
    expect(committed[0]!.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Reviewing', outcomes: [{ evidence: { observed: { _tag: 'CommandOutput', exit: 0, stdout: '' } } }],
    })
    expect(readFileSync(join(directory, 'engine-count'), 'utf8')).toBe('resumed\n')
  })))), 30_000)

test('runTaskCommands releases its reservation to NotStarted when commands.run fails with Unavailable so a retry re-runs the command', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, mixedDirection("printf 'issued\\n' >> rerun-count"))
    const ready = yield* staffInput(journal, resultInput(working.state.read))
    const task = ready.state.tasks.get(taskKey)!
    const commandRule = commandRuleOf(ready.state, task)
    if (task.phase._tag !== 'ReadyToReview') throw new Error('Expected the reported result')
    const receipt = {
      directory: journal.directory, database: journal.database,
      reportedIn: task.phase.result.reportedIn, slot: OptionIndex.make(0), rule: commandRule,
    }
    const commands = liveTaskCommands(directory)
    const lossy = {
      ...commands,
      run: (command: Parameters<typeof commands.run>[0]) =>
        Effect.flatMap(commands.run(command), () =>
          Effect.fail(refuse('Unavailable', Rationale.make('The reply was lost.')))),
    }
    expect(yield* Effect.result(runTaskCommands(journal, taskKey, lossy)))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
    expect(readFileSync(join(directory, 'rerun-count'), 'utf8')).toBe('issued\n')
    expect(yield* readCommandCapture(directory, receipt)).toEqual({ _tag: 'NotStarted' })

    const reopened = yield* open(path)
    const reviewing = yield* runTaskCommands(reopened, taskKey, liveTaskCommands(directory))
    expect(reviewing.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing' })
    expect(readFileSync(join(directory, 'rerun-count'), 'utf8')).toBe('issued\nissued\n')
  })))), 30_000)

const singleCommandDirection = (text: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [{ ...rule, name: 'Observed', brief: 'The marker holds.', verification: { _tag: 'Command', text } }],
  })),
})

const heldCommands: TaskCommands = {
  files: () => Effect.void,
  read: () => Effect.succeed({ _tag: 'NotStarted' }),
  reserve: () => Effect.succeed({ _tag: 'Exists' }),
  save: () => Effect.void,
  run: () => Effect.die(new Error('A held guard must not run the command.')),
}

const readyForMarkerCommand = (journal: Journal, commandText: string) => Effect.gen(function* () {
  const working = yield* toWorking(journal, singleCommandDirection(commandText))
  return (yield* staffInput(journal, {
    line: 'Task', key: taskKey, read: working.state.read, move: 'next',
    input: { attempt: 1, answer: 'Wrote the marker' },
  })).state
})

test('runTaskCommands fails with Unavailable without running the command or appending events when commands.reserve returns Exists', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'marker'), '3')
    const journal = yield* open(path)
    const ready = yield* readyForMarkerCommand(journal, 'cat marker')
    const held = yield* Effect.result(runTaskCommands(journal, taskKey, heldCommands))
    expect(held).toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
    expect(yield* journal.eventsAfter(ready.read)).toEqual([])
  })))), 30_000)

test('runTaskCommands runs the command once to move a ReadyToReview task to Reviewing once the command guard is free', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'marker'), '3')
    const journal = yield* open(path)
    yield* readyForMarkerCommand(journal, "printf 'ran\\n' >> guard-count; cat marker")
    yield* Effect.result(runTaskCommands(journal, taskKey, heldCommands))
    const once = yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))
    expect(once.event.from).toBe('ReadyToReview')
    expect(once.state.tasks.get(taskKey)?.phase._tag).toBe('Reviewing')
    expect(readFileSync(join(directory, 'guard-count'), 'utf8')).toBe('ran\n')
  })))), 30_000)

test('repeating runTaskCommands after a task reaches Reviewing refuses with WrongMove without re-running the command or appending events', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'marker'), '3')
    const journal = yield* open(path)
    yield* readyForMarkerCommand(journal, "printf 'ran\\n' >> repeat-count; cat marker")
    const reviewing = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const repeated = yield* Effect.result(runTaskCommands(journal, taskKey, liveTaskCommands(directory)))
    expect(repeated).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    expect((yield* readOpenProject(journal)).read).toBe(reviewing.read)
    expect(readFileSync(join(directory, 'repeat-count'), 'utf8')).toBe('ran\n')
  })))), 30_000)
