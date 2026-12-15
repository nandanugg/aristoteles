// The work page's staff usage bar (P8/W6/X2): the shortest live provider quota window as a
// percent line, reset time and meter, with every reported window in the hover/focus title.
// Unavailable or missing readings show the P8 placeholder. View only; the shell fetches
// `/api/project/usage` and passes each staff member's quota here. Nothing is stored.
import { html } from 'htm/preact'
import { shortestWindow, type Quota, type QuotaWindow } from '../../../core/derived/project/quota.ts'
import {
  staffUsageUnreadableWords, usageLineWords as lineWords, usagePercentWords,
  usageResetWords as resetWords, usageWindowLineWords, usageWindowsWords,
} from '../../words/project.ts'

export type WorkUsageProps = Readonly<{
  readonly quota: Quota | undefined
}>

// The meter turns warning-coloured strictly above 70% used (P8 design threshold).
export const USAGE_HOT_THRESHOLD = 0.7

export const usagePercent = (used: number): number => Math.round(used * 100)

export const usageHot = (used: number): boolean => used > USAGE_HOT_THRESHOLD

export const usageLineWords = (window: QuotaWindow): string =>
  lineWords(usagePercent(window.used), Number(window.usageWindow))

export const usageResetWords = (window: QuotaWindow): string => resetWords(window.resetsAt)

export const usageTitleWords = (windows: readonly QuotaWindow[]): string =>
  usageWindowsWords(windows.map((window) =>
    usageWindowLineWords(usagePercent(window.used), Number(window.usageWindow), window.resetsAt)))

function WorkUsage({ quota }: WorkUsageProps) {
  if (quota === undefined || quota._tag === 'Unavailable') {
    return html`<p class="nm">${staffUsageUnreadableWords}</p>`
  }
  const shortest = shortestWindow(quota)
  if (shortest === undefined) {
    return html`<p class="nm">${staffUsageUnreadableWords}</p>`
  }
  const title = usageTitleWords(quota.windows)
  const hot = usageHot(shortest.used)
  const width = usagePercentWords(usagePercent(shortest.used))
  return html`<div class="usage">
    <div class="um" title=${title} aria-label=${title} tabIndex=${0}>
      <span>${usageLineWords(shortest)}</span>
      <span>${usageResetWords(shortest)}</span>
    </div>
    <div class=${hot ? 'meter hot' : 'meter'} aria-hidden="true">
      <i style=${{ width }}></i>
    </div>
  </div>`
}

export const workUsage = (props: WorkUsageProps, key?: string | number): ReturnType<typeof html> =>
  html`<${WorkUsage} ...${props} key=${key} />`
