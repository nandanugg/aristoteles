import { Schema } from 'effect'
import { Budget } from './direction.ts'
import { parentOf, TASK_DEPTH_CAP, taskMembership } from './task-tree.ts'
import type { Project } from './records.ts'
import type { Task } from './task.ts'
import { ActiveRunCount, BudgetMinutes, ConcurrencyLimit, Rationale, TokenCount, type Of } from './values.ts'

// A neutral budget for adding owner changes: both dimensions Unlimited adds nothing. It is
// not a declared run budget, which Budget requires to have at least one Limited dimension.
export const noBudget: Budget = { tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Unlimited' } }

const addTokens = (current: Budget['tokens'], added: Budget['tokens']): Budget['tokens'] => {
  if (current._tag === 'Unlimited' || added._tag === 'Unlimited') return current
  return { _tag: 'Limited', max: TokenCount.make(Number(current.max) + Number(added.max)) }
}
const addMinutes = (current: Budget['minutes'], added: Budget['minutes']): Budget['minutes'] => {
  if (current._tag === 'Unlimited' || added._tag === 'Unlimited') return current
  return { _tag: 'Limited', max: BudgetMinutes.make(Number(current.max) + Number(added.max)) }
}

// Adding is per dimension: an Unlimited addition leaves the current dimension alone, and a
// Limited addition extends a Limited dimension. It never creates a limit where the run has
// none: an Unlimited dimension stays Unlimited.
export const addBudgetLimit = (current: Budget, added: Budget): Budget => ({
  tokens: addTokens(current.tokens, added.tokens),
  minutes: addMinutes(current.minutes, added.minutes),
})

// Why an owner's addition cannot extend this run: there is no limit at all, or the addition
// names a dimension the run leaves Unlimited.
export const budgetAddProblem = (limit: Budget | undefined, added: Budget): Of<typeof Rationale> | undefined => {
  if (limit === undefined) return Rationale.make('The run has no budget to extend.')
  if (added.tokens._tag === 'Limited' && limit.tokens._tag === 'Unlimited')
    return Rationale.make('The run’s tokens are Unlimited; add only to a limited dimension.')
  if (added.minutes._tag === 'Limited' && limit.minutes._tag === 'Unlimited')
    return Rationale.make('The run’s minutes are Unlimited; add only to a limited dimension.')
  return undefined
}

// A run is limited only when it declared a budget or an owner added to it. A task with no run
// is no limit, never a zero limit that would refuse the first start.
export const runLimit = (root: Task, added: Budget): Budget | undefined => {
  const initial = runBudget(root)
  if (initial === undefined && added.tokens._tag === 'Unlimited' && added.minutes._tag === 'Unlimited')
    return undefined
  return addBudgetLimit(initial ?? noBudget, added)
}

// The root run a task belongs to: the outermost task that has no parent.
export const runRoot = (project: Project, task: Task): Task => {
  let node = task
  for (let level = 0; level <= TASK_DEPTH_CAP; level += 1) {
    const parent = parentOf(project, node.key)
    if (!parent) return node
    node = parent
  }
  return node
}

export const runBudget = (task: Task): Budget | undefined =>
  task.run._tag === 'Run' ? task.run.budget : undefined

export const runConcurrency = (task: Task): Of<typeof ConcurrencyLimit> | undefined =>
  task.run._tag === 'Run' ? task.run.concurrency : undefined

// The work items of a run that hold a slot now: current Working tasks at or under its root.
export const activeRunCount = (project: Project, root: Task): Of<typeof ActiveRunCount> => {
  let count = 0
  for (const task of project.tasks.values()) {
    if (task.phase._tag !== 'Working' || taskMembership(project, task) !== 'Current') continue
    let node: Task | undefined = task
    while (node !== undefined) {
      if (node.key === root.key) {
        count += 1
        break
      }
      node = parentOf(project, node.key)
    }
  }
  return ActiveRunCount.make(count)
}

// The run is spent when a Limited dimension is reached: tokens at the limit or wall time at
// the minute limit. An Unlimited dimension is never spent, so a missing dimension never
// crosses. The answer is the ruled Available/Used tag: the domain gate refuses a bare
// boolean on an exported contract, and these are the everyday words the automatic retry uses.
export const Availability = Schema.Union([
  Schema.TaggedStruct('Available', {}),
  Schema.TaggedStruct('Used', {}),
]).pipe(Schema.annotate({ description: 'Whether a run retry budget or dimension is Available or Used.' }))
export type Availability = Of<typeof Availability>

export const budgetSpent = (
  limit: Budget, spentTokens: Of<typeof TokenCount>, elapsedMs: number,
): Availability =>
  (limit.tokens._tag === 'Limited' && spentTokens >= limit.tokens.max) ||
  (limit.minutes._tag === 'Limited' && elapsedMs >= Number(limit.minutes.max) * 60_000)
    ? { _tag: 'Used' } : { _tag: 'Available' }
