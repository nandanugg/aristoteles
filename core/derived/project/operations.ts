import { Schema } from 'effect'
import {
  type Name, type Of, type Operation, type StoredEvent, type Task,
} from '../../schema/project.ts'

// The operations the task's current record still carries. A Working attempt owns its own;
// a Sent, Split or Dropped task carries the attempt that just died in `lastAttempt`; a
// reported result carries its attempt. A Raised task keeps both the raised attempt and the
// retained result, so both are shown; equal handles appear once.
export const taskOperations = (task: Task): readonly Operation[] => {
  const phase = task.phase
  const operations = phase._tag === 'Working'
    ? [
      ...(phase.lastAttempt._tag === 'Attempted' ? phase.lastAttempt.operations : []),
      ...phase.attempt.operations,
    ]
    : phase._tag === 'Sent' || phase._tag === 'Split' || phase._tag === 'Dropped'
      ? phase.lastAttempt._tag === 'Attempted' ? phase.lastAttempt.operations : []
      : phase._tag === 'ReadyToReview' || phase._tag === 'Reviewing' || phase._tag === 'Done'
        ? phase.result._tag === 'Attempt' ? phase.result.attempt.operations : []
        : phase._tag === 'Raised'
          ? [
            ...(phase.retained._tag === 'Retained' && phase.retained.result._tag === 'Attempt'
              ? phase.retained.result.attempt.operations : []),
            ...(phase.attempt._tag === 'Attempted' ? phase.attempt.operations : []),
          ]
          : []
  const seen = new Set<string>()
  return operations.filter(({ handle }) => {
    if (seen.has(handle)) return false
    seen.add(handle)
    return true
  })
}

export const FailureCount = Schema.Int
  .check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }))
  .pipe(Schema.brand('FailureCount'))

export type OperationFailure = Readonly<{ readonly kind: Of<typeof Name>; readonly failures: Of<typeof FailureCount> }>

// Failed operations by kind across the whole journal: every `track` event that moved a
// Working task to a Failed status counts, in every task and run, including a dropped task,
// a restarted or superseded attempt, and a completed earlier run. The pipeline reads this
// as evidence for a guidance fix at the task's tier; it never decides a move.
export const operationFailures = (events: readonly StoredEvent[]): readonly OperationFailure[] => {
  const counts = new Map<string, OperationFailure>()
  for (const event of events)
    if (event.line === 'Task' && event.from === 'Working' && event.move === 'track' &&
        event.input.status._tag === 'Failed') {
      const seen = counts.get(event.input.kind)
      counts.set(event.input.kind, seen
        ? { kind: seen.kind, failures: FailureCount.make(seen.failures + 1) }
        : { kind: event.input.kind, failures: FailureCount.make(1) })
    }
  return [...counts.values()].sort((left, right) =>
    right.failures - left.failures || left.kind.localeCompare(right.kind))
}
