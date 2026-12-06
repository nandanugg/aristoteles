import { Schema } from 'effect'
import { Budget, type Fact } from './direction.ts'
import { parentOf, TASK_DEPTH_CAP, taskMembership } from './task-tree.ts'
import type { Project } from './records.ts'
import type { Task } from './task.ts'
import { BudgetMinutes, ConcurrencyLimit, Rationale, StaffSessionKey, TokenCount, type Of } from './values.ts'

// A run's budget is one fact on its root task: tokens and wall minutes. The same number
// schemas meter it everywhere: the fold, the page, and the wait all read these words.
export const noBudget: Budget = { tokens: TokenCount.make(0), minutes: BudgetMinutes.make(0) }
export const addBudgets = (left: Budget, right: Budget): Budget => ({
  tokens: TokenCount.make(left.tokens + right.tokens),
  minutes: BudgetMinutes.make(left.minutes + right.minutes),
})
export const initialBudget = (root: Task): Budget => runBudgetFact(root) ?? noBudget
// A run is limited only when it declared a budget or an owner added to it. An absent
// budget fact is no limit, never a zero limit that would refuse the first start.
export const runLimit = (root: Task, added: Budget): Budget | undefined => {
  const initial = runBudgetFact(root)
  if (initial === undefined && added.tokens === 0 && added.minutes === 0) return undefined
  return addBudgets(initial ?? noBudget, added)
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
      if (!budget) return Rationale.make('The budget fact carries a Budget value: tokens and minutes.')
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

// A run's spend is the growth of each session's reported total since the run opened: one
// report is a total, never an increment, so only the part after the baseline counts.
export const spentFrom = (
  reported: ReadonlyMap<Of<typeof StaffSessionKey>, Of<typeof TokenCount>>,
  baseline: ReadonlyMap<Of<typeof StaffSessionKey>, Of<typeof TokenCount>> | undefined,
): Of<typeof TokenCount> => {
  let total = 0
  for (const [session, tokens] of reported)
    total += Math.max(0, Number(tokens) - Number(baseline?.get(session) ?? 0))
  return TokenCount.make(total)
}

// The run is spent when its tokens reach the limit or its wall time does. The answer uses
// the ruled Available/Used words: the domain gate refuses a bare boolean on an exported
// contract, and these are the everyday words the automatic retry already uses.
export const BudgetState = Schema.Literals(['Available', 'Used'])
export type BudgetState = Of<typeof BudgetState>

export const budgetSpent = (
  limit: Budget, spentTokens: Of<typeof TokenCount>, elapsedMs: number,
): BudgetState =>
  spentTokens >= limit.tokens || elapsedMs >= Number(limit.minutes) * 60_000 ? 'Used' : 'Available'
