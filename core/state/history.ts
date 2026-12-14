import {
  BudgetMinutes, Name, noBudget, runRoot, TokenCount, workSession,
  type Budget, type CompletedResult, type EventNumber, type Of, type PartResult, type Project,
  type ProposalValue, type StaffSessionKey, type StoredEvent, type Task, type TaskKey, type Timestamp,
} from '../schema/project.ts'

// The journal owns history: every Done result is resolved by its own event. The map's
// key is the Done event number; the entry names the task and holds the outcome-bearing
// result without repeating its own key.
export type Completed = Readonly<{
  task: Of<typeof TaskKey>
  result: Omit<CompletedResult, 'doneIn'>
}>

// The run meter is pure fold state, never stored on the Project: each session's latest
// reported total, the instant each root run opened, the tokens credited to each run, the
// budget its owner added, and the tasks each session last held while it reported. A report
// is a total, so only its growth since the last report is credited, split across the runs
// that held a task of that session at that instant.
export type RunMeter = Readonly<{
  readonly reported: ReadonlyMap<Of<typeof StaffSessionKey>, Of<typeof TokenCount>>
  readonly openedAt: ReadonlyMap<Of<typeof TaskKey>, Of<typeof Timestamp>>
  readonly spent: ReadonlyMap<Of<typeof TaskKey>, Of<typeof TokenCount>>
  readonly added: ReadonlyMap<Of<typeof TaskKey>, Budget>
  readonly lastHeld: ReadonlyMap<Of<typeof StaffSessionKey>, readonly Of<typeof TaskKey>[]>
}>
// The guidance snapshot is the fold's read of the shared store: item key -> latest
// ProposalValue. The fold cannot open SQLite, so the caller supplies one snapshot per fold.
export type History = Readonly<{
  completed: ReadonlyMap<Of<typeof EventNumber>, Completed>
  meter: RunMeter
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>
}>

const emptyMeter: RunMeter = {
  reported: new Map(), openedAt: new Map(), spent: new Map(), added: new Map(), lastHeld: new Map(),
}
export const noGuidance: ReadonlyMap<Of<typeof Name>, ProposalValue> = new Map()
export const noHistory: History = {
  completed: new Map<Of<typeof EventNumber>, Completed>(),
  meter: emptyMeter,
  guidance: noGuidance,
}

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
  if (phase._tag === 'Requested') return workSession(phase) === session
  return false
}

// The tasks a session holds at this instant, before required-following releases or restarts
// them: a working attempt, an assigned review, or a requested stop naming that session.
export const heldTasks = (project: Project, session: Of<typeof StaffSessionKey>): readonly Task[] =>
  [...project.tasks.values()].filter((task) => heldBy(task, session))

// Owner additions accumulate per dimension; an Unlimited addition adds nothing.
const sumBudget = (current: Budget, added: Budget): Budget => ({
  tokens: added.tokens._tag === 'Unlimited' ? current.tokens
    : { _tag: 'Limited', max: TokenCount.make(
      Number(current.tokens._tag === 'Limited' ? current.tokens.max : 0) + Number(added.tokens.max)) },
  minutes: added.minutes._tag === 'Unlimited' ? current.minutes
    : { _tag: 'Limited', max: BudgetMinutes.make(
      Number(current.minutes._tag === 'Limited' ? current.minutes.max : 0) + Number(added.minutes.max)) },
})

// The budget added to a run by its owner's addBudget events, on the root or any descendant.
export const addedAfter = (
  events: readonly StoredEvent[], project: Project, root: Of<typeof TaskKey>,
): Budget => {
  let added = noBudget
  for (const event of events) {
    if (event.line !== 'Task' || event.move !== 'addBudget') continue
    const task = project.tasks.get(event.key)
    if (task !== undefined && runRoot(project, task).key === root) added = sumBudget(added, event.input.value)
  }
  return added
}

// The meter a fold event leaves, or undefined when the event does not move it. A root run's
// open records the instant it began; a session's reported total credits its growth to every
// run holding one of that session's tasks; an addBudget extends its root's limit; a start
// records the tasks a session holds so a later report at Paused/Ended still credits them.
export const meterEvent = (project: Project, history: History, event: StoredEvent): RunMeter | undefined => {
  let reported = history.meter.reported
  let openedAt = history.meter.openedAt
  let spent = history.meter.spent
  let added = history.meter.added
  let lastHeld = history.meter.lastHeld
  let changed = false
  if (event.line === 'Task' && event.from === null) {
    openedAt = new Map(openedAt).set(event.key, event.at)
    changed = true
  }
  if (event.line === 'Task' && ((event.from === 'Sent' && event.move === 'next') ||
      (event.from === 'Reviewing' && event.move === 'assign'))) {
    const task = project.tasks.get(event.key)
    const sessionKey = task?.phase._tag === 'Working' ? task.phase.attempt.actor.key
      : task?.phase._tag === 'Reviewing' && task.phase.assignment._tag === 'Assigned'
        ? task.phase.assignment.actor.key : undefined
    if (sessionKey !== undefined) {
      const heldNow = heldTasks(project, sessionKey).map((held) => held.key)
      lastHeld = new Map(lastHeld).set(sessionKey, heldNow.length <= 1
        ? [event.key] : [...new Set([...(lastHeld.get(sessionKey) ?? []), ...heldNow])])
      changed = true
    }
  }
  const tokens = reportedIn(event)
  if (tokens !== undefined && event.line === 'Session') {
    const previous = reported.get(event.key) ?? TokenCount.make(0)
    const growth = Math.max(0, Number(tokens) - Number(previous))
    reported = new Map(reported).set(event.key, tokens)
    changed = true
    const heldNow = heldTasks(project, event.key).map((held) => held.key)
    if (growth > 0) {
      const credited = lastHeld.get(event.key) ?? heldNow
      const roots = [...new Set(credited.flatMap((key) => {
        const task = project.tasks.get(key)
        return task ? [runRoot(project, task).key] : []
      }))].sort()
      if (roots.length > 0) {
        const base = Math.floor(growth / roots.length)
        const remainder = growth % roots.length
        const creditedSpent = new Map(spent)
        roots.forEach((root, index) => creditedSpent.set(root, TokenCount.make(
          Number(creditedSpent.get(root) ?? 0) + base + (index < remainder ? 1 : 0))))
        spent = creditedSpent
      }
    }
    if (heldNow.length > 0) lastHeld = new Map(lastHeld).set(event.key, heldNow)
  }
  if (event.line === 'Task' && event.move === 'addBudget') {
    const task = project.tasks.get(event.key)
    if (task !== undefined) {
      const root = runRoot(project, task)
      added = new Map(added).set(root.key, sumBudget(added.get(root.key) ?? noBudget, event.input.value))
      changed = true
    }
  }
  return changed ? { reported, openedAt, spent, added, lastHeld } : undefined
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
  const past = history.completed.get(reference.doneIn)
  return past && past.task === reference.task && past.result.result.reportedIn < reference.doneIn
    ? { ...past.result, doneIn: reference.doneIn } : undefined
}

// The latest Done a task reported before a position. A recheck compares the completed result it
// collects again with the task's own previous completion.
export const completionBefore = (
  history: History, task: Of<typeof PartResult>['task'], before: Of<typeof EventNumber>,
): CompletedResult | undefined => {
  let found: Readonly<{ doneIn: Of<typeof EventNumber>; completion: Completed }> | undefined
  for (const [doneIn, completion] of history.completed)
    if (completion.task === task && doneIn < before &&
        (!found || doneIn > found.doneIn)) found = { doneIn, completion }
  return found && { ...found.completion.result, doneIn: found.doneIn }
}

// The tokens credited to one run by the sessions that held its tasks.
export const runSpentTokens = (history: History, root: Of<typeof TaskKey>): Of<typeof TokenCount> =>
  history.meter.spent.get(root) ?? TokenCount.make(0)

// The instant a run root opened, read from its own open event.
export const runOpenedAt = (history: History, root: Of<typeof TaskKey>): Of<typeof Timestamp> | undefined =>
  history.meter.openedAt.get(root)

export const addedBudget = (history: History, root: Of<typeof TaskKey>): Budget =>
  history.meter.added.get(root) ?? noBudget
