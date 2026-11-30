import { Effect, Result, Schema } from 'effect'
import { readOpenProject } from '../actions/staff-session.ts'
import { recordTaskCommands } from '../actions/task.ts'
import {
  CommandOutcome, OptionIndex, Rationale, Rule, refuse, taskCommandRules, activeWork, taskMembership,
  type Command, type CommandOutput, type EventNumber, type Of, type Refusal, type TaskKey, type WholeFile,
} from '../schema/project.ts'
import type { CommandCapture, CommandRecord, Committed, Journal } from '../services/project.ts'

export interface TaskCommands {
  readonly files: (files: readonly WholeFile[]) => Effect.Effect<void, Refusal>
  readonly read: (receipt: CommandRecord) => Effect.Effect<CommandCapture, Refusal>
  readonly reserve: (receipt: CommandRecord) => Effect.Effect<
    { readonly _tag: 'Reserved'; readonly release: Effect.Effect<void, Refusal> } | { readonly _tag: 'Exists' },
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
  journal: Journal, reportedIn: Of<typeof EventNumber>, occurrence: number, rule: CommandOutcome['rule'],
): CommandRecord => ({
  directory: journal.directory, database: journal.database, reportedIn, slot: OptionIndex.make(occurrence), rule,
})

// An issued command belongs to the exact result and basis it was authorized for. Re-read
// before starting and after capturing so a replaced basis is never extended.
const stillCurrent = (
  journal: Journal, key: Of<typeof TaskKey>,
  expected: { changedIn: Of<typeof EventNumber>; reportedIn: Of<typeof EventNumber>; basis: string },
) => Effect.gen(function* () {
  const project = yield* readOpenProject(journal)
  const task = project.tasks.get(key)
  const phase = task?.phase
  if (!task || phase?._tag !== 'ReadyToReview' || task.changedIn !== expected.changedIn ||
      phase.result.reportedIn !== expected.reportedIn || JSON.stringify(phase.basis) !== expected.basis)
    return yield* Effect.fail(replaced())
  return project
})

export const runTaskCommands = (
  journal: Journal, key: Of<typeof TaskKey>, commands: TaskCommands,
): Effect.Effect<Committed, Refusal> => Effect.gen(function* () {
  const project = yield* readOpenProject(journal)
  const task = project.tasks.get(key)
  if (!activeWork(project) || !task || task.phase._tag !== 'ReadyToReview')
    return yield* Effect.fail(refuse('WrongMove', Rationale.make('Run commands for a committed result awaiting review.')))
  const { result, basis } = task.phase
  const expected = { changedIn: task.changedIn, reportedIn: result.reportedIn, basis: JSON.stringify(basis) }
  // A recheck is a new observation moment: its receipts start after the artifact's review.
  const observedIn = basis._tag === 'Recheck' ? task.changedIn : result.reportedIn
  const outcomes: CommandOutcome[] = []
  const rules = taskCommandRules(project, task)
  const slots = occurrences(rules)
  for (const [index, rule] of rules.entries()) {
    const command = rule.verification
    if (command._tag !== 'Command') continue
    if (result._tag !== 'Attempt')
      return yield* Effect.fail(refuse('WrongMove', Rationale.make('Run commands against a work result with its own file material.')))
    const receipt = receiptOf(journal, observedIn, slots[index]!, rule)
    const capture = yield* commands.read(receipt)
    let outcome: CommandOutcome
    if (capture._tag === 'Captured') {
      outcome = capture.outcome
    } else {
      // A review command only observes the target (B14). A receipt left issued without a
      // capture is a lost reply: the command is simply run again, and never reused.
      yield* stillCurrent(journal, key, expected)
      yield* commands.files(result.files)
      const reservation = yield* commands.reserve(receipt)
      // The reservation can spend time waiting behind another writer; the basis may have
      // been replaced before the external command started.
      const current = yield* Effect.result(stillCurrent(journal, key, expected))
      if (Result.isFailure(current)) {
        // The command never started, so the receipt is not an issuance to keep.
        if (reservation._tag === 'Reserved') yield* reservation.release
        return yield* Effect.fail(current.failure)
      }
      const evidence = yield* commands.run(command)
      yield* commands.files(result.files)
      const captured = { _tag: evidence.exit === 0 ? 'Holds' : 'Breaks', evidence, rule } as const
      if (!Schema.is(CommandOutcome)(captured)) return yield* Effect.fail(invalid())
      outcome = captured
      // Keep the captured outcome even when the basis is replaced mid-run: the receipt
      // belongs to its observation moment, while the append below is refused.
      yield* commands.save(receipt, outcome)
      yield* stillCurrent(journal, key, expected)
    }
    // A capture is a receipt of the image it observed; a changed image is not that basis.
    yield* commands.files(result.files)
    if (!Schema.is(CommandOutcome)(outcome) || JSON.stringify(outcome.rule) !== JSON.stringify(rule))
      return yield* Effect.fail(invalid())
    outcomes.push(outcome)
  }
  return yield* recordTaskCommands(journal, key, project.read, outcomes)
})

// Drive every committed result that is waiting on commands, not only the caller that
// recorded the report. A captured run is appended; an issued one without a capture is
// simply run again.
export const runReadyTaskCommands = (
  journal: Journal, commands: TaskCommands,
): Effect.Effect<readonly Committed[], Refusal> => Effect.gen(function* () {
  const project = yield* readOpenProject(journal)
  if (!activeWork(project)) return []
  const keys = [...project.tasks.values()]
    .filter((task) => taskMembership(project, task) === 'Current' && task.phase._tag === 'ReadyToReview' &&
      task.phase.result._tag === 'Attempt' &&
      taskCommandRules(project, task).some(({ verification }) => verification._tag === 'Command'))
    .map((task) => task.key)
  const committed: Committed[] = []
  for (const key of keys) {
    const outcome = yield* Effect.result(runTaskCommands(journal, key, commands))
    if (Result.isSuccess(outcome)) committed.push(outcome.success)
  }
  return committed
})
