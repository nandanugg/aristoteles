import type {
  Budget, CompletedResult, EventNumber, Of, PartResult, Project, StaffSessionKey, StoredEvent,
  TaskKey, TokenCount,
} from '../schema/project.ts'
import { addBudgets, noBudget, runRoot, spentFrom } from '../../src/domain/project/budget.ts'

// The journal owns history: every Done result is resolved by its own event. The map's
// entry names the task that completed; the immutable result does not repeat its own key.
export type Completed = Readonly<{ task: Of<typeof TaskKey>; result: CompletedResult }>

// The run meter is pure fold state, never stored on the Project: each session's latest
// reported total, each root run's baseline at the instant it opened, and the budget its
// owner added. A report is a total, so a run's spend is only the growth after its baseline.
export type RunMeter = Readonly<{
  readonly reported: ReadonlyMap<Of<typeof StaffSessionKey>, Of<typeof TokenCount>>
  readonly baselines: ReadonlyMap<Of<typeof TaskKey>, ReadonlyMap<Of<typeof StaffSessionKey>, Of<typeof TokenCount>>>
  readonly added: ReadonlyMap<Of<typeof TaskKey>, Budget>
}>
export type History = ReadonlyMap<Of<typeof EventNumber>, Completed> & RunMeter

const emptyMeter: RunMeter = { reported: new Map(), baselines: new Map(), added: new Map() }
export const noHistory: History = Object.assign(new Map<Of<typeof EventNumber>, Completed>(), emptyMeter)

// The one reading of a session event's reported total: a manual report and a Paused/Ended
// observation both state the provider's measured total; a Live observation states none.
const reportedIn = (event: StoredEvent): Of<typeof TokenCount> | undefined => {
  if (event.line !== 'Session') return undefined
  const usage = event.move === 'report' && 'usage' in event.input ? event.input.usage
    : event.move === 'next' && 'observed' in event.input &&
        (event.input.observed._tag === 'Paused' || event.input.observed._tag === 'Ended')
      ? event.input.observed.usage : undefined
  return usage?._tag === 'Reported' ? usage.tokens : undefined
}

// Every session's latest reported total, read from the journal in order. The baseline is the
// same reading taken before a root run opened.
export const reportsAfter = (
  events: readonly StoredEvent[], before?: Of<typeof EventNumber>,
): ReadonlyMap<Of<typeof StaffSessionKey>, Of<typeof TokenCount>> => {
  const reported = new Map<Of<typeof StaffSessionKey>, Of<typeof TokenCount>>()
  for (const event of events) {
    if (before !== undefined && event.number >= before) break
    const tokens = reportedIn(event)
    if (tokens !== undefined && event.line === 'Session') reported.set(event.key, tokens)
  }
  return reported
}

// The budget added to a run by its owner's addBudget events, on the root or any descendant.
export const addedAfter = (
  events: readonly StoredEvent[], project: Project, root: Of<typeof TaskKey>,
): Budget => {
  let added = noBudget
  for (const event of events) {
    if (event.line !== 'Task' || event.from !== 'Raised' || event.move !== 'addBudget') continue
    const task = project.tasks.get(event.key)
    if (task !== undefined && runRoot(project, task).key === root) added = addBudgets(added, event.input.value)
  }
  return added
}

// The meter a fold event leaves, or undefined when the event does not move it. A root run's
// open snapshots the reports it started from; an addBudget extends its root's limit; a
// session observation is the latest total for that session.
export const meterEvent = (history: History, project: Project, event: StoredEvent): RunMeter | undefined => {
  let reported = history.reported
  let baselines = history.baselines
  let added = history.added
  let changed = false
  const tokens = reportedIn(event)
  if (tokens !== undefined && event.line === 'Session') {
    reported = new Map(reported).set(event.key, tokens)
    changed = true
  }
  if (event.line === 'Task' && event.from === null) {
    const task = project.tasks.get(event.key)
    if (task !== undefined && runRoot(project, task).key === task.key) {
      baselines = new Map(baselines).set(task.key, reported)
      changed = true
    }
  }
  if (event.line === 'Task' && event.from === 'Raised' && event.move === 'addBudget') {
    const task = project.tasks.get(event.key)
    if (task !== undefined) {
      const root = runRoot(project, task)
      added = new Map(added).set(root.key, addBudgets(added.get(root.key) ?? noBudget, event.input.value))
      changed = true
    }
  }
  return changed ? { reported, baselines, added } : undefined
}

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

// A run's spent tokens are the reported growth since its baseline, summed by the same formula
// the page's meter reads.
export const spentTokens = (history: History, root: Of<typeof TaskKey>): Of<typeof TokenCount> =>
  spentFrom(history.reported, history.baselines.get(root))
export const addedBudget = (history: History, root: Of<typeof TaskKey>): Budget =>
  history.added.get(root) ?? noBudget
