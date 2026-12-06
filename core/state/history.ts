import {
  addBudgetLimit, noBudget, runRoot, TokenCount,
  type Budget, type CompletedResult, type EventNumber, type Of, type PartResult, type Project,
  type StaffSessionKey, type StoredEvent, type Task, type TaskKey, type Timestamp,
} from '../schema/project.ts'

// The journal owns history: every Done result is resolved by its own event. The map's
// entry names the task that completed; the immutable result does not repeat its own key.
export type Completed = Readonly<{ task: Of<typeof TaskKey>; result: CompletedResult }>

// The run meter is pure fold state, never stored on the Project: each session's latest
// reported total, the instant each root run opened, the tokens credited to each run, and the
// budget its owner added. A report is a total, so only its growth since the last report is
// credited, and only to the runs holding a task of that session at that instant.
export type RunMeter = Readonly<{
  readonly reported: ReadonlyMap<Of<typeof StaffSessionKey>, Of<typeof TokenCount>>
  readonly openedAt: ReadonlyMap<Of<typeof TaskKey>, Of<typeof Timestamp>>
  readonly spent: ReadonlyMap<Of<typeof TaskKey>, Of<typeof TokenCount>>
  readonly added: ReadonlyMap<Of<typeof TaskKey>, Budget>
}>
export type History = ReadonlyMap<Of<typeof EventNumber>, Completed> & RunMeter

const emptyMeter: RunMeter = { reported: new Map(), openedAt: new Map(), spent: new Map(), added: new Map() }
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

// The tasks a session holds at this instant, before required-following releases or restarts
// them: a working attempt, an assigned review, or a requested stop naming that session.
const heldBy = (task: Task, session: Of<typeof StaffSessionKey>): boolean => {
  const phase = task.phase
  if (phase._tag === 'Working')
    return phase.attempt.actor._tag === 'Session' && phase.attempt.actor.key === session
  if (phase._tag === 'Reviewing')
    return phase.assignment._tag === 'Assigned' && phase.assignment.actor._tag === 'Session' &&
      phase.assignment.actor.key === session
  if (phase._tag === 'Requested')
    return phase.target._tag === 'Work'
      ? phase.target.session === session
      : phase.target.assignment.actor._tag === 'Session' && phase.target.assignment.actor.key === session
  return false
}

// The tasks a session holds at this instant, before required-following releases or restarts
// them: a working attempt, an assigned review, or a requested stop naming that session.
export const heldTasks = (project: Project, session: Of<typeof StaffSessionKey>): readonly Task[] =>
  [...project.tasks.values()].filter((task) => heldBy(task, session))

// The budget added to a run by its owner's addBudget events, on the root or any descendant.
export const addedAfter = (
  events: readonly StoredEvent[], project: Project, root: Of<typeof TaskKey>,
): Budget => {
  let added = noBudget
  for (const event of events) {
    if (event.line !== 'Task' || event.from !== 'Raised' || event.move !== 'addBudget') continue
    const task = project.tasks.get(event.key)
    if (task !== undefined && runRoot(project, task).key === root) added = addBudgetLimit(added, event.input.value)
  }
  return added
}

// The meter a fold event leaves, or undefined when the event does not move it. A root run's
// open records the instant it began; a session's reported total credits its growth to every
// run holding one of that session's tasks; an addBudget extends its root's limit.
export const meterEvent = (project: Project, history: History, event: StoredEvent): RunMeter | undefined => {
  let reported = history.reported
  let openedAt = history.openedAt
  let spent = history.spent
  let added = history.added
  let changed = false
  if (event.line === 'Task' && event.from === null) {
    openedAt = new Map(openedAt).set(event.key, event.at)
    changed = true
  }
  const tokens = reportedIn(event)
  if (tokens !== undefined && event.line === 'Session') {
    const previous = reported.get(event.key) ?? TokenCount.make(0)
    const growth = Math.max(0, Number(tokens) - Number(previous))
    reported = new Map(reported).set(event.key, tokens)
    changed = true
    if (growth > 0) {
      const roots = new Set<Of<typeof TaskKey>>()
      for (const task of project.tasks.values())
        if (heldBy(task, event.key)) roots.add(runRoot(project, task).key)
      if (roots.size > 0) {
        const credited = new Map(spent)
        for (const root of roots)
          credited.set(root, TokenCount.make(Number(credited.get(root) ?? 0) + growth))
        spent = credited
      }
    }
  }
  if (event.line === 'Task' && event.from === 'Raised' && event.move === 'addBudget') {
    const task = project.tasks.get(event.key)
    if (task !== undefined) {
      const root = runRoot(project, task)
      added = new Map(added).set(root.key, addBudgetLimit(added.get(root.key) ?? noBudget, event.input.value))
      changed = true
    }
  }
  return changed ? { reported, openedAt, spent, added } : undefined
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

// The tokens credited to one run by the sessions that held its tasks.
export const runSpentTokens = (history: History, root: Of<typeof TaskKey>): Of<typeof TokenCount> =>
  history.spent.get(root) ?? TokenCount.make(0)

// The instant a run root opened, read from its own open event.
export const runOpenedAt = (history: History, root: Of<typeof TaskKey>): Of<typeof Timestamp> | undefined =>
  history.openedAt.get(root)

export const addedBudget = (history: History, root: Of<typeof TaskKey>): Budget =>
  history.added.get(root) ?? noBudget
