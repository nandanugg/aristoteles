import { Schema } from 'effect'
import { Budget, type Fact } from './direction.ts'
import { parentOf, TASK_DEPTH_CAP, taskMembership } from './task-tree.ts'
import type { Project } from './records.ts'
import type { Task } from './task.ts'
import { BudgetMinutes, ConcurrencyLimit, PositiveTokens, Rationale, TokenCount, type Of } from './values.ts'

// A run's budget is one fact on its root task: tokens and wall minutes, each either Unlimited
// (the dimension is absent) or a positive Limited limit. The same schemas meter it everywhere:
// the fold, the page, and the wait all read these words.
export const noBudget: Budget = { tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Unlimited' } }

const addTokens = (current: Budget['tokens'], added: Budget['tokens']): Budget['tokens'] => {
  if (added._tag === 'Unlimited') return current
  const total = (current._tag === 'Limited' ? Number(current.max) : 0) + Number(added.max)
  return { _tag: 'Limited', max: PositiveTokens.make(total) }
}
const addMinutes = (current: Budget['minutes'], added: Budget['minutes']): Budget['minutes'] => {
  if (added._tag === 'Unlimited') return current
  const total = (current._tag === 'Limited' ? Number(current.max) : 0) + Number(added.max)
  return { _tag: 'Limited', max: BudgetMinutes.make(total) }
}

// Adding is per dimension: an Unlimited addition leaves the current dimension alone, and a
// Limited addition extends a Limited dimension or becomes the first limit. It never creates 0.
export const addBudgetLimit = (current: Budget, added: Budget): Budget => ({
  tokens: addTokens(current.tokens, added.tokens),
  minutes: addMinutes(current.minutes, added.minutes),
})

// A run is limited only when it declared a budget or an owner added to it. An absent budget
// fact is no limit, never a zero limit that would refuse the first start.
export const runLimit = (root: Task, added: Budget): Budget | undefined => {
  const initial = runBudgetFact(root)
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

export const runBudgetFact = (task: Task): Budget | undefined => {
  const value = task.facts.find(({ name }) => name === 'budget')?.value
  return value !== undefined && typeof value !== 'string' ? value : undefined
}

const concurrencyWords = /^[1-9]\d*$/u

export const runConcurrency = (task: Task): Of<typeof ConcurrencyLimit> | undefined => {
  const value = task.facts.find(({ name }) => name === 'concurrency')?.value
  if (typeof value !== 'string' || !concurrencyWords.test(value)) return undefined
  const limit = Number(value)
  return Number.isSafeInteger(limit) ? ConcurrencyLimit.make(limit) : undefined
}

// A run fact is a ContextValue except `budget`, which is the one Budget. `concurrency` is a
// positive whole number written as a word; `mode` stays a declared ContextValue.
export const validateRunFacts = (facts: readonly Of<typeof Fact>[]): Of<typeof Rationale> | undefined => {
  for (const { name, value } of facts) {
    const budget = typeof value !== 'string'
    if (name === 'budget') {
      if (!budget || !Schema.is(Budget)(value))
        return Rationale.make('The budget fact is a limit of at least 1 token or minute; a missing dimension is unlimited.')
      continue
    }
    if (budget) return Rationale.make('Only the budget fact carries a Budget value; ' + name + ' is one ContextValue.')
    if (name === 'concurrency') {
      if (!concurrencyWords.test(value) || !Number.isSafeInteger(Number(value)))
        return Rationale.make('The concurrency fact is a positive whole number, such as 2.')
    }
  }
  return undefined
}

// The work items of a run that hold a slot now: current Working tasks at or under its root.
export const activeRunCount = (project: Project, root: Task): 0 | Of<typeof ConcurrencyLimit> => {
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
  return count === 0 ? 0 : ConcurrencyLimit.make(count)
}

// The run is spent when a Limited dimension is reached: tokens at the limit or wall time at
// the minute limit. An Unlimited dimension is never spent, so a missing dimension never
// crosses. The answer uses the ruled Available/Used words: the domain gate refuses a bare
// boolean on an exported contract, and these are the everyday words the automatic retry uses.
export const BudgetState = Schema.Literals(['Available', 'Used'])
export type BudgetState = Of<typeof BudgetState>

export const budgetSpent = (
  limit: Budget, spentTokens: Of<typeof TokenCount>, elapsedMs: number,
): BudgetState =>
  (limit.tokens._tag === 'Limited' && spentTokens >= limit.tokens.max) ||
  (limit.minutes._tag === 'Limited' && elapsedMs >= Number(limit.minutes.max) * 60_000)
    ? 'Used' : 'Available'
