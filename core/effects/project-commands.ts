import { Effect, Result, Schema } from 'effect'
import { readOpenProjectWithHistory } from '../actions/staff-session.ts'
import { recordTaskCommands } from '../actions/task.ts'
import {
  CommandOutcome, OptionIndex, Rationale, Rule, refuse, taskCommandRules, activeWork, taskMembership,
  type Command, type CommandOutput, type EventNumber, type Of, type Project, type Refusal, type Task, type TaskKey, type WholeFile,
} from '../schema/project.ts'
import { currentCollectedFiles } from '../state/parent-review.ts'
import type { History } from '../state/history.ts'
import type { CommandCapture, CommandRecord, Committed, Journal } from '../services/project.ts'

export interface TaskCommands {
  readonly files: (files: readonly WholeFile[]) => Effect.Effect<void, Refusal>
  readonly read: (receipt: CommandRecord) => Effect.Effect<CommandCapture, Refusal>
  readonly reserve: (receipt: CommandRecord) => Effect.Effect<
    { readonly _tag: 'Reserved'; readonly release: Effect.Effect<void> } | { readonly _tag: 'Exists' },
    Refusal
  >
  readonly save: (receipt: CommandRecord, outcome: CommandOutcome) => Effect.Effect<void, Refusal>
  readonly run: (command: Of<typeof Command>) => Effect.Effect<Of<typeof CommandOutput>, Refusal>
}

const invalid = () => refuse('InvalidEvidence', Rationale.make('The captured result must match the pinned command rule.'))
const replaced = () => refuse('Stale', Rationale.make('The review basis was replaced before the command ran.'))

// A command rule keeps its receipt wherever it sits among the task's rules. Equal rules
// are told apart by their occurrence; the receipt itself also names the rule, so a
// changed rule never inherits an older capture.
const occurrences = (rules: readonly Of<typeof Rule>[]) => {
  const seen = new Map<string, number>()
  return rules.map((rule) => {
    if (rule.verification._tag !== 'Command') return 0
    const text = JSON.stringify(rule)
    const occurrence = seen.get(text) ?? 0
    seen.set(text, occurrence + 1)
    return occurrence
  })
}

const receiptOf = (
  journal: Journal, reportedIn: Of<typeof EventNumber>, occurrence: number, rule: CommandOutcome['criterion'],
): CommandRecord => ({
  directory: journal.directory, database: journal.database, reportedIn, slot: OptionIndex.make(occurrence), rule,
})

// The image a review observes: a leaf's own files, or the current whole its collected parts
// compose. The workspace must hold exactly that image before and after the command runs.
type ReviewResult = Extract<Of<typeof Task>['phase'], { _tag: 'ReadyToReview' }>['result']
const reviewMaterial = (
  project: Project, history: History, result: ReviewResult,
): Result.Result<readonly WholeFile[], Refusal> =>
  result._tag === 'Attempt'
    ? Result.succeed(result.files)
    : Result.map(currentCollectedFiles(project, history, result), (files) =>
      [...files.values()].map(({ file }) => file))

// An issued command belongs to the exact result and basis it was authorized for. Re-read
// before starting and after capturing so a replaced basis is never extended. A collected
// result is current only while every part still stands at the exact Done it named.
const stillCurrent = (
  journal: Journal, key: Of<typeof TaskKey>,
  expected: { changedIn: Of<typeof EventNumber>; reportedIn: Of<typeof EventNumber>; basis: string },
) => Effect.gen(function* () {
  const { project, history } = yield* readOpenProjectWithHistory(journal)
  const task = project.tasks.get(key)
  const phase = task?.phase
  if (!task || phase?._tag !== 'ReadyToReview' || task.changedIn !== expected.changedIn ||
      phase.result.reportedIn !== expected.reportedIn || JSON.stringify(phase.basis) !== expected.basis)
    return yield* Effect.fail(replaced())
  if (phase.result._tag === 'CollectedResults' && !phase.result.results.every(({ task: partKey, doneIn }) => {
    const part = project.tasks.get(partKey)
    return part?.phase._tag === 'Done' && part.changedIn === doneIn
  })) return yield* Effect.fail(replaced())
  return { project, history }
})

export const runTaskCommands = (
  journal: Journal, key: Of<typeof TaskKey>, commands: TaskCommands,
): Effect.Effect<Committed, Refusal> => Effect.gen(function* () {
  const { project, history } = yield* readOpenProjectWithHistory(journal)
  const task = project.tasks.get(key)
  if (!activeWork(project) || !task || task.phase._tag !== 'ReadyToReview')
    return yield* Effect.fail(refuse('WrongMove', Rationale.make('Run commands for a committed result awaiting review.')))
  const { result, basis } = task.phase
  const material = reviewMaterial(project, history, result)
  if (Result.isFailure(material)) return yield* Effect.fail(material.failure)
  const files = material.success
  const expected = { changedIn: task.changedIn, reportedIn: result.reportedIn, basis: JSON.stringify(basis) }
  // A recheck is a new observation moment: its receipts start after the artifact's review.
  const observedIn = basis._tag === 'Recheck' ? task.changedIn : result.reportedIn
  const outcomes: CommandOutcome[] = []
  const rules = taskCommandRules(project, task)
  const slots = occurrences(rules)
  for (const [index, rule] of rules.entries()) {
    const command = rule.verification
    if (command._tag !== 'Command') continue
    const receipt = receiptOf(journal, observedIn, slots[index]!, rule)
    const capture = yield* commands.read(receipt)
    let outcome: CommandOutcome
    if (capture._tag === 'Captured') {
      outcome = capture.outcome
    } else {
      // A review command only observes the target (B14). A receipt left issued without a
      // capture is a lost reply: the command is simply run again, but only while no live
      // runner holds its execution guard.
      yield* stillCurrent(journal, key, expected)
      yield* commands.files(files)
      const reservation = yield* commands.reserve(receipt)
      if (reservation._tag === 'Exists') {
        // Another runner holds the guard, or it captured while this one waited. Read once
        // more: a capture is usable, a receipt still without one is a live execution.
        const settled = yield* commands.read(receipt)
        if (settled._tag !== 'Captured')
          return yield* Effect.fail(refuse('Unavailable', Rationale.make('Another runner is executing this command.')))
        outcome = settled.outcome
      } else {
        // The guard covers the external command and the append's evidence. Its finalizer
        // runs on failure and interruption; process death releases the kernel lock.
        const started = yield* Effect.result(Effect.gen(function* () {
          // The reservation can spend time waiting behind another writer; the basis may
          // have been replaced before the external command started.
          const current = yield* Effect.result(stillCurrent(journal, key, expected))
          if (Result.isFailure(current)) return yield* Effect.fail(current.failure)
          const evidence = yield* commands.run(command)
          yield* commands.files(files)
          const captured = { _tag: evidence.exit === 0 ? 'Holds' : 'Breaks',
            evidence: { ...evidence, source: { _tag: 'None' as const }, target: { _tag: 'None' as const } }, criterion: rule } as const
          if (!Schema.is(CommandOutcome)(captured)) return yield* Effect.fail(invalid())
          // Keep the captured outcome even when the basis is replaced mid-run: the receipt
          // belongs to its observation moment, while the append below is refused.
          yield* commands.save(receipt, captured)
          return captured
        }).pipe(Effect.ensuring(reservation.release)))
        if (Result.isFailure(started)) return yield* Effect.fail(started.failure)
        outcome = started.success
        yield* stillCurrent(journal, key, expected)
      }
    }
    // A capture is a receipt of the image it observed; a changed image is not that basis.
    yield* commands.files(files)
    if (!Schema.is(CommandOutcome)(outcome) || JSON.stringify(outcome.criterion) !== JSON.stringify(rule))
      return yield* Effect.fail(invalid())
    outcomes.push(outcome)
  }
  return yield* recordTaskCommands(journal, key, project.read, outcomes)
})

// Drive every committed result that is waiting for review, not only the caller that
// recorded the report: a command rule runs first, and a review with no command rule takes
// its empty outcome list in one ordinary move. A captured run is appended; an issued one
// without a capture is simply run again. A parent observes its collected whole at its own
// review moment.
export const runReadyTaskCommands = (
  journal: Journal, commands: TaskCommands,
): Effect.Effect<readonly Committed[], Refusal> => Effect.gen(function* () {
  const { project } = yield* readOpenProjectWithHistory(journal)
  if (!activeWork(project)) return []
  const keys = [...project.tasks.values()]
    .filter((task) => taskMembership(project, task) === 'Current' && task.phase._tag === 'ReadyToReview')
    .map((task) => task.key)
  const committed: Committed[] = []
  for (const key of keys) {
    const outcome = yield* Effect.result(runTaskCommands(journal, key, commands))
    if (Result.isSuccess(outcome)) committed.push(outcome.success)
  }
  return committed
})
