/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test'
import { Schema } from 'effect'
import { toChildArray, type VNode } from 'preact'
import { Quota, QuotaWindow } from '../../../core/derived/project/quota.ts'
import { staffUsageUnreadableWords } from '../../words/project.ts'
import {
  USAGE_HOT_THRESHOLD, usageHot, usageLineWords, usagePercent, usageResetWords, usageTitleWords, workUsage,
} from './work-usage.ts'

const localDate = (hours: number, minutes: number, day = 16): Date =>
  new Date(2026, 11, day, hours, minutes, 0, 0)
const iso = (date: Date): string => date.toISOString()

const windowOf = (usageWindow: number, used: number, resetsAt: Date): QuotaWindow =>
  Schema.decodeUnknownSync(QuotaWindow)({
    usageWindow, used, resetsAt: iso(resetsAt),
  })

const reportedQuota = (
  windows: readonly { readonly usageWindow: number; readonly used: number; readonly resetsAt: Date }[],
): Quota => Schema.decodeUnknownSync(Quota)({
  _tag: 'Reported',
  readAt: iso(localDate(10, 0)),
  windows: windows.map(({ usageWindow, used, resetsAt }) => ({
    usageWindow, used, resetsAt: iso(resetsAt),
  })),
})

const unavailableQuota = (): Quota =>
  Schema.decodeUnknownSync(Quota)({ _tag: 'Unavailable' })

const shortestReset = localDate(13, 5)
const longerReset = localDate(10, 30, 20)
const reported = reportedQuota([
  { usageWindow: 10080, used: 0.52, resetsAt: longerReset },
  { usageWindow: 300, used: 0.41, resetsAt: shortestReset },
])

const renderedText = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(renderedText).join('')
  if (node !== null && typeof node === 'object') {
    const vnode = node as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function')
      return renderedText((vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props))
    return renderedText(vnode.props?.children ?? '')
  }
  return ''
}

const find = (node: unknown, match: (props: Record<string, unknown>) => boolean): Record<string, unknown>[] => {
  const found: Record<string, unknown>[] = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) walk(item); return }
    if (value === null || typeof value !== 'object') return
    const vnode = value as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function') {
      walk((vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props))
      return
    }
    if (match(vnode.props ?? {})) found.push(vnode.props ?? {})
    walk(toChildArray(vnode.props?.children ?? []))
  }
  walk(node)
  return found
}

const widthOf = (props: Record<string, unknown>): unknown => {
  const style = props.style
  return typeof style === 'object' && style !== null && 'width' in style ? style.width : undefined
}

describe('usage helpers', () => {
  test('usagePercent rounds the used share to a whole percent', () => {
    expect(usagePercent(0.41)).toBe(41)
    expect(usagePercent(0.415)).toBe(42)
    expect(usagePercent(1)).toBe(100)
  })

  test('usageHot is false at the hot threshold', () => {
    expect(USAGE_HOT_THRESHOLD).toBe(0.7)
    expect(usageHot(0.7)).toBe(false)
  })

  test('usageHot is true above the hot threshold', () => {
    expect(usageHot(0.71)).toBe(true)
  })

  test('usageLineWords names the percent of a five-hour window limit', () => {
    expect(usageLineWords(windowOf(300, 0.41, shortestReset))).toBe('41% of 5-hour limit')
  })

  test('usageLineWords names a seven-day window limit in days', () => {
    expect(usageLineWords(windowOf(10080, 0.52, longerReset))).toBe('52% of 7-day limit')
  })

  test('usageLineWords names a short window limit in minutes', () => {
    expect(usageLineWords(windowOf(45, 0.25, shortestReset))).toBe('25% of 45-minute limit')
  })

  test('usageLineWords names an otherwise unmeasured window limit in hours', () => {
    expect(usageLineWords(windowOf(120, 0.5, shortestReset))).toBe('50% of 2-hour limit')
  })

  test('usageResetWords prints the local clock time with a resets prefix', () => {
    expect(usageResetWords(windowOf(300, 0.41, localDate(13, 5)))).toBe('resets 13:05')
  })

  test('usageTitleWords lists every window in order with its percent and reset', () => {
    expect(usageTitleWords([
      windowOf(300, 0.41, shortestReset),
      windowOf(10080, 0.52, longerReset),
    ])).toBe('41% of 5-hour limit · resets 13:05\n52% of 7-day limit · resets 10:30')
  })
})

describe('workUsage rendering', () => {
  test('workUsage renders the unreadable placeholder for an undefined quota', () => {
    const view = workUsage({ quota: undefined })
    expect(renderedText(view)).toBe(staffUsageUnreadableWords)
    expect(find(view, (props) => props.class === 'nm')).toHaveLength(1)
  })

  test('workUsage renders the unreadable placeholder for an unavailable quota', () => {
    const view = workUsage({ quota: unavailableQuota() })
    expect(renderedText(view)).toBe(staffUsageUnreadableWords)
    expect(renderedText(view)).toContain("Usage can't be read")
  })

  test('workUsage renders the unreadable placeholder when a reported quota has no windows', () => {
    if (reported._tag !== 'Reported') throw new Error('Expected a reported quota')
    const empty = { _tag: 'Reported', readAt: reported.readAt, windows: [] } as unknown as Quota
    const view = workUsage({ quota: empty })
    expect(renderedText(view)).toBe(staffUsageUnreadableWords)
    expect(find(view, (props) => props.class === 'nm')).toHaveLength(1)
  })

  test('workUsage shows the shortest window percent in the usage line', () => {
    const view = workUsage({ quota: reported })
    const line = find(view, (props) => props.class === 'um')[0]
    expect(renderedText(line?.children)).toContain('41% of 5-hour limit')
    expect(renderedText(line?.children)).not.toContain('52% of 7-day limit')
  })

  test('workUsage shows the shortest window reset in the usage line', () => {
    const view = workUsage({ quota: reported })
    const line = find(view, (props) => props.class === 'um')[0]
    expect(renderedText(line?.children)).toContain('resets 13:05')
    expect(renderedText(line?.children)).not.toContain('resets 10:30')
  })

  test('workUsage sizes the meter from the shortest window share', () => {
    const view = workUsage({ quota: reported })
    expect(find(view, (props) => widthOf(props) !== undefined).map(widthOf)).toEqual(['41%'])
    expect(find(view, (props) => props.class === 'meter')).toHaveLength(1)
  })

  test('workUsage marks the meter hot above seventy percent used', () => {
    const view = workUsage({
      quota: reportedQuota([{ usageWindow: 300, used: 0.78, resetsAt: shortestReset }]),
    })
    expect(find(view, (props) => props.class === 'meter hot')).toHaveLength(1)
  })

  test('workUsage leaves the meter normal at seventy percent used', () => {
    const view = workUsage({
      quota: reportedQuota([{ usageWindow: 300, used: 0.7, resetsAt: shortestReset }]),
    })
    expect(find(view, (props) => props.class === 'meter')).toHaveLength(1)
  })

  test('workUsage lists every window in the hover title', () => {
    const view = workUsage({ quota: reported })
    const title = String(find(view, (props) => typeof props.title === 'string')[0]?.title ?? '')
    expect(title).toContain('41% of 5-hour limit')
    expect(title).toContain('resets 13:05')
    expect(title).toContain('52% of 7-day limit')
    expect(title).toContain('resets 10:30')
  })

  test('workUsage lists every window in the usage line aria label', () => {
    const view = workUsage({ quota: reported })
    const label = String(find(view, (props) => typeof props['aria-label'] === 'string')[0]?.['aria-label'] ?? '')
    expect(label).toContain('41% of 5-hour limit')
    expect(label).toContain('52% of 7-day limit')
  })

  test('workUsage makes the usage line focusable for the window list', () => {
    const view = workUsage({ quota: reported })
    expect(find(view, (props) => props.class === 'um' && props.tabIndex === 0)).toHaveLength(1)
  })
})
