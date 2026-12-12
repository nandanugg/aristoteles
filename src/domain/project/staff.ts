import { Result, Schema } from 'effect'
import { admittedRoles, roleOf, type AdmittedRole } from './roles.ts'
import { versionKey, versionOf } from './version.ts'
import type { Proposal, ProposalValue } from './proposal.ts'
import { projectGuidance, projectPicks } from './project-maps.ts'
import type { Project } from './records.ts'
import {
  AccountName, Address, DutyText, Human, Introduction, Summary, EventNumber, LaunchText, ModelName, Name, PlanName, ProviderName, Rationale, VersionNumber,
  SessionCount, StaffSessionKey, StaffKey, SubagentCount, SubscriptionKey, TokenCount, WindowMinutes, WindowShare,
  limitOf, recordsByKey, refuse, type Of, type Refusal, RoleKey,
} from './values.ts'

// The project's owner: the one Human. The journal records no name for the owner; the
// name-less Human is the same shape every event's actor uses.
export const Owner = Human
export const Responsibility = Schema.Struct({
  summary: Summary, introduction: Introduction, duties: Schema.NonEmptyArray(DutyText),
})
export type Responsibility = Of<typeof Responsibility>
export const Role = Schema.Struct({
  key: RoleKey, _tag: Schema.Literals(['Host', 'Pipeline', 'Work']), name: Name, responsibility: versionOf(Responsibility),
})
export type Role = Of<typeof Role>
export const Roles = recordsByKey(Role, RoleKey).check(Schema.makeFilter((roles) => {
  const all = [...roles.values()]
  return all.filter((role) => role._tag === 'Host').length === 1 &&
    all.filter((role) => role._tag === 'Pipeline').length === 1
}))
export const Subscription = Schema.Struct({
  key: SubscriptionKey,
  provider: ProviderName,
  account: AccountName,
  plan: PlanName,
  usageWindow: WindowMinutes,
  sessions: limitOf(SessionCount),
  estimate: Schema.Union([
    Schema.TaggedStruct('NoEstimate', {}),
    Schema.TaggedStruct('Estimated', { share: WindowShare, why: Rationale }),
  ]),
})
// An AI staff record: the only kind of staffing member. `AiStaff` stays as an alias for the
// callers that read the agent-specific fields.
export const Staff = Schema.TaggedStruct('Staff', {
  key: StaffKey, name: Name, model: ModelName, launch: LaunchText, subagents: SubagentCount,
  roles: Schema.NonEmptyArray(RoleKey), subscription: Schema.Struct({ key: SubscriptionKey }), why: Rationale,
})
export type Staff = Of<typeof Staff>
export const AiStaff = Staff
export type Subscription = Of<typeof Subscription>
// One runner variant: a tagged schema plus the resolver that turns its own fields into the
// checked Address.Runner. The resolver is code beside the journal data, never serialized.
const runner = <const Tag extends string, Fields extends Schema.Struct.Fields>(
  tag: Tag,
  fields: Schema.Struct<Fields>,
  resolve: (fields: Schema.Struct<Fields>['Type']) => Of<typeof Address.Runner>,
) => Object.assign(Schema.TaggedStruct(tag, fields.fields), { resolve })

export const Pane = runner('Pane', Schema.Struct({ id: Address.Pane }), ({ id }) => Address.Runner.make(id))
export const Thread = runner(
  'Thread',
  Schema.Struct({ thread: Address.Thread, environment: Address.Environment }),
  ({ environment, thread }) => Address.Runner.make(`${environment}/${thread}`),
)
export const Runner = Schema.Union([Pane, Thread])
export type Runner = Of<typeof Runner>

// Keyed by the union, so a missing runner tag fails this satisfies check.
const runners = { Pane, Thread } as const satisfies {
  readonly [K in Runner['_tag']]: {
    readonly resolve: (fields: Extract<Runner, { _tag: K }>) => Of<typeof Address.Runner>
  }
}

export const runnerId = (runner: Runner): Of<typeof Address.Runner> =>
  runners[runner._tag].resolve(runner as never)
// The usage an observation reports for its session: the provider's measured total, or
// NotReported when the observation carries no report. The model is the session's staff and
// the instant is the observation event, so neither is copied here.
export const Usage = Schema.Union([
  Schema.TaggedStruct('NotReported', {}),
  Schema.TaggedStruct('Reported', { tokens: TokenCount }),
])
export type Usage = Of<typeof Usage>
// A session names the staff key and the staffing version it was launched under. The staff
// record itself is resolved from that immutable plan, never copied onto the session.
const sessionFields = { key: StaffSessionKey, staff: StaffKey, staffedIn: EventNumber, startedIn: EventNumber, changedIn: EventNumber }
const Paused = Schema.TaggedStruct('Paused', { ...sessionFields, address: Runner, usage: Usage })
export const Starting = Schema.TaggedStruct('Starting', sessionFields)
export const LiveSession = Schema.TaggedStruct('Live', { ...sessionFields, address: Runner })
export type LiveSession = Of<typeof LiveSession>
export const StaffSession = Schema.Union([
  Starting, LiveSession,
  Paused,
  Schema.TaggedStruct('Ended', { ...sessionFields, usage: Usage }),
])
export type StaffSession = Of<typeof StaffSession>
export const StaffingPlan = Schema.Struct({
  staff: recordsByKey(Staff, StaffKey).check(Schema.makeFilter((staff) => staff.size > 0)),
  subscriptions: recordsByKey(Subscription, SubscriptionKey).check(Schema.makeFilter((subscriptions) => subscriptions.size > 0)),
})
export type StaffingPlan = Of<typeof StaffingPlan>


// The accepted number and instant live on the phase; the accepted value lives once on the
// subject. This module reads them directly so it does not import the proposal module at
// runtime, which would close the proposal/staffing cycle.
const acceptedVersion = (proposal: Proposal): Readonly<{
  number: Of<typeof VersionNumber>; acceptedIn: Of<typeof EventNumber>; value: ProposalValue
}> | undefined =>
  proposal.phase._tag === 'Accepted'
    ? { number: proposal.phase.number, acceptedIn: proposal.phase.acceptedIn, value: proposal.subject.value }
    : undefined

// The accepted staffing versions stay in the proposal journal; the current plan is the latest
// accepted one or the shared version this project picked, or the plan it opened with.
export const staffingVersion = (project: Project): Readonly<{
  number: Of<typeof VersionNumber>; acceptedIn: Of<typeof EventNumber>; value: ProposalValue
}> | undefined => {
  let latest: ReturnType<typeof staffingVersion>
  for (const proposal of project.proposals.values()) {
    const version = acceptedVersion(proposal)
    if (version?.value._tag !== 'Staffing') continue
    if (!latest || version.acceptedIn > latest.acceptedIn) latest = version
  }
  const item = { kind: 'Staffing' as const, name: Name.make('staffing') }
  const pick = projectPicks(project).get(versionKey(item))
  const shared = pick && projectGuidance(project).get(versionKey(pick))
  if (pick && shared?._tag === 'Staffing' && (!latest || pick.number > latest.number))
    return { number: pick.number, acceptedIn: project.changedIn, value: shared }
  return latest
}

// The plan a session was launched under: the opening plan at `openedIn`, otherwise the
// accepted staffing version whose acceptance number is the session's own basis.
const staffingAt = (project: Project, basis: Of<typeof EventNumber>): StaffingPlan | undefined => {
  if (basis === project.openedIn) return project.staffing
  for (const proposal of project.proposals.values()) {
    const version = acceptedVersion(proposal)
    if (version?.value._tag === 'Staffing' && version.acceptedIn === basis) return version.value
  }
  return undefined
}

export const staffingPlanOf = (project: Project): StaffingPlan => {
  const version = staffingVersion(project)
  return version?.value._tag === 'Staffing' ? version.value : project.staffing
}

export const staffedIn = (project: Project): Of<typeof EventNumber> =>
  staffingVersion(project)?.acceptedIn ?? project.openedIn

// The AI staff the staffing rows, capacity, launch and usage read.
export const projectStaff = (project: Project): readonly Staff[] =>
  [...staffingPlanOf(project).staff.values()]

export const staffByKey = (project: Project, key: Of<typeof StaffKey>): Staff | undefined =>
  staffingPlanOf(project).staff.get(key)

export const aiStaffByKey = staffByKey

export const subscriptionOf = (project: Project, staff: Staff): Subscription | undefined =>
  staffingPlanOf(project).subscriptions.get(staff.subscription.key)

export const staffOf = (project: Project, role: Of<typeof RoleKey>): Staff | undefined =>
  projectStaff(project).find((staff) => staff.roles.includes(role))

export const aiStaffOf = staffOf

// The staff record and subscription a session ran under, resolved from its own staffing
// version so a later staffing change cannot rewrite what an old session was.
export const staffOfSession = (project: Project, session: StaffSession): Staff | undefined =>
  staffingAt(project, session.staffedIn)?.staff.get(session.staff)

export const subscriptionOfSession = (project: Project, session: StaffSession): Subscription | undefined => {
  const plan = staffingAt(project, session.staffedIn)
  const staff = plan?.staff.get(session.staff)
  return staff && plan?.subscriptions.get(staff.subscription.key)
}

// The responsibility a role currently carries: its latest accepted responsibility edit, or
// the version the role was created with. The role record keeps only that creation version.
export const responsibilityOf = (project: Project, key: Of<typeof RoleKey>): Readonly<{
  number: Of<typeof VersionNumber>; acceptedIn: Of<typeof EventNumber>; value: Responsibility
}> | undefined => {
  const role = roleOf(project, key)
  if (!role) return undefined
  let latest: ReturnType<typeof responsibilityOf>
  for (const proposal of project.proposals.values()) {
    const version = acceptedVersion(proposal)
    if (version?.value._tag !== 'Responsibility' || version.value.role !== key) continue
    if (!latest || version.acceptedIn > latest.acceptedIn) latest = {
      number: version.number, acceptedIn: version.acceptedIn,
      value: { summary: version.value.summary, introduction: version.value.introduction, duties: version.value.duties },
    }
  }
  const item = { kind: 'Responsibility' as const, name: Name.make(String(key)) }
  const pick = projectPicks(project).get(versionKey(item))
  const shared = pick && projectGuidance(project).get(versionKey(pick))
  if (pick && shared?._tag === 'Responsibility' && (!latest || pick.number > latest.number))
    latest = { number: pick.number, acceptedIn: project.changedIn,
      value: { summary: shared.summary, introduction: shared.introduction, duties: shared.duties } }
  if (!latest) return role.responsibility
  return latest
}

export const liveSession = (project: Project, key: Of<typeof StaffSessionKey>): LiveSession | undefined => {
  const session = project.sessions.get(key)
  return session?._tag === 'Live' ? session : undefined
}

export const latestSessionOf = (project: Project, staff: Of<typeof StaffKey>): StaffSession | undefined => {
  let latest: StaffSession | undefined
  for (const session of project.sessions.values()) {
    if (session.staff === staff && (!latest || session.startedIn > latest.startedIn)) latest = session
  }
  return latest
}

export const latestSession = (project: Project, staff: Staff): StaffSession | undefined =>
  latestSessionOf(project, staff.key)

export const providerCapacity = (project: Project, subscription: Subscription) => ({
  liveSessions: SubagentCount.make([...project.sessions.values()].filter((session) =>
    session._tag === 'Live' && subscriptionOfSession(project, session)?.key === subscription.key,
  ).length),
  sessionLimit: subscription.sessions,
})

const occupiedProviderSlots = (project: Project, subscription: Subscription) => SubagentCount.make(
  [...project.sessions.values()].filter((session) =>
    session._tag !== 'Ended' && subscriptionOfSession(project, session)?.key === subscription.key,
  ).length,
)

export const subagentCapacity = (project: Project, staff: Staff) => {
  const used = new Set<string>()
  for (const [task, { phase }] of project.tasks) {
    if (phase._tag === 'Working') {
      // Attempt numbers are per task, so the task is part of the work identity: two first
      // attempts are two children. Only a grouped review shares one child across members.
      const { attempt } = phase
      if (attempt.where === 'Subagent' && project.sessions.get(attempt.actor.key)?.staff === staff.key)
        used.add('attempt:' + task + '@' + attempt.number)
      continue
    }
    if (phase._tag === 'Reviewing' && phase.assignment._tag === 'Assigned' &&
        project.sessions.get(phase.assignment.actor.key)?.staff === staff.key)
      used.add('review:' + phase.assignment.actor.key + '@' + phase.assignment.queuedIn)
  }
  const proposals = [...project.proposals.values()].filter(({ phase }) =>
    phase._tag === 'Reviewing' && phase.assignment._tag === 'Assigned' &&
    project.sessions.get(phase.assignment.actor.key)?.staff === staff.key).length
  const occupied = used.size + proposals
  return { usedSubagents: SubagentCount.make(occupied), freeSubagents: SubagentCount.make(Math.max(0, staff.subagents - occupied)) }
}

export const capacity = (project: Project, staff: Staff) => {
  const subscription = subscriptionOf(project, staff)
  return subscription ? { ...providerCapacity(project, subscription), ...subagentCapacity(project, staff) } : null
}

// The plan's role coverage and minimum staff: the same checks the opening and every staffing
// proposal use, so the page never re-implements them. The lookup is the set a draft may name:
// accepted roles at opening and outside onboarding, plus live Role proposals during onboarding.
const validatePlanRoles = (
  roles: ReadonlyMap<Of<typeof RoleKey>, AdmittedRole>, plan: StaffingPlan,
): Result.Result<StaffingPlan, Refusal> => {
  const assigned = new Set<Of<typeof RoleKey>>()
  const invalid = (why: Of<typeof Rationale>) => Result.fail(refuse('InvalidInput', why))
  for (const member of plan.staff.values()) {
    if (!plan.subscriptions.get(member.subscription.key))
      return invalid(Rationale.make('Use the listed subscriptions.'))
    for (const key of member.roles) {
      const role = roles.get(key)
      if (!role) return invalid(Rationale.make(`Name a role the project admits: ${key}.`))
      if (assigned.has(key)) return invalid(Rationale.make('Assign each project role exactly once.'))
      if (role._tag !== 'Work' && member.subagents === 0)
        return Result.fail(refuse('StaffingMinimum', Rationale.make('Host and pipeline each need access to a subagent.')))
      assigned.add(key)
    }
  }
  if (assigned.size !== roles.size) return invalid(Rationale.make('Cover every project role.'))
  return Result.succeed(plan)
}

// The opening has no Project yet; its roles and one-staff plan carry the same check.
export const validateOpening = (
  roles: ReadonlyMap<Of<typeof RoleKey>, Role>, plan: StaffingPlan,
): Result.Result<StaffingPlan, Refusal> => validatePlanRoles(roles, plan)

export const validateStaffing = (
  project: Project, plan: StaffingPlan, move: 'open' | 'submit' | 'accept',
): Result.Result<StaffingPlan, Refusal> => {
  const checked = validatePlanRoles(admittedRoles(project), plan)
  if (Result.isFailure(checked)) return checked
  const invalid = (why: Of<typeof Rationale>) => Result.fail(refuse('InvalidInput', why))
  for (const member of plan.staff.values()) {
    if (move !== 'accept') continue
    const subscription = plan.subscriptions.get(member.subscription.key)
    if (!subscription) continue
    const current = aiStaffByKey(project, member.key)
    const session = current && latestSession(project, current)
    if (current && session && session._tag !== 'Ended') {
      const prior = subscriptionOf(project, current)
      if (prior?.key !== subscription.key || prior.provider !== subscription.provider || prior.account !== subscription.account ||
          current.roles.some((key) => !member.roles.includes(key)))
        return invalid(Rationale.make('End the staff’s running session before changing its subscription or assigned roles.'))
    }
    if (subagentCapacity(project, member).usedSubagents > member.subagents) {
      return Result.fail(refuse('NoCapacity', Rationale.make('The staffing plan would remove a subagent slot still in use.')))
    }
  }
  if (move !== 'accept') return Result.succeed(plan)
  for (const prior of projectStaff(project)) {
    const session = latestSession(project, prior)
    if (!plan.staff.has(prior.key) && session && session._tag !== 'Ended')
      return invalid(Rationale.make('End the running session before removing its staff.'))
  }
  for (const subscription of plan.subscriptions.values()) {
    const { sessions: limit } = subscription
    if (limit._tag === 'Limited' && occupiedProviderSlots(project, subscription) > limit.max) {
      return Result.fail(refuse('NoCapacity', Rationale.make('The staffing plan would remove a provider slot still in use.')))
    }
  }
  return Result.succeed(plan)
}

export const sessionMayStart = (
  project: Project, key: Of<typeof StaffKey>, basis: Of<typeof EventNumber>,
): Result.Result<Staff, Refusal> => {
  if (staffedIn(project) !== basis) return Result.fail(refuse('Stale', Rationale.make('Staffing changed before launch.')))
  const staff = aiStaffByKey(project, key)
  if (!staff) return Result.fail(refuse('WrongActor', Rationale.make('Staffing does not include that AI staff.')))
  const latest = latestSession(project, staff)
  if (latest && latest._tag !== 'Ended')
    return Result.fail(refuse('WrongMove', Rationale.make('End the current staff session before launching another.')))
  const subscription = subscriptionOf(project, staff)
  if (!subscription) return Result.fail(refuse('WrongMove', Rationale.make('The staff needs a subscription from its plan.')))
  const { sessions: limit } = subscription
  if (limit._tag === 'Limited' && occupiedProviderSlots(project, subscription) >= limit.max)
    return Result.fail(refuse('NoCapacity', Rationale.make('The subscription has no free provider slot.')))
  return Result.succeed(staff)
}
