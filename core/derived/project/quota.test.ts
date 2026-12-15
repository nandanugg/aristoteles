import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { Timestamp, WindowMinutes, WindowShare } from '../../schema/project.ts'
import { Quota, Provider, QuotaWindow, shortestWindow } from './quota.ts'

const atText = '2026-12-16T10:00:00.000Z'
const resetText = '2026-12-16T15:00:00.000Z'
const at = Schema.decodeUnknownSync(Timestamp)(atText)
const reset = Schema.decodeUnknownSync(Timestamp)(resetText)
const rawWindow = (usageWindow = 300, used = 0.25, resetsAt = resetText) =>
  ({ usageWindow, used, resetsAt })
const window = (usageWindow = 300, used = 0.25, resetsAt = reset): QuotaWindow => ({
  usageWindow: WindowMinutes.make(usageWindow),
  used: WindowShare.make(used),
  resetsAt,
})

test('a reported quota decodes with at least one window whose share is within 0..1', () => {
  const decoded = Schema.decodeUnknownSync(Quota)({
    _tag: 'Reported', readAt: atText, windows: [rawWindow()],
  })
  expect(decoded).toEqual({
    _tag: 'Reported', readAt: at, windows: [window()],
  })
})

test('a quota window rejects a used share above 1', () => {
  expect(() => Schema.decodeUnknownSync(QuotaWindow)(rawWindow(300, 1.01))).toThrow()
})

test('a quota window rejects a non-finite used share', () => {
  expect(() => Schema.decodeUnknownSync(QuotaWindow)(rawWindow(300, Number.POSITIVE_INFINITY))).toThrow()
})

test('a quota window rejects a zero-minute usage window', () => {
  expect(() => Schema.decodeUnknownSync(QuotaWindow)(rawWindow(0, 0.5))).toThrow()
})

test('a reported quota requires at least one window', () => {
  expect(() => Schema.decodeUnknownSync(Quota)({ _tag: 'Reported', readAt: atText, windows: [] })).toThrow()
})

test('an unavailable quota decodes without windows', () => {
  expect(Schema.decodeUnknownSync(Quota)({ _tag: 'Unavailable' })).toEqual({ _tag: 'Unavailable' })
})

test('a provider is one of Claude, Codex or T3', () => {
  for (const provider of ['Claude', 'Codex', 'T3'] as const)
    expect(Schema.decodeUnknownSync(Provider)(provider)).toBe(provider)
})

test('a provider rejects an unknown provider name', () => {
  expect(() => Schema.decodeUnknownSync(Provider)('opencode')).toThrow()
})

test('shortestWindow returns undefined for an unavailable quota', () => {
  expect(shortestWindow({ _tag: 'Unavailable' })).toBeUndefined()
})

test('shortestWindow picks the shortest reported usage window', () => {
  const daily = window(1440, 0.2)
  const weekly = window(10080, 0.5)
  expect(shortestWindow({ _tag: 'Reported', readAt: at, windows: [weekly, daily] })).toEqual(daily)
})

test('shortestWindow keeps the first window on a tie', () => {
  const first = window(300, 0.1)
  const second = window(300, 0.9)
  expect(shortestWindow({ _tag: 'Reported', readAt: at, windows: [first, second] })).toEqual(first)
})
