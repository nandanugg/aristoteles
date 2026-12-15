import {
  capacity, latestSession, projectStaff, projectStaffing, rolesOf, staffByKey, staffCheckOrder, staffOf, subscriptionOf,
  type Of, type Project, type Role, type Staff, type StaffCheck, type StaffKey, type StaffSession,
  type StoredEvent, type Subscription,
} from '../../schema/project.ts'
import { usageOf } from './usage.ts'

// The staff sidebar's liveness answer is the same ruled type derived in liveness.ts; the
// type-only re-export keeps the browser graph's vocabulary in step before page wiring lands.
export type { StaffLiveness } from './liveness.ts'

// Every role the project has, once, with the staff that serves it, its current session, its
// capacity and its subscription's estimate. A role no staff serves stays in the list. The row is
// a tagged sum, so a staffed row cannot carry a missing staff or estimate: the presence of a
// session is its own tagged state, not an optional field that can disagree.
export type StaffSessionRow =
  | { readonly _tag: 'NoSession' }
  | { readonly _tag: 'Session'; readonly session: StaffSession }

export type StaffingRow =
  | { readonly _tag: 'Unstaffed'; readonly role: Role }
  | {
    readonly _tag: 'Staffed'
    readonly role: Role
    readonly staff: Staff
    readonly session: StaffSessionRow
    readonly capacity: NonNullable<ReturnType<typeof capacity>>
    readonly estimate: Subscription['estimate']
  }

export const staffingRows = (project: Project, events: readonly StoredEvent[] = []): readonly StaffingRow[] => {
  // The page and the CLI read the same usage derivation: one pass over the journal's
  // observations, then each staffed row takes its subscription's estimate.
  const estimates = new Map(usageOf(project, events).map((row) => [row.subscription.key, row.estimate]))
  return rolesOf(project).map((role): StaffingRow => {
    const staff = staffOf(project, role.key)
    if (!staff) return { _tag: 'Unstaffed', role }
    const subscription = subscriptionOf(project, staff)
    const available = capacity(project, staff)
    // The domain's staffing plan guarantees a subscription for every staff; a broken plan is
    // shown as an unstaffed role rather than an impossible capacity/estimate.
    if (!subscription || !available) return { _tag: 'Unstaffed', role }
    const latest = latestSession(project, staff)
    return {
      _tag: 'Staffed', role, staff, capacity: available,
      estimate: estimates.get(subscription.key) ?? subscription.estimate,
      session: latest ? { _tag: 'Session', session: latest } : { _tag: 'NoSession' },
    }
  })
}

// The plan's own subscriptions, for a page that shows the arrangement before any role is
// served. A subscription no staff references still appears here.
export const subscriptionsOf = (project: Project): readonly Subscription[] =>
  [...(projectStaffing(project)?.subscriptions.values() ?? [])]

// The subscriptions a staff member actually uses. The gear marks these "In use"; the staffing
// list above stays the plan's whole arrangement.
export const subscriptionsInUse = (project: Project): readonly Subscription[] =>
  [...new Map(projectStaff(project).flatMap((staff) => {
    const subscription = subscriptionOf(project, staff)
    return subscription === undefined ? [] : [[subscription.key, subscription] as const]
  })).values()]

// The staff checks in the domain's derived order. A staff member is ready only when every
// StaffCheck member is recorded; a partial staff shows the recorded count, never a zero
// state. The facts are the staff's stored trial/opening checks unioned with the journal's
// Session check events on that staff's sessions.
const recordedChecks = (
  project: Project, events: readonly StoredEvent[], staff: Of<typeof StaffKey> | Staff,
): ReadonlySet<Of<typeof StaffCheck>['_tag']> => {
  const key = typeof staff === 'string' ? staff : staff.key
  const stored = typeof staff === 'string' ? staffByKey(project, staff)?.checks ?? [] : staff.checks
  const recorded = new Set(stored.map(({ _tag }) => _tag))
  for (const event of events) {
    if (event.line !== 'Session' || event.move !== 'check') continue
    if (project.sessions.get(event.key)?.staff !== key) continue
    recorded.add(event.input.check._tag)
  }
  return recorded
}
export const staffCheckFacts = (
  project: Project, events: readonly StoredEvent[], staff: Of<typeof StaffKey> | Staff,
): readonly Of<typeof StaffCheck>[] => {
  const recorded = recordedChecks(project, events, staff)
  return staffCheckOrder.filter(({ _tag }) => recorded.has(_tag))
}
export const staffCheckOpen = (
  project: Project, events: readonly StoredEvent[], staff: Of<typeof StaffKey> | Staff,
): readonly Of<typeof StaffCheck>[] => {
  const recorded = recordedChecks(project, events, staff)
  return staffCheckOrder.filter(({ _tag }) => !recorded.has(_tag))
}
