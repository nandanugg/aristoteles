import { Result } from 'effect'
import {
  staffOf, boundHostSession, appliedInOfProject, guidanceOfProject, rememberProjectGuidance, hostRole, latestSession,
  moveChangedIn, moveProblem, EventNumber, Rationale, ReadPosition, refuse,
  type Of, type Project, type ActEvent, type Refusal, type RelayedAct, type Name, type ProposalValue,
} from '../schema/project.ts'
import { relayedMoves } from './required-following.ts'

const wrongMove = (why = 'That move does not follow the act’s phase.') =>
  Result.fail(refuse('WrongMove', Rationale.make(why)))
const wrongActor = (why = 'Only the bound host may relay the owner’s words.') =>
  Result.fail(refuse('WrongActor', Rationale.make(why)))
const stale = (why = 'The act or its move changed after it was read.') =>
  Result.fail(refuse('Stale', Rationale.make(why)))
const invalid = (why: string) => Result.fail(refuse('InvalidInput', Rationale.make(why)))

// The session a relay must come from. Once Started, active work keeps the bound host session;
// in Onboarding, Activating, and RollingBack the host staff's latest session may relay while Live.
export const relayingHostSession = (
  project: Project, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
) => {
  if (project.phase._tag === 'Started') return boundHostSession(project, guidance)
  const staff = staffOf(project, hostRole(project).key, guidance)
  const session = staff && latestSession(project, staff)
  return session?._tag === 'Live' ? session : undefined
}

const relaying = (
  project: Project, event: Extract<ActEvent, { from: null }>,
  guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Result.Result<Project, Refusal> => {
  const { key, actor, number, read, input } = event
  if (actor._tag !== 'Session' || relayingHostSession(project, guidance)?.key !== actor.key)
    return wrongActor('The relay must come from the project’s live host session.')
  if (project.acts.has(key)) return stale('That act key is already recorded.')
  const { words, move } = input
  const problem = moveProblem(project, move, guidance)
  if (problem) return invalid(problem)
  const changed = moveChangedIn(project, move)
  if (changed === undefined) return wrongMove('The move record does not exist.')
  if (changed > read) return stale('The move changed before the host read it.')
  // The applied event is the last ordinary move this act relays in its batch: one move for
  // every ordinary act, the draft open and its accept for a Settings change, or this act's own
  // event when it relays no following move (such as Activation).
  const ordinary = relayedMoves({ ...project, read: ReadPosition.make(number) }, move)
  const act: RelayedAct = {
    key, move, words, relayedBy: actor.key, askedIn: number,
    phase: { _tag: 'Applied', in: EventNumber.make(number + ordinary.length) },
    changedIn: number,
  }
  return Result.succeed({ ...project, acts: new Map(project.acts).set(act.key, act) })
}

export const applyActMove = (
  project: Project, event: ActEvent, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Result.Result<Project, Refusal> =>
  Result.map(relaying(project, event, guidance), (next) =>
    rememberProjectGuidance(next, guidance && guidance.size > 0 ? guidance : guidanceOfProject(project),
      appliedInOfProject(project)))
