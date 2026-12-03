import type {
  CompletedResult, EventNumber, Of, PartResult, Project, TaskKey,
} from '../schema/project.ts'

// The journal owns history: every Done result is resolved by its own event. The map's
// entry names the task that completed; the immutable result does not repeat its own key.
export type Completed = Readonly<{ task: Of<typeof TaskKey>; result: CompletedResult }>
export type History = ReadonlyMap<Of<typeof EventNumber>, Completed>

export const noHistory: History = new Map()

// A current result is the task's own Done. A past result is the journal entry for the
// exact Done event the reference names; the journal keeps it after the task moved on.
export const resolveResult = (
  project: Project, history: History, reference: Of<typeof PartResult>,
): CompletedResult | undefined => {
  if (reference.doneIn > project.read) return undefined
  const current = project.tasks.get(reference.task)
  if (current?.phase._tag === 'Done' && current.changedIn === reference.doneIn)
    return {
      doneIn: current.changedIn, result: current.phase.result,
      outcomes: current.phase.outcomes, accepted: current.phase.accepted,
    }
  const past = history.get(reference.doneIn)
  return past && past.task === reference.task && past.result.result.reportedIn < reference.doneIn
    ? past.result : undefined
}

// The latest Done a task reported before a position. A recheck compares the artifact it
// collects again with the task's own previous completion.
export const completionBefore = (
  history: History, task: Of<typeof PartResult>['task'], before: Of<typeof EventNumber>,
): CompletedResult | undefined => {
  let found: Completed | undefined
  for (const completion of history.values())
    if (completion.task === task && completion.result.doneIn < before &&
        (!found || completion.result.doneIn > found.result.doneIn)) found = completion
  return found?.result
}
