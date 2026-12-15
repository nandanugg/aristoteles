// A provider's live usage quota for one staff member (X2/X3). The quota is never stored:
// the server reads it from the provider at request time and the page shows the shortest
// window. Unavailable means the provider's usage cannot be read; Reported carries at least
// one window with the share used (0..1) and the instant that window resets.
import { Schema } from 'effect'
import { Timestamp, WindowMinutes, WindowShare, type Of } from '../../schema/project.ts'

// The provider a quota is read from: a Claude or Codex CLI launch, or a T3 Code thread.
export const Provider = Schema.Literals(['Claude', 'Codex', 'T3'])
export type Provider = Of<typeof Provider>

export const QuotaWindow = Schema.Struct({
  usageWindow: WindowMinutes,
  used: WindowShare.check(Schema.isLessThanOrEqualTo(1)),
  resetsAt: Timestamp,
})
export type QuotaWindow = Of<typeof QuotaWindow>

export const Quota = Schema.Union([
  Schema.TaggedStruct('Unavailable', {}),
  Schema.TaggedStruct('Reported', {
    readAt: Timestamp,
    windows: Schema.NonEmptyArray(QuotaWindow),
  }),
])
export type Quota = Of<typeof Quota>

// The window the staff card's bar shows: the shortest usage window a provider reported.
// An Unavailable quota has no window.
export const shortestWindow = (quota: Quota): QuotaWindow | undefined => {
  if (quota._tag === 'Unavailable') return undefined
  let shortest: QuotaWindow | undefined
  for (const window of quota.windows)
    if (shortest === undefined || window.usageWindow < shortest.usageWindow) shortest = window
  return shortest
}
