import { Result } from 'effect'
import {
  staffOf, boundHostSession, appliedInOfProject, guidanceOfProject, rememberProjectGuidance, hostRole, latestSession, openAskFor, relayedRisk, moveChangedIn,
  moveProblem, EventNumber, Rationale, ReadPosition, refuse,
  type Of, type Project, type ActEvent, type Refusal, type RelayedAct, type Name, type ProposalValue,
} from '../schema/project.ts'
import { relayedMoves } from './required-following.ts'

const wrongMove = (why = 'That move does not follow the act’s phase.') =>
  Result.fail(refuse('WrongMove', Rationale.make(why)))
const wrongActor = (why = 'Only the bound host may relay, and only the owner may accept or decline.') =>
  Result.fail(refuse('WrongActor', Rationale.make(why)))
const stale = (why = 'The act or its move changed after it was read.') =>
  Result.fail(refuse('Stale', Rationale.make(why)))
const invalid = (why: string) => Result.fail(refuse('InvalidInput', Rationale.make(why)))

// The session a relay must come from. During onboarding the host staff's latest session may
// relay while it is Live; every other phase keeps the bound host session that active work uses.
export const relayingHostSession = (
  project: Project, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
) => {
  if (project.phase._tag !== 'Onboarding') return boundHostSession(project, guidance)
  const staff = staffOf(project, hostRole(project).key, guidance)
  const session = staff && latestSession(project, staff)
  return session?._tag === 'Live' ? session : undefined
}

const relaying = (
  project: Project, event: Extract<ActEvent, { from: null }>,
  guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Result.Result<RelayedAct, Refusal> => {
  const { key, actor, number, read, input } = event
  if (actor._tag !== 'Session' || relayingHostSession(project, guidance)?.key !== actor.key)
    return wrongActor('The relay must come from the project’s live host session.')
  if (project.acts.has(key)) return stale('That act key is already recorded.')
  const { words, move } = input
  // B24: the bucket decides the destination and its risk. Only the judged split move
  // carries the host's judgement; every other move derives its own risk.
  const risk = relayedRisk(move)
  const problem = moveProblem(project, move)
  if (problem) return invalid(problem)
  const changed = moveChangedIn(project, move)
  if (changed === undefined) return wrongMove('The move record does not exist.')
  if (changed > read) return stale('The move changed before the host read it.')
  const existing = openAskFor(project, move)
  if (existing) return wrongMove('An ask for that exact move is already open as ' + existing.key + '.')
  // The applied event is the last ordinary move this act relays in its batch: one move for
  // every direct act, or the draft open and its accept for a Settings change.
  const ordinary = relayedMoves({ ...project, read: ReadPosition.make(number) }, move)
  return Result.succeed({
    key, move, words, risk, relayedBy: actor.key, askedIn: number,
    phase: risk._tag === 'Direct'
      ? { _tag: 'Applied', in: EventNumber.make(number + ordinary.length) }
      : { _tag: 'Asked' },
    changedIn: number,
  })
}

// A stored act changes only through its own line and an exact addressed basis.
const applyActMoveRaw = (
  project: Project, event: ActEvent, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Result.Result<Project, Refusal> => {
  if (event.from === null)
    return Result.map(relaying(project, event, guidance), (act) => ({
      ...project, acts: new Map(project.acts).set(act.key, act),
    }))
  const act = project.acts.get(event.key)
  if (!act) return wrongMove()
  if (act.changedIn > event.read) return stale()
  if (act.phase._tag !== event.from) return wrongMove()
  const { actor, number } = event
  if (event.move === 'accept') {
    if (actor._tag !== 'Human') return wrongActor('Only the owner may accept a relayed act.')
    const changed = moveChangedIn(project, act.move)
    if (changed === undefined) return stale('The act’s move no longer exists.')
    if (changed > act.askedIn) return stale('The move changed after the ask; relay the owner’s fresh words.')
    return Result.succeed(setPhase(project, act, { _tag: 'Applied', in: EventNumber.make(number + 1) }, number))
  }
  if (event.move === 'decline') {
    if (actor._tag !== 'Human') return wrongActor('Only the owner may decline a relayed act.')
    return Result.succeed(setPhase(project, act, { _tag: 'Declined', why: event.input.why, by: actor }, number))
  }
  if (actor._tag !== 'Session' || actor.key !== act.relayedBy)
    return wrongActor('Only the host session that relayed the act may withdraw it.')
  // The record keeps Declined; `by` tells the owner’s refusal from the host’s withdrawal.
  return Result.succeed(setPhase(project, act, { _tag: 'Declined', why: event.input.why, by: actor }, number))
}

const setPhase = (
  project: Project, act: RelayedAct, phase: RelayedAct['phase'], number: Of<typeof EventNumber>,
): Project => ({
  ...project, acts: new Map(project.acts).set(act.key, { ...act, phase, changedIn: number }),
})

export const applyActMove = (
  project: Project, event: ActEvent, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Result.Result<Project, Refusal> =>
  Result.map(applyActMoveRaw(project, event, guidance), (next) =>
    rememberProjectGuidance(next, guidance && guidance.size > 0 ? guidance : guidanceOfProject(project),
      appliedInOfProject(project)))
