import { Result, Schema } from 'effect'
import { hostRole, declaredArtifacts, artifactApprovalProblem, newApprovedArtifacts,
  ProposalValue, Rationale, projectLine, approvedProposals, boundHostSession, edge, hostSession, refuse, roleKeyFor, roleOf, aiStaffOf, versionOf, acceptedDirections, staffingVersion,
  type Of, type RoleKey, type ProjectPhase, type ProjectEvent, type Project, type Refusal,
} from '../schema/project.ts'

const sameApprovedProposals = Schema.toEquivalence(Schema.NonEmptyArray(versionOf(ProposalValue)))

const wrong = () => Result.fail(refuse('WrongMove', Rationale.make('That move does not follow the activation phase.')))
const stale = () => Result.fail(refuse('Stale', Rationale.make('The approved activation basis has changed.')))
const wrongActor = () => Result.fail(refuse('WrongActor', Rationale.make('Use the project owner’s activation authority.')))

export const applyProjectPhase = (project: Project, event: Exclude<ProjectEvent, { from: null }>): Result.Result<Project, Refusal> => {
  const { actor, from, move, read, number } = event
  const phase = project.phase
  if (phase._tag !== from) return wrong()
  if (actor._tag !== 'Human') return wrongActor()
  const commit = (next: ProjectPhase) => edge(projectLine, from, move, next._tag) === 'Allowed'
    ? Result.succeed({ ...project, phase: next, changedIn: number }) : wrong()
  if (move === 'apply') {
    const proposal = project.proposals.get(event.input.proposal)
    const accepted = proposal?.phase
    if (!proposal || read !== project.read || accepted?._tag !== 'Accepted' || accepted.acceptedIn !== Number(read))
      return stale()
    if (edge(projectLine, from, move, from) !== 'Allowed') return wrong()
    const { value } = proposal.subject
    const version = accepted.number
    const acceptedIn = accepted.acceptedIn
    // The applied staffing, settings and responsibility values are derived from the accepted
    // proposal; only a new role adds a record beside the journal.
    if (value._tag === 'Staffing' || value._tag === 'Settings' || value._tag === 'Responsibility')
      return Result.succeed({ ...project, changedIn: number })
    // A direction's added artifacts join the approved set, never replacing it. Before
    // activation the set is approved afresh at the next step, so the apply only records.
    if (value._tag === 'Direction') {
      if (phase._tag !== 'Active' && phase._tag !== 'Started')
        return Result.succeed({ ...project, changedIn: number })
      const added = newApprovedArtifacts(project, proposal)
      return Result.succeed({ ...project, changedIn: number, phase: { ...phase,
        artifacts: [...phase.artifacts, ...added] } })
    }
    if (value._tag !== 'Role') return wrong()
    const key = roleKeyFor(event.input.proposal)
    if (project.roles.has(key))
      return Result.fail(refuse('InvalidInput', Rationale.make('Choose a proposal key whose role key is not already in the project.')))
    const { name, summary, introduction, duties } = value
    return Result.succeed({ ...project, changedIn: number, roles: new Map(project.roles).set(key, {
      key, _tag: 'Work', name, responsibility: { number: version, value: { summary, introduction, duties }, acceptedIn },
    }) })
  }
  if (phase._tag === 'Onboarding' && from === 'Onboarding') {
    const proposals = approvedProposals(project)
    const staff = aiStaffOf(project, hostRole(project).key)
    if (!proposals || !staff) return wrong()
    if (project.changedIn > read || proposals.some(({ acceptedIn }) => acceptedIn > read)) return stale()
    // The whole draft set is checked here. Only the versions in force name roles: a superseded
    // direction, or an older staffing plan, cannot keep a removed role alive.
    const named = new Set<Of<typeof RoleKey>>()
    for (const { value } of acceptedDirections(project)) {
      if (value._tag !== 'Direction') continue
      for (const stage of value.stages) {
        named.add(stage.role)
        if (stage.reviewer._tag === 'Role') named.add(stage.reviewer.key)
      }
    }
    const staffing = staffingVersion(project)?.value
    if (staffing?._tag === 'Staffing') for (const member of staffing.staff.values())
      for (const role of member.roles) named.add(role)
    const missing = [...named].filter((key) => roleOf(project, key) === undefined).sort()
    if (missing.length) {
      const removed = new Set([...project.proposals.values()].flatMap(({ key, phase, subject }) =>
        phase._tag === 'Removed' && subject.value._tag === 'Role' ? [roleKeyFor(key)] : []))
      return Result.fail(refuse('InvalidInput', Rationale.make(missing.map((key) => removed.has(key)
        ? `${key} was removed; accept a direction and staffing that don't name it, or propose the role again`
        : `${key} is not accepted; accept it, or accept a direction and staffing that don't name it`).join('. '))))
    }
    // The same artifact check the later approval reads: a name must be declared by an accepted direction.
    const problem = artifactApprovalProblem(declaredArtifacts(proposals.flatMap(({ value }) =>
      value._tag === 'Direction' ? [value] : [])), event.input.artifacts)
    if (problem) return Result.fail(refuse('InvalidInput', problem))
    return commit({ _tag: 'Activating', approvedIn: number, files: event.input.files,
      artifacts: event.input.artifacts })
  }
  if (phase._tag === 'Activating' && from === 'Activating') {
    if (move === 'back') return commit({ ...phase, _tag: 'RollingBack', why: event.input.why })
    const host = hostSession(project)
    if (host?._tag !== 'Live' || host.key !== event.input.session) return wrong()
    if (read !== project.read) return stale()
    const approved = approvedProposals(project)
    const approvedThen = approvedProposals(project, phase.approvedIn)
    if (!approved || !approvedThen || !sameApprovedProposals(approvedThen, approved)) return stale()
    return commit({ ...phase, _tag: 'Active', work: { _tag: 'NotStarted' } })
  }
  if (phase._tag === 'RollingBack' && from === 'RollingBack') return commit({ _tag: 'Onboarding' })
  if ((phase._tag !== 'Active' && phase._tag !== 'Started') || from !== phase._tag) return wrong()
  if (project.changedIn > read) return stale()
  if (event.move === 'end')
    return [...project.sessions.values()].every((session) => session._tag === 'Ended')
      ? commit({ _tag: 'Ended', endedIn: number }) : wrong()
  if (phase._tag !== 'Active') return wrong()
  const host = aiStaffOf(project, hostRole(project).key)
  return phase.work._tag === 'NotStarted' && (boundHostSession(project) || [...project.sessions.values()].some((session) =>
    session.staff === host?.key && session._tag === 'Ended' && session.startedIn > phase.approvedIn))
    ? commit({ ...phase, _tag: 'Started', work: { _tag: 'Started', startedIn: number } }) : wrong()
}
