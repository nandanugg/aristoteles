import { Result } from 'effect'
import {
  hostRole, Rationale, RoleKey, projectLine, approvedProposals, approvedArtifacts, boundHostSession, edge,
  hostSession, refuse, roleOf, roleKeyFor, staffOf, acceptedDirections, staffingVersion, appliedInOfProject, guidanceOfProject, rememberProjectGuidance,
  type Of, type ProjectPhase, type ProjectEvent, type Project, type Refusal,
} from '../schema/project.ts'
import type { History } from './history.ts'
import { applyProposalValue, applySharedVersion } from './proposal.ts'

const wrong = () => Result.fail(refuse('WrongMove', Rationale.make('That move does not follow the activation phase.')))
const stale = () => Result.fail(refuse('Stale', Rationale.make('The approved activation basis has changed.')))
const wrongActor = () => Result.fail(refuse('WrongActor', Rationale.make('Use the project owner’s activation authority.')))

const sameApprovedProposals = (left: readonly unknown[], right: readonly unknown[]) =>
  JSON.stringify(left) === JSON.stringify(right)

const applyProjectPhaseRaw = (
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
    if (event.input._tag === 'Version') {
      const version = event.input.version
      if (!('kind' in version)) return wrong()
      const applied = applySharedVersion(project, version, number, history.guidance)
      if (Result.isFailure(applied)) return applied
      return Result.succeed({ ...applied.success, changedIn: number })
    }
    if (!event.input.proposal) return wrong()
    const proposal = project.proposals.get(event.input.proposal)
    const accepted = proposal?.phase
    if (!proposal || read !== project.read || accepted?._tag !== 'Accepted' || accepted.acceptedIn !== Number(read))
      return stale()
    const { value } = proposal.subject
    if (value._tag === 'Contract') return wrong()
    const applied = applyProposalValue(project, proposal)
    return Result.succeed({ ...applied, changedIn: number })
  }
  if (phase._tag === 'Onboarding' && from === 'Onboarding') {
    const proposals = approvedProposals(project, history.guidance)
    const staff = staffOf(project, hostRole(project).key, history.guidance)
    if (!proposals || !staff) return wrong()
    if (project.changedIn > read || proposals.some(({ acceptedIn }) => acceptedIn > read)) return stale()
    const named = new Set<Of<typeof RoleKey>>()
    for (const { value } of acceptedDirections(project, history.guidance)) {
      if (value._tag !== 'Direction') continue
      for (const stage of value.stages) named.add(stage.role)
    }
    const staffing = staffingVersion(project, history.guidance)?.value
    if (staffing?._tag === 'Staffing') for (const member of staffing.staff.values())
      for (const role of member.roles) named.add(role)
    const missing = [...named].filter((key) => roleOf(project.roles, key) === undefined).sort()
    if (missing.length) {
      const removed = new Set([...project.proposals.values()].flatMap(({ key, phase, subject }) =>
        phase._tag === 'Removed' && subject.value._tag === 'Role' ? [roleKeyFor(key)] : []))
      return Result.fail(refuse('InvalidInput', Rationale.make(missing.map((key) => removed.has(key)
        ? `${key} was removed; accept a direction and staffing that don't name it, or propose the role again`
        : `${key} is not accepted; accept it, or accept a direction and staffing that don't name it`).join('. '))))
    }
    return commit({ _tag: 'Activating', approvedIn: number, files: event.input.files,
      artifacts: approvedArtifacts(history.guidance) })
  }
  if (phase._tag === 'Activating' && from === 'Activating') {
    if (move === 'back') return commit({ ...phase, _tag: 'RollingBack', why: event.input.why })
    const host = hostSession(project, history.guidance)
    if (host?._tag !== 'Live' || host.key !== event.input.session) return wrong()
    if (read !== project.read) return stale()
    const approved = approvedProposals(project, history.guidance)
    const approvedThen = approvedProposals(project, history.guidance, phase.approvedIn)
    if (!approved || !approvedThen || !sameApprovedProposals(approvedThen, approved)) return stale()
    return commit({ ...phase, _tag: 'Active', artifacts: approvedArtifacts(history.guidance) })
  }
  if (phase._tag === 'RollingBack' && from === 'RollingBack') return commit({ _tag: 'Onboarding' })
  if ((phase._tag !== 'Active' && phase._tag !== 'Started') || from !== phase._tag) return wrong()
  if (project.changedIn > read) return stale()
  if (phase._tag !== 'Active') return wrong()
  const host = staffOf(project, hostRole(project).key, history.guidance)
  return boundHostSession(project, history.guidance) || [...project.sessions.values()].some((session) =>
    session.staff === host?.key && session._tag === 'Ended' && session.startedIn > phase.approvedIn)
    ? commit({ ...phase, _tag: 'Started', startedIn: number }) : wrong()
}

export const applyProjectPhase = (
  project: Project, event: Exclude<ProjectEvent, { from: null }>, history: History,
): Result.Result<Project, Refusal> =>
  Result.map(applyProjectPhaseRaw(project, event, history), (next) =>
    rememberProjectGuidance(next,
      history.guidance.size > 0 ? history.guidance : guidanceOfProject(project),
      history.appliedIn.size > 0 ? history.appliedIn : appliedInOfProject(project)))
