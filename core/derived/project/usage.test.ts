import { describe, expect, test } from 'bun:test'
import { Schema } from 'effect'
import { Subscription } from '../../../src/domain/project/staff.ts'
import { usageEstimate } from './usage.ts'

const subscription = (estimate: unknown) => Schema.decodeUnknownSync(Subscription)({
  key: 'subscription:measured', provider: 'provider', account: 'account', plan: 'plan',
  usageWindow: 300, sessions: { _tag: 'Unlimited' }, estimate,
} as never)

describe('usage estimate', () => {
  test('returns the recorded estimate and rationale without changing its fields', () => {
    const sub = subscription({ _tag: 'Estimated', share: 0.375, why: 'Observed against the named workload.' })
    expect(usageEstimate(sub)).toEqual(sub.estimate)
  })

  test('returns NoEstimate instead of deriving usage from session allowance', () => {
    const sub = subscription({ _tag: 'NoEstimate' })
    expect(usageEstimate(sub)._tag).toBe('NoEstimate')
  })
})
