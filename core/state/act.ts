import { Result } from 'effect'
import {
  hostSession, openAskFor, relayedRisk, moveChangedIn, moveProblem, EventNumber, Rationale, refuse,
  type Of, type Project, type ActEvent, type Refusal, type RelayedAct,
} from '../schema/project.ts'

const wrongMove = (why = 'That move does not follow the act’s phase.') =>
  Result.fail(refuse('WrongMove', Rationale.make(why)))
const wrongActor = (why = 'Only the bound host may relay, and only the owner may accept or decline.') =>
  Result.fail(refuse('WrongActor', Rationale.make(why)))
const stale = (why = 'The act or its move changed after it was read.') =>
  Result.fail(refuse('Stale', Rationale.make(why)))
const invalid = (why: string) => Result.fail(refuse('InvalidInput', Rationale.make(why)))

const relaying = (
  project: Project, event: Extract<ActEvent, { from: null }>,
): Result.Result<RelayedAct, Refusal> => {
  const { key, actor, number, read, input } = event
  // The live host relays during onboarding as well as active work; the bound host session is the
  // active-work authority, so the onboarding case reads the host session and the phase directly.
  if (actor._tag !== 'Session') return wrongActor('The relay must come from the project’s live host session.')
  const host = hostSession(project)
  const phase = project.phase._tag
  if (host?._tag !== 'Live' || host.key !== actor.key ||
      (phase !== 'Onboarding' && phase !== 'Active' && phase !== 'Started'))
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
  return Result.succeed({
    key, move, words, risk, relayedBy: actor.key, askedIn: number,
    phase: risk._tag === 'Direct' ? { _tag: 'Applied', in: EventNumber.make(number + 1) } : { _tag: 'Asked' },
    changedIn: number,
  })
}

// A stored act changes only through its own line and an exact addressed basis.
export const applyActMove = (project: Project, event: ActEvent): Result.Result<Project, Refusal> => {
  if (event.from === null)
    return Result.map(relaying(project, event), (act) => ({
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
