import { Result } from 'effect'
import {
  boundHostSession, openAskFor, relayedRisk, targetBucket, targetChangedIn, targetProblem, EventNumber, Rationale, refuse,
  type Of, type Project, type ActEvent, type Refusal, type RelayedAct,
} from '../schema/project.ts'

const wrongMove = (why = 'That move does not follow the act’s phase.') =>
  Result.fail(refuse('WrongMove', Rationale.make(why)))
const wrongActor = (why = 'Only the bound host may relay, and only the owner may accept or decline.') =>
  Result.fail(refuse('WrongActor', Rationale.make(why)))
const stale = (why = 'The act or its target changed after it was read.') =>
  Result.fail(refuse('Stale', Rationale.make(why)))
const invalid = (why: string) => Result.fail(refuse('InvalidInput', Rationale.make(why)))

const relaying = (
  project: Project, event: Extract<ActEvent, { from: null }>,
): Result.Result<RelayedAct, Refusal> => {
  const { key, actor, number, read, input } = event
  if (actor._tag !== 'Session' || boundHostSession(project)?.key !== actor.key)
    return wrongActor('The relay must come from the project’s bound host session.')
  if (project.acts.has(key)) return stale('That act key is already recorded.')
  const { words, target } = input
  // B24: the bucket decides the destination and its risk. The checked shape already refuses a
  // judgement on any other target, so only a hand-built event can reach this guard.
  const judged = input.risk
  if (targetBucket(target) !== 'Judged' && judged !== undefined)
    return invalid('Only the judged split target takes a risk judgement; every other target’s destination follows its bucket.')
  const risk = relayedRisk(target, judged)
  if (!risk) return invalid('Judge whether the split applies at once or waits for the owner’s yes.')
  const problem = targetProblem(project, target)
  if (problem) return invalid(problem)
  const changed = targetChangedIn(project, target)
  if (changed === undefined) return wrongMove('The target record does not exist.')
  if (changed > read) return stale('The target changed before the host read it.')
  const existing = openAskFor(project, target)
  if (existing) return wrongMove('An ask for that exact target is already open as ' + existing.key + '.')
  return Result.succeed({
    key, target, words, risk, relayedBy: actor.key, askedIn: number,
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
    const changed = targetChangedIn(project, act.target)
    if (changed === undefined) return stale('The act’s target no longer exists.')
    if (changed > act.askedIn) return stale('The target changed after the ask; relay the owner’s fresh words.')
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
