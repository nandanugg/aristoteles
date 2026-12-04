import { Schema } from 'effect'
import type { Project } from './records.ts'
import { Answer, QuestionOwner } from './question.ts'
import { PartitionDraft, taskDropDisposition, taskMembership } from './task-tree.ts'
import { FoundField, attemptToDrop, raisedReason, unsettledAttempt } from './task.ts'
import { line } from './lines.ts'
import {
  EventNumber, Goal, Markdown, ProposalKey, QuestionKey, Rationale, RelayedActKey,
  StaffSessionKey, StoredActor, TaskKey, type Of,
} from './values.ts'

export const Risk = Schema.Union([
  Schema.TaggedStruct('Direct', {}),
  Schema.TaggedStruct('Risky', { why: Rationale }),
])
export type Risk = Of<typeof Risk>

// The finite target is exactly one existing line move, with its checked input. Only the
// judged split target carries the host's risk judgement; every other target's destination
// and risk follow its bucket (B24).
export const ActTarget = Schema.Union([
  Schema.TaggedStruct('Answer', { owner: QuestionOwner, key: QuestionKey, answer: Answer }),
  Schema.TaggedStruct('SendBack', { proposal: ProposalKey, why: Rationale }),
  Schema.TaggedStruct('Back', { task: TaskKey, goal: Goal, why: Rationale }),
  Schema.TaggedStruct('TakeAsIs', { task: TaskKey, why: Rationale }),
  Schema.TaggedStruct('TryAgain', { task: TaskKey }),
  Schema.TaggedStruct('Start', {}),
  Schema.TaggedStruct('End', {}),
  Schema.TaggedStruct('Drop', { task: TaskKey, why: Rationale, found: FoundField }),
  Schema.TaggedStruct('Accept', { proposal: ProposalKey }),
  Schema.TaggedStruct('Split', { task: TaskKey, partition: PartitionDraft, risk: Risk }),
])
export type ActTarget = Of<typeof ActTarget>

export const ActPhase = Schema.Union([
  Schema.TaggedStruct('Asked', {}),
  Schema.TaggedStruct('Applied', { in: EventNumber }),
  // `by` keeps the owner's decline distinct from the host's withdrawal of its own ask.
  Schema.TaggedStruct('Declined', { why: Rationale, by: StoredActor }),
])
export type ActPhase = Of<typeof ActPhase>

export const RelayedAct = Schema.Struct({
  key: RelayedActKey,
  target: ActTarget,
  words: Markdown,
  relayedBy: StaffSessionKey,
  askedIn: EventNumber,
  phase: ActPhase,
  changedIn: EventNumber,
})
export type RelayedAct = Of<typeof RelayedAct>

const empty = Schema.Record(Schema.String, Schema.Never)
const relayed = Schema.Struct({ words: Markdown, target: ActTarget })
export const RelayedActDraft = Schema.Struct({ key: RelayedActKey, ...relayed.fields })
export type RelayedActDraft = Of<typeof RelayedActDraft>
const why = Schema.Struct({ why: Rationale })

// One act line: the host relays the owner's words, and a wide act waits for the owner.
export const actLine = line({
  null: { from: Schema.Null, owes: 'Host', moves: {
    relay: { to: ['Asked', 'Applied'], input: relayed, submission: { move: 'relay', input: relayed } },
  } },
  Asked: { from: Schema.Literal('Asked'), owes: 'Owner', moves: {
    accept: { to: ['Applied'], input: empty, submission: { move: 'accept', input: empty } },
    decline: { to: ['Declined'], input: why, submission: { move: 'decline', input: why } },
    withdraw: { to: ['Declined'], input: why, owes: 'Host', submission: { move: 'withdraw', input: why } },
  } },
  Applied: { from: Schema.Literal('Applied'), owes: 'None', moves: {} },
  Declined: { from: Schema.Literal('Declined'), owes: 'None', moves: {} },
})

export type Bucket = 'Direct' | 'Ask' | 'Judged'
export const targetBucket = (target: ActTarget): Bucket => {
  switch (target._tag) {
    case 'Answer': case 'SendBack': case 'Back': case 'TakeAsIs': case 'TryAgain': case 'Start':
      return 'Direct'
    case 'End': case 'Drop': case 'Accept': return 'Ask'
    case 'Split': return 'Judged'
  }
}

const askedWhy = Rationale.make('This target waits for the owner’s yes.')

// The destination and its risk follow the target's ruling-5 bucket, never the host. Only the
// judged split target carries the host's own risk judgement, so it is part of that target.
export const relayedRisk = (target: ActTarget): Risk => {
  switch (targetBucket(target)) {
    case 'Direct': return { _tag: 'Direct' }
    case 'Ask': return { _tag: 'Risky', why: askedWhy }
    case 'Judged': return target._tag === 'Split' ? target.risk : { _tag: 'Direct' }
  }
}

export const targetTask = (target: ActTarget) => {
  switch (target._tag) {
    case 'Back': case 'TakeAsIs': case 'TryAgain': case 'Drop': case 'Split': return target.task
    default: return undefined
  }
}

const questionOf = (project: Project, target: Extract<ActTarget, { _tag: 'Answer' }>) => {
  switch (target.owner._tag) {
    case 'Project': return project.questions.get(target.key)
    case 'Task': return project.tasks.get(target.owner.key)?.questions.get(target.key)
    case 'Proposal': return project.proposals.get(target.owner.key)?.questions.get(target.key)
  }
}
const proposalOf = (project: Project, target: Extract<ActTarget, { _tag: 'SendBack' | 'Accept' }>) =>
  project.proposals.get(target.proposal)

// The target's latest change, the basis the relay and the yes are checked against.
export const targetChangedIn = (project: Project, target: ActTarget): Of<typeof EventNumber> | undefined => {
  switch (target._tag) {
    case 'Answer': return questionOf(project, target)?.changedIn
    case 'SendBack': case 'Accept': return proposalOf(project, target)?.changedIn
    case 'Back': case 'TakeAsIs': case 'TryAgain': case 'Drop': case 'Split':
      return project.tasks.get(target.task)?.changedIn
    case 'Start': case 'End': return project.changedIn
  }
}

const sameTarget = Schema.toEquivalence(ActTarget)

export const openAskFor = (project: Project, target: ActTarget): RelayedAct | undefined =>
  [...project.acts.values()].find((act) => act.phase._tag === 'Asked' && sameTarget(act.target, target))

// The single link from a target event back to its act. Only a stored Applied act
// whose exact target event this is can widen an authority branch.
export const relayedTarget = (
  project: Project, number: Of<typeof EventNumber>, tag: ActTarget['_tag'],
): RelayedAct | undefined =>
  [...project.acts.values()].find((act) => act.phase._tag === 'Applied' && act.phase.in === number &&
    act.target._tag === tag)

// The finite target's own subject and phase constraints. The target's ordinary
// guard still decides feasibility.
export const targetProblem = (project: Project, target: ActTarget): Of<typeof Rationale> | undefined => {
  const invalid = (why: string) => Rationale.make(why)
  switch (target._tag) {
    case 'Answer': {
      const question = questionOf(project, target)
      if (!question) return invalid('The question does not exist.')
      if (question.to._tag !== 'Human') return invalid('Only a question addressed to the owner can be answered by relay.')
      if (question.state._tag !== 'Open') return invalid(`The question is ${question.state._tag}; only an open question can be answered.`)
      return undefined
    }
    case 'SendBack': {
      const proposal = proposalOf(project, target)
      if (!proposal) return invalid('The proposal does not exist.')
      if (proposal.subject._tag !== 'Fix') return invalid('A relayed send back applies only to a fix proposal.')
      if (proposal.phase._tag !== 'WaitingForOwner')
        return invalid(`The proposal is ${proposal.phase._tag}; only a proposal waiting for the owner can be sent back.`)
      return undefined
    }
    case 'Accept': {
      const proposal = proposalOf(project, target)
      if (!proposal) return invalid('The proposal does not exist.')
      // B26: the owner's yes covers a task fix, a project-wide direction, staffing, a
      // responsibility edit and a new role. A contract is a task promise, not an owner act.
      if (proposal.subject.value._tag === 'Contract')
        return invalid('A relayed accept applies only to guidance, staffing, a responsibility or a role.')
      if (proposal.phase._tag !== 'WaitingForOwner')
        return invalid(`The proposal is ${proposal.phase._tag}; only a proposal waiting for the owner can be accepted.`)
      return undefined
    }
    case 'End':
      return project.phase._tag === 'Active' || project.phase._tag === 'Started'
        ? undefined : invalid(`The project is ${project.phase._tag}; only active work can end.`)
    case 'Drop': {
      const task = project.tasks.get(target.task)
      if (!task) return invalid('The task does not exist.')
      // A dropped task whose started attempt was never observed still accepts the sender's
      // settle move; it is the same drop, not a second one (B24/B26).
      const settling = taskMembership(project, task) === 'Current' &&
        task.phase._tag === 'Dropped' && unsettledAttempt(task) !== undefined
      // The settle reports the finding under the drop's recorded reason; the fold refuses a
      // fresh reason, so the relay must refuse it before it asks the owner.
      if (settling && task.phase._tag === 'Dropped' && target.why !== task.phase.why)
        return invalid('Report the finding under the task’s recorded drop reason.')
      const disposition = settling ? 'Immediate' : taskDropDisposition(project, task)
      if (disposition === 'Unavailable')
        return invalid(`The task is ${task.phase._tag}; it cannot be dropped from its current state.`)
      // A request asks the assigned staff to stop; its finding arrives with `stopped`.
      const observation = settling ? unsettledAttempt(task) : attemptToDrop(project, task)
      if (disposition === 'Immediate' && observation !== undefined &&
          target.found._tag === 'None')
        return invalid('Report what the active attempt found before dropping it.')
      return undefined
    }
    case 'Split': {
      const task = project.tasks.get(target.task)
      if (!task) return invalid('The task does not exist.')
      if (task.phase._tag === 'Sent' || task.phase._tag === 'Split') return undefined
      if (task.phase._tag === 'Raised' && (raisedReason(task.phase) === 'TooBig' || raisedReason(task.phase) === 'WrongTask'))
        return undefined
      return invalid(task.phase._tag === 'Raised'
        ? `The task is raised for ${raisedReason(task.phase)}; only TooBig or WrongTask can be split.`
        : `The task is ${task.phase._tag}; only a sent, split, or raised TooBig or WrongTask task can be split.`)
    }
    default: return undefined
  }
}
