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

const blocked = () => refuse('Unavailable', Rationale.make(
  'A command’s completion is unconfirmed. Recover its captured output before continuing.',
))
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
    let capture = yield* commands.read(receipt)
    if (capture._tag === 'NotStarted') {
      yield* stillCurrent(journal, key, expected)
      yield* commands.files(result.files)
      const reservation = yield* commands.reserve(receipt)
      if (reservation._tag === 'Reserved') {
        // The reservation can spend time waiting behind another writer; the basis may have
        // been replaced before the external command started.
        const current = yield* Effect.result(stillCurrent(journal, key, expected))
        if (Result.isFailure(current)) {
          // The command never started, so this is not an issuance to reconcile.
          yield* reservation.release
          return yield* Effect.fail(current.failure)
        }
        const evidence = yield* commands.run(command)
        yield* commands.files(result.files)
        const outcome = { _tag: evidence.exit === 0 ? 'Holds' : 'Breaks', evidence, rule } as const
        if (!Schema.is(CommandOutcome)(outcome)) return yield* Effect.fail(invalid())
        // Keep the captured outcome even when the basis is replaced mid-run: the issuance
        // stays recoverable, while the append below is refused for the new basis.
        yield* commands.save(receipt, outcome)
        yield* stillCurrent(journal, key, expected)
      }
      capture = yield* commands.read(receipt)
    }
    if (capture._tag !== 'Captured') return yield* Effect.fail(blocked())
    // A capture is a receipt of the image it observed; a changed image is not that basis.
    yield* commands.files(result.files)
    if (!Schema.is(CommandOutcome)(capture.outcome) || JSON.stringify(capture.outcome.rule) !== JSON.stringify(rule))
      return yield* Effect.fail(invalid())
    outcomes.push(capture.outcome)
  }
  return yield* recordTaskCommands(journal, key, project.read, outcomes)
})

// Drive every committed result that is waiting on commands, not only the caller that
// recorded the report. A captured run is appended; an unconfirmed one stays blocked.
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

export const taskCommandBlock = (
  journal: Journal, key: Of<typeof TaskKey>, commands: TaskCommands,
): Effect.Effect<Refusal['why'] | null, Refusal> => Effect.gen(function* () {
  const project = yield* readOpenProject(journal)
  const task = project.tasks.get(key)
  if (task?.phase._tag !== 'ReadyToReview') return null
  const { reportedIn } = task.phase.result
  const observedIn = task.phase.basis._tag === 'Recheck' ? task.changedIn : reportedIn
  const rules = taskCommandRules(project, task)
  const slots = occurrences(rules)
  for (const [index, rule] of rules.entries()) {
    if (rule.verification._tag !== 'Command') continue
    const state = yield* commands.read(receiptOf(journal, observedIn, slots[index]!, rule))
    if (state._tag === 'Running') return blocked().why
  }
  return null
})

// A provider can recover an exact capture after losing the response to an issued command.
export const recoverTaskCommand = (
  journal: Journal, key: Of<typeof TaskKey>, reportedIn: Of<typeof EventNumber>,
  outcome: CommandOutcome, commands: TaskCommands,
): Effect.Effect<void, Refusal> => Effect.gen(function* () {
  const project = yield* readOpenProject(journal)
  const task = project.tasks.get(key)
  if (task?.phase._tag !== 'ReadyToReview' || task.phase.result.reportedIn !== reportedIn)
    return yield* Effect.fail(refuse('Stale', Rationale.make('The committed work result has changed.')))
  if (!Schema.is(CommandOutcome)(outcome)) return yield* Effect.fail(invalid())
  const observedIn = task.phase.basis._tag === 'Recheck' ? task.changedIn : reportedIn
  const rules = taskCommandRules(project, task)
  const slots = occurrences(rules)
  const matches = rules.flatMap((rule, index) => JSON.stringify(rule) === JSON.stringify(outcome.rule)
    ? [receiptOf(journal, observedIn, slots[index]!, outcome.rule)] : [])
  const running: CommandRecord[] = []
  for (const receipt of matches) {
    if ((yield* commands.read(receipt))._tag === 'Running') running.push(receipt)
  }
  const [receipt] = running.length ? running : matches
  if (!receipt || (running.length ? running.length !== 1 : matches.length !== 1)) return yield* Effect.fail(invalid())
  if ((yield* commands.read(receipt))._tag === 'NotStarted') return yield* Effect.fail(invalid())
  yield* commands.save(receipt, outcome)
})
