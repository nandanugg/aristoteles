import { Result, Schema } from 'effect'
import { taskRole, taskReviewer } from './direction.ts'
import { taskMembership } from './task-tree.ts'
import { admittedRoles, roleOf, type AdmittedRoles } from './roles.ts'
import { latestGuidance, type Version } from './version.ts'
import type { ProposalValue } from './proposal.ts'
import type { Project } from './records.ts'
import type { Task } from './task.ts'
import {
  AccountName, Address, Brief, DutyText, Human, Introduction, Summary, EventNumber, LaunchText, ModelName, Name, PlanName, Rationale, VersionNumber,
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
  key: RoleKey, name: Name,
  icon: Address.Web,
})
export type Role = Of<typeof Role>
export const Roles = Schema.Struct({
  host: Role,
  pipeline: Role,
  work: recordsByKey(Role, RoleKey),
  removed: recordsByKey(Role, RoleKey),
}).check(Schema.makeFilter(({ host, pipeline, work, removed }) =>
  host.key !== pipeline.key && !work.has(host.key) && !work.has(pipeline.key) &&
  !removed.has(host.key) && !removed.has(pipeline.key) &&
  [...removed.keys()].every((key) => !work.has(key))))
export type Roles = Of<typeof Roles>
export const Subscription = Schema.Struct({
  key: SubscriptionKey,
  account: AccountName,
  plan: PlanName,
  usageWindow: WindowMinutes,
  sessions: limitOf(SessionCount),
  estimate: Schema.Union([
    Schema.TaggedStruct('NoEstimate', {}),
    Schema.TaggedStruct('Estimated', { share: WindowShare, why: Rationale }),
  ]),
})
// The staff capability checks: started, answered, watched, stopped and metered. A staff
// member's checks are its passed trial/opening facts unioned with its sessions' Session check events.
export const StaffCheck = Schema.Union([
  Schema.TaggedStruct('Started', {}),
  Schema.TaggedStruct('Answered', {}),
  Schema.TaggedStruct('Watched', {}),
  Schema.TaggedStruct('Stopped', {}),
  Schema.TaggedStruct('Metered', {}),
])
export type StaffCheck = Of<typeof StaffCheck>

// The staff checks in their declared order, derived from the StaffCheck union members so
// the order and total have one source. A staff member is ready only when every member is
// recorded; a partial staff shows the recorded count of this total.
const staffCheckMember = (member: (typeof StaffCheck.members)[number]): Of<typeof StaffCheck> => {
  const ast = member.fields._tag.ast
  if (ast._tag !== 'Literal' || typeof ast.literal !== 'string')
    throw new Error('Every StaffCheck member needs a literal tag.')
  return Schema.decodeUnknownSync(StaffCheck)({ _tag: ast.literal })
}
export const staffCheckOrder: readonly Of<typeof StaffCheck>[] =
  StaffCheck.members.map(staffCheckMember)

// An AI staff record: the only kind of staffing member. Subagents are either absent or a
// checked count, model and subset of the staff's own roles.
export const Staff = Schema.TaggedStruct('Staff', {
  key: StaffKey, name: Name, model: ModelName, launch: LaunchText,
  brief: Schema.Union([
    Schema.TaggedStruct('None', {}),
    Schema.TaggedStruct('Present', { text: Brief }),
  ]),
  subagents: Schema.Union([
    Schema.TaggedStruct('None', {}),
    Schema.TaggedStruct('Present', {
      count: SubagentCount.check(Schema.isGreaterThanOrEqualTo(1)),
      model: ModelName,
      roles: Schema.NonEmptyArray(RoleKey).check(Schema.makeFilter((roles) =>
        new Set(roles).size === roles.length)),
    }),
  ]),
  roles: Schema.NonEmptyArray(RoleKey), subscription: SubscriptionKey, why: Rationale,
  // Passed trial/opening facts, unioned with Session check events of this staff's sessions.
  checks: Schema.NonEmptyArray(StaffCheck).check(Schema.makeFilter((checks) =>
    new Set(checks.map(({ _tag }) => _tag)).size === checks.length)),
}).check(Schema.makeFilter((staff) => staff.subagents._tag === 'None' ||
  staff.subagents.roles.every((role) => staff.roles.includes(role))))
export type Staff = Of<typeof Staff>
export type Subscription = Of<typeof Subscription>

// The model that actually works one of the staff member's roles: the subagent model when
// the role is in its subagents, otherwise the staff's own model.
export const staffModelForRole = (staff: Staff, role: Of<typeof RoleKey>): Of<typeof ModelName> =>
  staff.subagents._tag === 'Present' && staff.subagents.roles.includes(role)
    ? staff.subagents.model : staff.model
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

// The shared guidance snapshot and adoption instants that produced a folded projection.
// They are context for the projection (the same values the fold read), never a copy of the
// guidance values; the shared store snapshot remains the only source of roles'
// responsibilities and staffing, and the adopted event is the journal's own fact.
type ProjectContext = Readonly<{
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>
  appliedIn: ReadonlyMap<Of<typeof Name>, Of<typeof EventNumber>>
}>
const projectContexts = new WeakMap<object, ProjectContext>()
const noSnapshot: ReadonlyMap<Of<typeof Name>, ProposalValue> = new Map()
const noAppliedIn: ReadonlyMap<Of<typeof Name>, Of<typeof EventNumber>> = new Map()
export const rememberProjectGuidance = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  appliedIn?: ReadonlyMap<Of<typeof Name>, Of<typeof EventNumber>>,
): Project => {
  const prior = projectContexts.get(project)
  projectContexts.set(project, { guidance, appliedIn: appliedIn ?? prior?.appliedIn ?? noAppliedIn })
  return project
}
export const guidanceOfProject = (project: Project): ReadonlyMap<Of<typeof Name>, ProposalValue> =>
  projectContexts.get(project)?.guidance ?? noSnapshot
export const appliedInOfProject = (project: Project): ReadonlyMap<Of<typeof Name>, Of<typeof EventNumber>> =>
  projectContexts.get(project)?.appliedIn ?? noAppliedIn
export const adoptedInOfProject = (
  project: Project, kind: Version['kind'], name: Of<typeof Name>,
): Of<typeof EventNumber> | undefined =>
  appliedInOfProject(project).get(Name.make(kind + '/' + name))
export const copyProjectGuidance = (from: Project, to: Project): Project => {
  const context = projectContexts.get(from)
  if (context) projectContexts.set(to, context)
  return to
}
const snapshotFor = (
  project: Project, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
) => {
  const fromProject = guidanceOfProject(project)
  return guidance && (guidance.size > 0 || fromProject.size === 0) ? guidance : fromProject
}

// The staffing plan in force from the folder's shared guidance snapshot. It is never copied
// onto the project record; every read resolves it from the same snapshot.
export const staffingPlanOf = (
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Extract<ProposalValue, { _tag: 'Staffing' }> | undefined => {
  const latest = latestGuidance(guidance, 'Staffing', Name.make('staffing'))
  return latest?.value._tag === 'Staffing' ? latest.value : undefined
}

// The staffing plan in force for a project, resolved from its fold's guidance snapshot.
export const projectStaffing = (
  project: Project, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Extract<ProposalValue, { _tag: 'Staffing' }> | undefined =>
  staffingPlanOf(snapshotFor(project, guidance))

// The staffing version this project follows. The plan mirrors the guidance snapshot; a local
// accepted Staffing proposal supplies the latest version's local adoption instant.
export const staffingVersion = (
  project: Project, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Readonly<{
  number: Of<typeof VersionNumber>; acceptedIn: Of<typeof EventNumber>; value: ProposalValue
}> | undefined => {
  const latest = latestGuidance(snapshotFor(project, guidance), 'Staffing', Name.make('staffing'))
  const accepted = [...project.proposals.values()].filter((proposal) =>
    proposal.phase._tag === 'Accepted' && proposal.subject.value._tag === 'Staffing').sort((left, right) =>
      Number(left.phase._tag === 'Accepted' ? left.phase.number : 0) -
      Number(right.phase._tag === 'Accepted' ? right.phase.number : 0)).at(-1)
  const source = latest?.value._tag === 'Staffing' ? latest : undefined
  const fallback = accepted?.phase._tag === 'Accepted' && accepted.subject.value._tag === 'Staffing'
    ? { number: accepted.phase.number, value: accepted.subject.value } : undefined
  const chosen = source ?? fallback
  if (!chosen) return undefined
  const adopted = adoptedInOfProject(project, 'Staffing', Name.make('staffing'))
  const acceptedIn = adopted ?? (accepted?.phase._tag === 'Accepted' && accepted.phase.number === chosen.number
    ? accepted.phase.acceptedIn : project.openedIn)
  return { number: chosen.number, acceptedIn, value: chosen.value }
}

export const staffedIn = (
  project: Project, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Of<typeof EventNumber> =>
  staffingVersion(project, guidance)?.acceptedIn ?? project.openedIn

// The AI staff the staffing rows, capacity, launch and usage read, resolved from the shared
// guidance snapshot. A staffing change ends every running session first, so each session's
// staff and subscription resolve from the same plan.
export const projectStaff = (
  project: Project, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): readonly Staff[] => [...(staffingPlanOf(snapshotFor(project, guidance))?.staff.values() ?? [])]

export const staffByKey = (
  project: Project, key: Of<typeof StaffKey>, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Staff | undefined => staffingPlanOf(snapshotFor(project, guidance))?.staff.get(key)

export const subscriptionOf = (
  project: Project, staff: Staff, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Subscription | undefined => staffingPlanOf(snapshotFor(project, guidance))?.subscriptions.get(staff.subscription)

export const staffOf = (
  project: Project, role: Of<typeof RoleKey>, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Staff | undefined => projectStaff(project, guidance).find((staff) => staff.roles.includes(role))

// The staff record and subscription a session ran under, resolved by key from the plan in
// force. A staffing change ends every running session before it lands; an ended session keeps
// its own staff key, and a staff removed from the plan no longer resolves.
export const staffOfSession = (
  project: Project, session: StaffSession, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Staff | undefined => staffingPlanOf(snapshotFor(project, guidance))?.staff.get(session.staff)

export const subscriptionOfSession = (
  project: Project, session: StaffSession, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Subscription | undefined => {
  const plan = staffingPlanOf(snapshotFor(project, guidance))
  const staff = plan?.staff.get(session.staff)
  return staff && plan ? plan.subscriptions.get(staff.subscription) : undefined
}

// The responsibility a role currently carries, from the latest Role item in the shared
// guidance snapshot. A role edit is a new Role item version; a removal carries no responsibility.
export const responsibilityOf = (
  project: Project, key: Of<typeof RoleKey>, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Readonly<{ number: Of<typeof VersionNumber>; value: Responsibility }> | undefined => {
  if (!roleOf(project.roles, key)) return undefined
  const latest = latestGuidance(snapshotFor(project, guidance), 'Role', Name.make(String(key)))
  if (latest?.value._tag !== 'Role') return undefined
  const { change } = latest.value
  switch (change._tag) {
    case 'Added':
    case 'Edited':
      return { number: latest.number, value: {
        summary: change.summary, introduction: change.introduction, duties: change.duties,
      } }
    case 'Removed':
      return undefined
    default: { const never: never = change; return never }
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

export const providerCapacity = (
  project: Project, subscription: Subscription, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
) => ({
  liveSessions: SubagentCount.make([...project.sessions.values()].filter((session) =>
    session._tag === 'Live' && subscriptionOfSession(project, session, guidance)?.key === subscription.key,
  ).length),
  sessionLimit: subscription.sessions,
})

const occupiedProviderSlots = (
  project: Project, subscription: Subscription, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
) => SubagentCount.make(
  [...project.sessions.values()].filter((session) =>
    session._tag !== 'Ended' && subscriptionOfSession(project, session, guidance)?.key === subscription.key,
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
  return { usedSubagents: SubagentCount.make(occupied) }
}

export const capacity = (
  project: Project, staff: Staff, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
) => {
  const subscription = subscriptionOf(project, staff, guidance)
  return subscription ? { ...providerCapacity(project, subscription, guidance), ...subagentCapacity(project, staff) } : null
}

// The current tasks a role still owes work on: a removed role keeps its staff until these end.
export const finishingTasks = (project: Project, role: Of<typeof RoleKey>): readonly Task[] =>
  [...project.tasks.values()].filter((task) =>
    taskMembership(project, task) === 'Current' &&
    task.phase._tag !== 'Done' && task.phase._tag !== 'Dropped' &&
    (taskRole(task) === role || taskReviewer(task) === role))

// The plan's role coverage and minimum staff: the same checks the opening and every staffing
// proposal use, so the page never re-implements them. The lookup is the set a draft may name:
// accepted roles at opening and outside onboarding, plus live Role proposals during onboarding.
// A removed role stays assignable to the staff that serves it while its current work finishes.
const validatePlanRoles = (
  roles: Roles | AdmittedRoles, plan: StaffingPlan,
  removed: Readonly<{
    rejected: (key: Of<typeof RoleKey>, member: Staff) => Of<typeof Rationale> | undefined
    required: readonly Of<typeof RoleKey>[]
  }> | undefined,
): Result.Result<StaffingPlan, Refusal> => {
  const assigned = new Set<Of<typeof RoleKey>>()
  const invalid = (why: Of<typeof Rationale>) => Result.fail(refuse('InvalidInput', why))
  for (const member of plan.staff.values()) {
    if (!Array.isArray(member.checks) || member.checks.length === 0 ||
        new Set(member.checks.map(({ _tag }) => _tag)).size !== member.checks.length)
      return invalid(Rationale.make('Every staff member needs passed staff checks.'))
    if (!plan.subscriptions.get(member.subscription))
      return invalid(Rationale.make('Use the listed subscriptions.'))
    if (member.subagents._tag === 'Present' &&
        (member.subagents.roles.length === 0 ||
          new Set(member.subagents.roles).size !== member.subagents.roles.length ||
          member.subagents.roles.some((role) => !member.roles.includes(role))))
      return invalid(Rationale.make('Name only the staff’s own roles for its subagents.'))
    for (const key of member.roles) {
      if (roleOf(roles, key) === undefined) {
        if (removed === undefined) return invalid(Rationale.make(`Name a role the project admits: ${key}.`))
        const why = removed.rejected(key, member)
        if (why !== undefined) return invalid(why)
      }
      if (assigned.has(key)) return invalid(Rationale.make('Assign each project role exactly once.'))
      const builtIn = key === roles.host.key || key === roles.pipeline.key
      if (builtIn && (member.subagents._tag === 'None' || !member.subagents.roles.includes(key)))
        return Result.fail(refuse('StaffingMinimum', Rationale.make('Host and pipeline each need access to a subagent.')))
      assigned.add(key)
    }
  }
  for (const key of [roles.host.key, roles.pipeline.key, ...roles.work.keys()])
    if (!assigned.has(key)) return invalid(Rationale.make('Cover every project role.'))
  for (const key of removed?.required ?? [])
    if (!assigned.has(key))
      return invalid(Rationale.make('The staff serving a removed role keeps it until its work ends.'))
  return Result.succeed(plan)
}

// The opening has no Project yet; its roles and one-staff plan carry the same check.
export const validateOpening = (
  roles: Roles, plan: StaffingPlan,
): Result.Result<StaffingPlan, Refusal> => validatePlanRoles(roles, plan, undefined)

export const validateStaffing = (
  project: Project, plan: StaffingPlan, move: 'open' | 'submit' | 'accept',
  guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Result.Result<StaffingPlan, Refusal> => {
  const snapshot = snapshotFor(project, guidance)
  const finishing = (key: Of<typeof RoleKey>) => finishingTasks(project, key).length > 0
  const removed = new Map(
    [...project.roles.removed.keys()].map((key) => [key, staffOf(project, key, snapshot)] as const))
  const checked = validatePlanRoles(admittedRoles(project), plan, {
    rejected: (key, member) => {
      if (!project.roles.removed.has(key))
        return Rationale.make(`Name a role the project admits: ${key}.`)
      if (!finishing(key))
        return Rationale.make('A removed role with no remaining work cannot stay in the staffing plan.')
      const serving = removed.get(key)
      if (serving && serving.key !== member.key)
        return Rationale.make('The staff serving the removed role keeps it until its work ends.')
      return undefined
    },
    required: [...removed.entries()].flatMap(([key, serving]) =>
      serving !== undefined && finishing(key) ? [key] : []),
  })
  if (Result.isFailure(checked)) return checked
  const invalid = (why: Of<typeof Rationale>) => Result.fail(refuse('InvalidInput', why))
  for (const member of plan.staff.values()) {
    if (move !== 'accept') continue
    const subscription = plan.subscriptions.get(member.subscription)
    if (!subscription) continue
    const current = staffByKey(project, member.key, snapshot)
    const session = current && latestSession(project, current)
    if (current && session && session._tag !== 'Ended') {
      const prior = subscriptionOf(project, current, snapshot)
      if (prior?.key !== subscription.key || prior.account !== subscription.account ||
          current.roles.some((key) => !member.roles.includes(key)))
        return invalid(Rationale.make('End the staff’s running session before changing its subscription or assigned roles.'))
    }
    const subagentLimit = member.subagents._tag === 'Present' ? Number(member.subagents.count) : 0
    if (Number(subagentCapacity(project, member).usedSubagents) > subagentLimit) {
      return Result.fail(refuse('NoCapacity', Rationale.make('The staffing plan would remove a subagent slot still in use.')))
    }
  }
  if (move !== 'accept') return Result.succeed(plan)
  for (const prior of projectStaff(project, snapshot)) {
    const session = latestSession(project, prior)
    if (!plan.staff.has(prior.key) && session && session._tag !== 'Ended')
      return invalid(Rationale.make('End the running session before removing its staff.'))
  }
  for (const subscription of plan.subscriptions.values()) {
    const { sessions: limit } = subscription
    if (limit._tag === 'Limited' && occupiedProviderSlots(project, subscription, snapshot) > limit.max) {
      return Result.fail(refuse('NoCapacity', Rationale.make('The staffing plan would remove a provider slot still in use.')))
    }
  }
  return Result.succeed(plan)
}

export const sessionMayStart = (
  project: Project, key: Of<typeof StaffKey>, basis: Of<typeof EventNumber>,
  guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Result.Result<Staff, Refusal> => {
  const snapshot = snapshotFor(project, guidance)
  if (staffedIn(project, snapshot) !== basis) return Result.fail(refuse('Stale', Rationale.make('Staffing changed before launch.')))
  const staff = staffByKey(project, key, snapshot)
  if (!staff) return Result.fail(refuse('WrongActor', Rationale.make('Staffing does not include that AI staff.')))
  const latest = latestSession(project, staff)
  if (latest && latest._tag !== 'Ended')
    return Result.fail(refuse('WrongMove', Rationale.make('End the current staff session before launching another.')))
  const subscription = subscriptionOf(project, staff, snapshot)
  if (!subscription) return Result.fail(refuse('WrongMove', Rationale.make('The staff needs a subscription from its plan.')))
  const { sessions: limit } = subscription
  if (limit._tag === 'Limited' && occupiedProviderSlots(project, subscription, snapshot) >= limit.max)
    return Result.fail(refuse('NoCapacity', Rationale.make('The subscription has no free provider slot.')))
  return Result.succeed(staff)
}
