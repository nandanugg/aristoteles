import { describe, expect, test } from 'bun:test'
import { Schema } from 'effect'
import { Subscription } from '../../../src/domain/project/staff.ts'
import { usageEstimate, usageEstimateWords } from './usage-estimate.ts'

const subscription = (estimate: unknown) => Schema.decodeUnknownSync(Subscription)({
  key: 'subscription:measured', provider: 'provider', account: 'account', plan: 'plan',
  usageWindow: 300, sessions: { _tag: 'Unlimited' }, estimate,
})

describe('usage estimate', () => {
  test('uses the subscription estimate and its recorded rationale', () => {
    const sub = subscription({ _tag: 'Estimated', share: 0.375, why: 'Observed against the named workload.' })
    expect(usageEstimate(sub)).toEqual(sub.estimate)
    expect(usageEstimateWords(sub)).toBe('37.5% of the usage window · Observed against the named workload.')
  })

  test('reports No estimate when the subscription has none', () => {
    const sub = subscription({ _tag: 'NoEstimate' })
    expect(usageEstimate(sub)).toEqual({ _tag: 'NoEstimate' })
    expect(usageEstimateWords(sub)).toBe('No estimate')
  })
})
