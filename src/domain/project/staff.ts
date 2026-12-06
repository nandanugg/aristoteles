import { Result, Schema } from 'effect'
import { roleOf } from './roles.ts'
import { versionOf, type Version } from './version.ts'
import type { Proposal, ProposalValue } from './proposal.ts'
import type { Project } from './records.ts'
import {
  AccountName, Address, DutyText, Introduction, Summary, EventNumber, LaunchText, ModelName, Name, PlanName, ProviderName, Rationale,
  SessionCount, StaffSessionKey, StaffKey, SubagentCount, SubscriptionKey, TokenCount, WindowMinutes, WindowShare,
  recordsByKey, refuse, type Of, type Refusal, RoleKey,
} from './values.ts'

// The project's owner identity: one named Human. The journal's actor references stay the
// name-less Human from values.ts, so an event never copies the owner's name.
export const Owner = Schema.TaggedStruct('Human', { name: Name })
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
  sessions: Schema.Union([Schema.TaggedStruct('Unlimited', {}), Schema.TaggedStruct('Limited', { max: SessionCount })]),
  estimate: Schema.Union([
    Schema.TaggedStruct('NoEstimate', {}),
    Schema.TaggedStruct('Estimated', { share: WindowShare, why: Rationale }),
  ]),
})
// A person serves a workflow role. A Human has a key in the same staffing map, a name and its
// roles; it has no model, launch, subagents or subscription because no agent runs for it.
export const HumanMember = Schema.TaggedStruct('Human', {
  key: StaffKey, name: Name, roles: Schema.NonEmptyArray(RoleKey),
})
export type HumanMember = Of<typeof HumanMember>
// An AI staff record. The staffing map's value is the union below; `Staff` stays the everyday
// name of the AI member the session, capacity and launch paths read.
export const AiStaff = Schema.TaggedStruct('Staff', {
  key: StaffKey, name: Name, model: ModelName, launch: LaunchText, subagents: SubagentCount,
  roles: Schema.NonEmptyArray(RoleKey), subscription: Schema.Struct({ key: SubscriptionKey }), why: Rationale,
})
export type Staff = Of<typeof AiStaff>
// The map key `StaffKey` names either a Staff or a Human, so the map's value type is `Staff`.
export const Staff = Schema.Union([AiStaff, HumanMember])
export type StaffingMember = Of<typeof Staff>
export type Subscription = Of<typeof Subscription>
export const Pane = Schema.Struct({ address: Address.Pane })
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
const Paused = Schema.TaggedStruct('Paused', { ...sessionFields, pane: Pane, usage: Usage })
export const Starting = Schema.TaggedStruct('Starting', sessionFields)
export const LiveSession = Schema.TaggedStruct('Live', { ...sessionFields, pane: Pane })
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
export const isStaff = (member: StaffingMember): member is Staff => member._tag === 'Staff'
export const isHumanMember = (member: StaffingMember): member is HumanMember => member._tag === 'Human'


// The accepted number and instant live on the phase; the accepted value lives once on the
// subject. This module reads them directly so it does not import the proposal module at
// runtime, which would close the proposal/staffing cycle.
const acceptedVersion = (proposal: Proposal): Version<ProposalValue> | undefined =>
  proposal.phase._tag === 'Accepted'
    ? { number: proposal.phase.number, acceptedIn: proposal.phase.acceptedIn, value: proposal.subject.value }
    : undefined

// The accepted staffing versions stay in the proposal journal; the current plan is the latest
// accepted one, or the plan the project opened with. No copy of the accepted version is kept.
export const staffingVersion = (project: Project): Version<ProposalValue> | undefined => {
  let latest: Version<ProposalValue> | undefined
  for (const proposal of project.proposals.values()) {
    const version = acceptedVersion(proposal)
    if (version?.value._tag !== 'Staffing') continue
    if (!latest || version.acceptedIn > latest.acceptedIn) latest = version
  }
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

export const projectMembers = (project: Project): readonly StaffingMember[] =>
  [...staffingPlanOf(project).staff.values()]

// The AI staff the staffing rows, capacity, launch and usage read. A role served by a Human is
// a workflow assignee, never an agent session.
export const projectStaff = (project: Project): readonly Staff[] =>
  projectMembers(project).filter(isStaff)

export const projectHumans = (project: Project): readonly HumanMember[] =>
  projectMembers(project).filter(isHumanMember)

export const staffByKey = (project: Project, key: Of<typeof StaffKey>): StaffingMember | undefined =>
  staffingPlanOf(project).staff.get(key)

export const aiStaffByKey = (project: Project, key: Of<typeof StaffKey>): Staff | undefined => {
  const member = staffByKey(project, key)
  return member && isStaff(member) ? member : undefined
}

export const subscriptionOf = (project: Project, staff: Staff): Subscription | undefined =>
  staffingPlanOf(project).subscriptions.get(staff.subscription.key)

export const staffOf = (project: Project, role: Of<typeof RoleKey>): StaffingMember | undefined =>
  projectMembers(project).find((staff) => staff.roles.includes(role))

export const aiStaffOf = (project: Project, role: Of<typeof RoleKey>): Staff | undefined => {
  const member = staffOf(project, role)
  return member && isStaff(member) ? member : undefined
}

export const humanOf = (project: Project, role: Of<typeof RoleKey>): HumanMember | undefined => {
  const member = staffOf(project, role)
  return member && isHumanMember(member) ? member : undefined
}

// A Human is authenticated by name. Staffing refuses duplicate Human names, so the name
// resolves to exactly one staffing member key.
export const humanByName = (project: Project, name: Of<typeof Name>): HumanMember | undefined =>
  projectHumans(project).find((human) => human.name === name)

// The staff record and subscription a session ran under, resolved from its own staffing
// version so a later staffing change cannot rewrite what an old session was.
export const staffOfSession = (project: Project, session: StaffSession): Staff | undefined => {
  const member = staffingAt(project, session.staffedIn)?.staff.get(session.staff)
  return member && isStaff(member) ? member : undefined
}

export const subscriptionOfSession = (project: Project, session: StaffSession): Subscription | undefined => {
  const plan = staffingAt(project, session.staffedIn)
  const member = plan?.staff.get(session.staff)
  const staff = member && isStaff(member) ? member : undefined
  return staff && plan?.subscriptions.get(staff.subscription.key)
}

// The responsibility a role currently carries: its latest accepted responsibility edit, or
// the version the role was created with. The role record keeps only that creation version.
export const responsibilityOf = (project: Project, key: Of<typeof RoleKey>): Version<Responsibility> | undefined => {
  const role = roleOf(project, key)
  if (!role) return undefined
  let latest: Version<ProposalValue> | undefined
  for (const proposal of project.proposals.values()) {
    const version = acceptedVersion(proposal)
    if (version?.value._tag !== 'Responsibility' || version.value.role !== key) continue
    if (!latest || version.acceptedIn > latest.acceptedIn) latest = version
  }
  if (latest?.value._tag !== 'Responsibility') return role.responsibility
  return {
    number: latest.number,
    acceptedIn: latest.acceptedIn,
    value: { summary: latest.value.summary, introduction: latest.value.introduction, duties: latest.value.duties },
  }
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
// proposal use, so the page never re-implements them.
const validatePlanRoles = (
  roles: ReadonlyMap<Of<typeof RoleKey>, Role>, plan: StaffingPlan,
): Result.Result<StaffingPlan, Refusal> => {
  const assigned = new Set<Of<typeof RoleKey>>()
  const humanNames = new Set<string>()
  const invalid = (why: Of<typeof Rationale>) => Result.fail(refuse('InvalidInput', why))
  for (const member of plan.staff.values()) {
    if (member._tag === 'Human') {
      if (humanNames.has(member.name)) return invalid(Rationale.make('Give each person one name.'))
      humanNames.add(member.name)
      for (const key of member.roles) {
        const role = roles.get(key)
        if (!role || assigned.has(key)) return invalid(Rationale.make('Assign each project role exactly once.'))
        if (role._tag !== 'Work')
          return invalid(Rationale.make('A person serves a workflow role; the Host and Pipeline need an AI staff session.'))
        assigned.add(key)
      }
      continue
    }
    if (!plan.subscriptions.get(member.subscription.key))
      return invalid(Rationale.make('Use the listed subscriptions.'))
    for (const key of member.roles) {
      const role = roles.get(key)
      if (!role || assigned.has(key)) return invalid(Rationale.make('Assign each project role exactly once.'))
      if (role._tag !== 'Work' && member.subagents === 0)
        return Result.fail(refuse('StaffingMinimum', Rationale.make('Host and pipeline each need access to a subagent.')))
      assigned.add(key)
    }
  }
  if (assigned.size !== roles.size) return invalid(Rationale.make('Cover every project role.'))
  return Result.succeed(plan)
}

// The opening has no Project yet; its roles and one-staff plan carry the same check.
// Nobody other than the owner can access the project, and the opening admits only the
// initial AI staff: the owner joins a workflow role through a staffing proposal.
export const validateOpening = (
  roles: ReadonlyMap<Of<typeof RoleKey>, Role>, plan: StaffingPlan,
): Result.Result<StaffingPlan, Refusal> => {
  if ([...plan.staff.values()].some((member) => member._tag === 'Human'))
    return Result.fail(refuse('InvalidInput', Rationale.make('The opening admits only AI staff; the owner joins by staffing.')))
  return validatePlanRoles(roles, plan)
}

export const validateStaffing = (
  project: Project, plan: StaffingPlan, move: 'open' | 'submit' | 'accept',
): Result.Result<StaffingPlan, Refusal> => {
  const checked = validatePlanRoles(project.roles, plan)
  if (Result.isFailure(checked)) return checked
  const invalid = (why: Of<typeof Rationale>) => Result.fail(refuse('InvalidInput', why))
  for (const member of plan.staff.values()) {
    if (member._tag === 'Human') {
      // B51: nobody other than the owner can access the project, so a Human workflow
      // role is the owner's. Duplicate names are refused by validatePlanRoles, so this
      // leaves at most one Human, the owner.
      if (member.name !== project.owner.name)
        return invalid(Rationale.make('Only the project owner may serve a Human workflow role.'))
      if (move === 'accept') {
        // A session under this key would outlive the AI staff kind it was launched for:
        // staffOfSession cannot resolve a session under a Human key. Refuse the kind change
        // until that session ends, whether the current member is AI staff or already Human.
        const session = latestSessionOf(project, member.key)
        if (session && session._tag !== 'Ended')
          return invalid(Rationale.make('End the staff’s running session before changing it to a person.'))
      }
      continue
    }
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
