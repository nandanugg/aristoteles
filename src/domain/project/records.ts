import { Schema } from 'effect'
import { ProjectPhase } from './activation.ts'
import { Proposal, StaffingAccepted, staffing } from './proposal.ts'
import { Human, Roles, StaffSession } from './staff.ts'
import {
  EventNumber, recordsByKey,
  ProposalKey, QuestionKey, ReadPosition, StaffSessionKey,
  TaskKey, type Of,
} from './values.ts'
import { CompletedResult, Task } from './task.ts'
import { Question } from './question.ts'

const Completion = Schema.Struct({ task: TaskKey, ...CompletedResult.fields })
const completions = Schema.Array(Completion).check(Schema.makeFilter((entries) =>
  entries.every(({ doneIn }, index) => index === 0 || entries[index - 1]!.doneIn < doneIn)))
const ReviewQueueEntry = Schema.Struct({ task: TaskKey, queuedIn: EventNumber })

export const Project = Schema.Struct({
  owner: Human,
  roles: Roles,
  openedIn: EventNumber,
  staffing: Schema.Union([staffing, StaffingAccepted]), proposals: recordsByKey(Proposal, ProposalKey),
  sessions: recordsByKey(StaffSession, StaffSessionKey), tasks: recordsByKey(Task, TaskKey), questions: recordsByKey(Question, QuestionKey), phase: ProjectPhase,
  completions, reviewQueue: Schema.Array(ReviewQueueEntry), changedIn: EventNumber, read: ReadPosition,
})
export type Project = Of<typeof Project>
export const Projection = Schema.NullOr(Project)
export type Projection = Of<typeof Projection>
