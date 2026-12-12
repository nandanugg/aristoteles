import { Result } from 'effect'
import { hostRole, declaredArtifacts, artifactApprovalProblem, newApprovedArtifacts,
  Rationale, RoleKey, pickOf, projectLine, approvedProposals, boundHostSession, edge, hostSession, refuse, roleOf, roleKeyFor, aiStaffOf, acceptedDirections, staffingVersion, guidanceKey, withPick,
  type Of, type ProjectPhase, type ProjectEvent, type Project, type Refusal } from '../schema/project.ts'
import type { History } from './history.ts'
import { applyProposalValue, applySharedVersion } from './proposal.ts'

const sameApprovedProposals = (left: readonly unknown[], right: readonly unknown[]) =>
  JSON.stringify(left) === JSON.stringify(right)

const wrong = () => Result.fail(refuse('WrongMove', Rationale.make('That move does not follow the activation phase.')))
const stale = () => Result.fail(refuse('Stale', Rationale.make('The approved activation basis has changed.')))
const wrongActor = () => Result.fail(refuse('WrongActor', Rationale.make('Use the project owner’s activation authority.')))

export const applyProjectPhase = (
  project: Project, event: Exclude<ProjectEvent, { from: null }>, history: History,
): Result.Result<Project, Refusal> => {
  const { actor, from, move, read, number } = event
  const phase = project.phase
  if (phase._tag !== from) return wrong()
  if (actor._tag !== 'Human') return wrongActor()
  const commit = (next: ProjectPhase) => edge(projectLine, from, move, next._tag) === 'Allowed'
    ? Result.succeed({ ...project, phase: next, changedIn: number }) : wrong()
  if (move === 'apply') {
    if (edge(projectLine, from, move, from) !== 'Allowed') return wrong()
    // A shared version is applied from the store snapshot; a local proposal names its own
    // accepted value. Both write the project's pick and keep the following moves the same.
    if (event.input._tag === 'Version') {
      const version = event.input.version
      if (!('kind' in version)) return wrong()
      const applied = applySharedVersion(project, version, number, history.guidance)
      if (Result.isFailure(applied)) return applied
      const value = history.guidance.get(guidanceKey(version))
      if (value?._tag !== 'Direction' || (phase._tag !== 'Active' && phase._tag !== 'Started'))
        return Result.succeed({ ...applied.success, changedIn: number })
      const added = value.artifacts.map(({ name }) => name).filter((name) => !phase.artifacts.includes(name))
      return Result.succeed({ ...applied.success, changedIn: number, phase: { ...phase,
        artifacts: [...phase.artifacts, ...added] } })
    }
    if (!event.input.proposal) return wrong()
    const proposal = project.proposals.get(event.input.proposal)
    const accepted = proposal?.phase
    if (!proposal || read !== project.read || accepted?._tag !== 'Accepted' || accepted.acceptedIn !== Number(read))
      return stale()
    const { value } = proposal.subject
    if (value._tag === 'Contract' || value._tag === 'Pick') return wrong()
    // The accepted proposal already wrote its pick when it was accepted. The project line
    // projects the picked value here; a direction's added artifacts join the approved set.
    const applied = applyProposalValue(project, proposal)
    if (value._tag !== 'Direction' || (phase._tag !== 'Active' && phase._tag !== 'Started'))
      return Result.succeed({ ...applied, changedIn: number })
    const added = newApprovedArtifacts(project, history.guidance, proposal)
    return Result.succeed({ ...applied, changedIn: number, phase: { ...phase,
      artifacts: [...phase.artifacts, ...added] } })
  }
  if (phase._tag === 'Onboarding' && from === 'Onboarding') {
    const proposals = approvedProposals(project, history.guidance)
    const staff = aiStaffOf(project, hostRole(project).key)
    if (!proposals || !staff) return wrong()
    if (project.changedIn > read || proposals.some(({ acceptedIn }) => acceptedIn > read)) return stale()
    // The whole draft set is checked here. Only the versions in force name roles: a superseded
    // direction, or an older staffing plan, cannot keep a removed role alive.
    const named = new Set<Of<typeof RoleKey>>()
    for (const { value } of acceptedDirections(project, history.guidance)) {
      if (value._tag !== 'Direction') continue
      for (const stage of value.stages) {
        named.add(stage.role)
        named.add(stage.reviewer.key)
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
    // The opening roles and staffing are already the project's own values; the activation
    // event records their store versions as picks, adopted at this event.
    let picks = project
    for (const version of event.input.picks) {
      const existing = pickOf(picks, version)
      // A version the project already adopted keeps its own local adoption event; the
      // activation only records items it had not picked yet.
      if (existing?.number === version.number) continue
      picks = withPick(picks, version, number)
    }
    return Result.map(commit({ _tag: 'Activating', approvedIn: number, files: event.input.files,
      artifacts: event.input.artifacts }), (next) => ({ ...next, picks: picks.picks }))
  }
  if (phase._tag === 'Activating' && from === 'Activating') {
    if (move === 'back') return commit({ ...phase, _tag: 'RollingBack', why: event.input.why })
    const host = hostSession(project)
    if (host?._tag !== 'Live' || host.key !== event.input.session) return wrong()
    if (read !== project.read) return stale()
    const approved = approvedProposals(project, history.guidance)
    const approvedThen = approvedProposals(project, history.guidance, phase.approvedIn)
    if (!approved || !approvedThen || !sameApprovedProposals(approvedThen, approved)) return stale()
    return commit({ ...phase, _tag: 'Active', work: { _tag: 'NotStarted' } })
  }
  if (phase._tag === 'RollingBack' && from === 'RollingBack') return commit({ _tag: 'Onboarding' })
  if ((phase._tag !== 'Active' && phase._tag !== 'Started') || from !== phase._tag) return wrong()
  if (project.changedIn > read) return stale()
  if (phase._tag !== 'Active') return wrong()
  const host = aiStaffOf(project, hostRole(project).key)
  return phase.work._tag === 'NotStarted' && (boundHostSession(project) || [...project.sessions.values()].some((session) =>
    session.staff === host?.key && session._tag === 'Ended' && session.startedIn > phase.approvedIn))
    ? commit({ ...phase, _tag: 'Started', work: { _tag: 'Started', startedIn: number } }) : wrong()
}
