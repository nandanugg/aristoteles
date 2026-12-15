import { Schema } from 'effect'
import type { Project } from './records.ts'
import { Answer, QuestionOwner } from './question.ts'
import { PartitionDraft, taskDropDisposition, taskMembership } from './task-tree.ts'
import { FoundField, attemptToDrop, raisedReason, unsettledAttempt } from './task.ts'
import { line } from './lines.ts'
import { Budget } from './direction.ts'
import { guidanceOfProject } from './staff.ts'
import { settingsOf, type ProposalValue } from './proposal.ts'
import {
  Brief, EventNumber, HostWait, Markdown, Name, ProposalKey, QuestionKey, Rationale, RelayedActKey,
  RetryLimit, StaffSessionKey, Summary, TaskKey, TokenCount, type Of,
} from './values.ts'

// Extending a run's budget is the owner's act on a Budget raise: each dimension is
// Unlimited (unchanged) or Limited with max >= 1, and at least one dimension is Limited.
export const addBudgetInput = Schema.Struct({ value: Budget })

// The finite ActMove is one existing line action, with its checked input; Settings opens
// and accepts the Settings draft on the owner's behalf. A relayed act applies at once.
export const ActMove = Schema.Union([
  Schema.TaggedStruct('Answer', { owner: QuestionOwner, key: QuestionKey, answer: Answer }),
  Schema.TaggedStruct('SendBack', { proposal: ProposalKey, why: Rationale }),
  Schema.TaggedStruct('Back', { task: TaskKey, summary: Summary, brief: Brief, why: Rationale }),
  Schema.TaggedStruct('TakeAsIs', { task: TaskKey, why: Rationale }),
  Schema.TaggedStruct('TryAgain', { task: TaskKey }),
  Schema.TaggedStruct('Drop', { task: TaskKey, why: Rationale, found: FoundField }),
  Schema.TaggedStruct('Accept', { proposal: ProposalKey }),
  // The owner's settings change: its values and the owner's reason.
  Schema.TaggedStruct('Settings', { retryLimit: RetryLimit, hostWait: HostWait, why: Rationale }),
  Schema.TaggedStruct('AddBudget', { task: TaskKey, ...addBudgetInput.fields }),
  Schema.TaggedStruct('Remove', { proposal: ProposalKey, why: Rationale }),
  Schema.TaggedStruct('Start', {}),
  Schema.TaggedStruct('Split', { task: TaskKey, partition: PartitionDraft }),
  Schema.TaggedStruct('Usage', { session: StaffSessionKey, tokens: TokenCount }),
  Schema.TaggedStruct('Activation', { step: Schema.Literals(['Resume', 'Relaunch', 'Rollback']) }),
])
export type ActMove = Of<typeof ActMove>

export const ActPhase = Schema.TaggedStruct('Applied', { in: EventNumber })
export type ActPhase = Of<typeof ActPhase>

export const RelayedAct = Schema.Struct({
  key: RelayedActKey,
  move: ActMove,
  words: Markdown,
  relayedBy: StaffSessionKey,
  askedIn: EventNumber,
  phase: ActPhase,
  changedIn: EventNumber,
})
export type RelayedAct = Of<typeof RelayedAct>

const relayed = Schema.Struct({ words: Markdown, move: ActMove })
export const RelayedActDraft = Schema.Struct({ key: RelayedActKey, ...relayed.fields })
export type RelayedActDraft = Of<typeof RelayedActDraft>

// One act line: the host relays the owner's words, and the act applies on relay.
export const actLine = line({
  null: { from: Schema.Null, owes: 'Host', moves: {
    relay: { to: ['Applied'], input: relayed, submission: { move: 'relay', input: relayed } },
  } },
  Applied: { from: Schema.Literal('Applied'), owes: 'None', moves: {} },
})

export const moveTask = (move: ActMove) => {
  switch (move._tag) {
    case 'Back': case 'TakeAsIs': case 'TryAgain': case 'Drop': case 'Split': case 'AddBudget': return move.task
    case 'Answer': case 'SendBack': case 'Accept': case 'Settings': case 'Remove': case 'Start':
    case 'Usage': case 'Activation':
      return undefined
    default: {
      const _: never = move
      return _
    }
  }
}

const questionOf = (project: Project, move: Extract<ActMove, { _tag: 'Answer' }>) => {
  switch (move.owner._tag) {
    case 'Project': return project.questions.get(move.key)
    case 'Task': return project.tasks.get(move.owner.key)?.questions.get(move.key)
    case 'Proposal': return project.proposals.get(move.owner.key)?.questions.get(move.key)
  }
}
const proposalOf = (project: Project, move: Extract<ActMove, { _tag: 'SendBack' | 'Accept' | 'Remove' }>) =>
  project.proposals.get(move.proposal)

// The move's latest change, the basis the relay is checked against.
export const moveChangedIn = (project: Project, move: ActMove): Of<typeof EventNumber> | undefined => {
  switch (move._tag) {
    case 'Answer': return questionOf(project, move)?.changedIn
    case 'SendBack': case 'Accept': case 'Remove': return proposalOf(project, move)?.changedIn
    case 'Back': case 'TakeAsIs': case 'TryAgain': case 'Drop': case 'Split': case 'AddBudget':
      return project.tasks.get(move.task)?.changedIn
    case 'Usage': return project.sessions.get(move.session)?.changedIn
    case 'Start': case 'Settings': case 'Activation': return project.changedIn
    default: {
      const _: never = move
      return _
    }
  }
}

// The single link from a move event back to its act. Only a stored Applied act
// whose exact move event this is can widen an authority branch.
export const relayedMove = (
  project: Project, number: Of<typeof EventNumber>, tag: ActMove['_tag'],
): RelayedAct | undefined =>
  [...project.acts.values()].find((act) => act.phase._tag === 'Applied' && act.phase.in === number &&
    act.move._tag === tag)

// The finite move's own subject and phase constraints. The move's ordinary
// guard still decides feasibility.
export const moveProblem = (
  project: Project, move: ActMove, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue> = guidanceOfProject(project),
): Of<typeof Rationale> | undefined => {
  const invalid = (why: string) => Rationale.make(why)
  switch (move._tag) {
    case 'Answer': {
      const question = questionOf(project, move)
      if (!question) return invalid('The question does not exist.')
      if (question.to._tag !== 'Human') return invalid('Only a question addressed to the owner can be answered by relay.')
      if (question.state._tag !== 'Open') return invalid(`The question is ${question.state._tag}; only an open question can be answered.`)
      return undefined
    }
    case 'SendBack': {
      const proposal = proposalOf(project, move)
      if (!proposal) return invalid('The proposal does not exist.')
      if (proposal.phase._tag !== 'WaitingForOwner')
        return invalid(`The proposal is ${proposal.phase._tag}; only a proposal waiting for the owner can be sent back.`)
      return undefined
    }
    case 'Remove': {
      const proposal = proposalOf(project, move)
      if (!proposal) return invalid('The proposal does not exist.')
      if (proposal.phase._tag === 'WaitingForOwner') return undefined
      // The owner may discard a staff's unsubmitted Settings draft.
      if (proposal.phase._tag === 'Drafting' && proposal.subject.value._tag === 'Settings') return undefined
      return invalid(`The proposal is ${proposal.phase._tag}; only a proposal waiting for the owner or a Settings draft can be removed.`)
    }
    case 'Accept': {
      const proposal = proposalOf(project, move)
      if (!proposal) return invalid('The proposal does not exist.')
      // B26: the owner's yes covers a task fix, a project-wide direction, staffing, a
      // responsibility edit and a new role. A contract is a task promise, not an owner act.
      if (proposal.subject.value._tag === 'Contract')
        return invalid('A relayed accept applies only to guidance, staffing, a responsibility or a role.')
      if (project.phase._tag === 'Onboarding' && proposal.subject._tag === 'Onboarding')
        return invalid('Onboarding drafts are accepted together by Accept and activate.')
      if (proposal.phase._tag !== 'WaitingForOwner')
        return invalid(`The proposal is ${proposal.phase._tag}; only a proposal waiting for the owner can be accepted.`)
      return undefined
    }
    case 'Start': {
      if (project.phase._tag !== 'Onboarding')
        return invalid('A relayed start applies only during onboarding.')
      const onboarding = [...project.proposals.values()].filter((proposal) => proposal.subject._tag === 'Onboarding')
      if (onboarding.some(({ phase }) => phase._tag === 'Drafting' || phase._tag === 'Reviewing'))
        return invalid('Every onboarding draft must be submitted before activation.')
      if (onboarding.some(({ questions }) => [...questions.values()].some((question) => question.state._tag === 'Open')))
        return invalid('Answer the onboarding questions before activation.')
      const live = onboarding.filter(({ phase }) => phase._tag !== 'Removed')
      if (!live.some(({ subject }) => subject.value._tag === 'Direction'))
        return invalid('Draft a direction before activation.')
      return undefined
    }
    case 'Settings': {
      if (project.phase._tag !== 'Started')
        return invalid('A relayed settings change applies only after activation.')
      const current = settingsOf(project, guidance)
      if (current.retryLimit === move.retryLimit && current.hostWait === move.hostWait)
        return invalid('Change at least one setting.')
      return undefined
    }
    case 'Drop': {
      const task = project.tasks.get(move.task)
      if (!task) return invalid('The task does not exist.')
      // A dropped task whose started attempt was never observed still accepts the sender's
      // settle move; it is the same drop, not a second one (B24/B26).
      const settling = taskMembership(project, task) === 'Current' &&
        task.phase._tag === 'Dropped' && unsettledAttempt(task) !== undefined
      // The settle reports the finding under the drop's recorded reason; the fold refuses a
      // fresh reason, so the relay must refuse it before it asks the owner.
      if (settling && task.phase._tag === 'Dropped' && move.why !== task.phase.why)
        return invalid('Report the finding under the task’s recorded drop reason.')
      const disposition = settling ? 'Immediate' : taskDropDisposition(project, task)
      if (disposition === 'Unavailable')
        return invalid(`The task is ${task.phase._tag}; it cannot be dropped from its current state.`)
      // A request asks the assigned staff to stop; its finding arrives with `stopped`.
      const observation = settling ? unsettledAttempt(task) : attemptToDrop(project, task)
      if (disposition === 'Immediate' && observation !== undefined &&
          move.found._tag === 'None')
        return invalid('Report what the active attempt found before dropping it.')
      return undefined
    }
    case 'AddBudget': {
      const task = project.tasks.get(move.task)
      if (!task) return invalid('The task does not exist.')
      if (task.phase._tag === 'Sent' || task.phase._tag === 'Working' ||
          task.phase._tag === 'Split' || task.phase._tag === 'Raised') return undefined
      return invalid(`The task is ${task.phase._tag}; add budget only to a sent, working, split or raised run root.`)
    }
    case 'Split': {
      const task = project.tasks.get(move.task)
      if (!task) return invalid('The task does not exist.')
      if (task.phase._tag === 'Sent' || task.phase._tag === 'Split') return undefined
      if (task.phase._tag === 'Raised' && (raisedReason(task.phase) === 'TooBig' || raisedReason(task.phase) === 'WrongTask'))
        return undefined
      return invalid(task.phase._tag === 'Raised'
        ? `The task is raised for ${raisedReason(task.phase)}; only TooBig or WrongTask can be split.`
        : `The task is ${task.phase._tag}; only a sent, split, or raised TooBig or WrongTask task can be split.`)
    }
    case 'Usage': {
      const session = project.sessions.get(move.session)
      if (!session) return invalid('That session does not exist.')
      if (session._tag !== 'Paused' && session._tag !== 'Ended')
        return invalid('Usage is recorded only for a Paused or Ended session.')
      return undefined
    }
    case 'Activation': {
      if (project.phase._tag === 'Onboarding')
        return invalid('Activation has not started yet.')
      if (move.step === 'Rollback' && project.phase._tag === 'Started')
        return invalid('Activation already finished; rollback is only available during activation.')
      return undefined
    }
    case 'Back': case 'TakeAsIs': case 'TryAgain':
      return undefined
    default: {
      const _: never = move
      return _
    }
  }
}
