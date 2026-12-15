import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { Availability, addBudgetLimit, budgetSpent } from './budget.ts'
import { Budget } from './direction.ts'
import { BudgetMinutes, TokenCount } from './values.ts'

test('Budget requires at least one limited dimension', () => {
  const limited = Schema.decodeUnknownSync(Budget)({
    tokens: { _tag: 'Limited', max: 5 }, minutes: { _tag: 'Unlimited' },
  })
  expect(limited).toEqual({
    tokens: { _tag: 'Limited', max: TokenCount.make(5) }, minutes: { _tag: 'Unlimited' },
  })
  expect(Schema.decodeUnknownResult(Budget)({
    tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Unlimited' },
  })._tag).toBe('Failure')
})

test('Budget refuses a limited dimension below 1', () => {
  expect(Schema.decodeUnknownResult(Budget)({
    tokens: { _tag: 'Limited', max: 0 }, minutes: { _tag: 'Unlimited' },
  })._tag).toBe('Failure')
  expect(Schema.decodeUnknownResult(Budget)({
    tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Limited', max: 0 },
  })._tag).toBe('Failure')
})

test('addBudgetLimit keeps an unlimited dimension unlimited', () => {
  const limited: Budget = {
    tokens: { _tag: 'Limited', max: TokenCount.make(5) }, minutes: { _tag: 'Unlimited' },
  }
  const added = addBudgetLimit(limited, {
    tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Limited', max: BudgetMinutes.make(5) },
  })
  expect(added).toEqual({
    tokens: { _tag: 'Limited', max: TokenCount.make(5) }, minutes: { _tag: 'Unlimited' },
  })
})

test('addBudgetLimit adds to a limited dimension', () => {
  const tokensOnly: Budget = {
    tokens: { _tag: 'Limited', max: TokenCount.make(5) }, minutes: { _tag: 'Unlimited' },
  }
  expect(addBudgetLimit(tokensOnly, {
    tokens: { _tag: 'Limited', max: TokenCount.make(5) }, minutes: { _tag: 'Unlimited' },
  })).toEqual({
    tokens: { _tag: 'Limited', max: TokenCount.make(10) }, minutes: { _tag: 'Unlimited' },
  })
  const minutesOnly: Budget = {
    tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Limited', max: BudgetMinutes.make(5) },
  }
  expect(addBudgetLimit(minutesOnly, {
    tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Limited', max: BudgetMinutes.make(5) },
  })).toEqual({
    tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Limited', max: BudgetMinutes.make(10) },
  })
})

test('budgetSpent ignores an unlimited dimension', () => {
  const minutesOnly: Budget = {
    tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Limited', max: BudgetMinutes.make(5) },
  }
  expect(budgetSpent(minutesOnly, TokenCount.make(999), 0)).toEqual({ _tag: 'Available' })
})

test('budgetSpent reports Used once a limited dimension is reached', () => {
  const minutesOnly: Budget = {
    tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Limited', max: BudgetMinutes.make(5) },
  }
  expect(budgetSpent(minutesOnly, TokenCount.make(0), 300_000)).toEqual({ _tag: 'Used' })
})

test('Availability requires a tagged struct instead of a bare string', () => {
  expect(Schema.decodeUnknownResult(Availability)({ _tag: 'Available' })._tag).toBe('Success')
  expect(Schema.decodeUnknownResult(Availability)('Available')._tag).toBe('Failure')
})
