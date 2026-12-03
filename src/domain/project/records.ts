import { Schema } from 'effect'
import { ProjectPhase } from './activation.ts'
import { Proposal, ProjectSettings, StaffingAccepted, staffing } from './proposal.ts'
import { Owner, Roles, StaffSession } from './staff.ts'
import {
  EventNumber, recordsByKey,
  ProposalKey, QuestionKey, ReadPosition, RelayedActKey, StaffSessionKey,
  TaskKey, type Of,
} from './values.ts'
import { Task } from './task.ts'
import { RelayedAct } from './act.ts'
import { Question } from './question.ts'

export const Project = Schema.Struct({
  owner: Owner,
  roles: Roles,
  openedIn: EventNumber,
  staffing: Schema.Union([staffing, StaffingAccepted]), settings: ProjectSettings,
  proposals: recordsByKey(Proposal, ProposalKey),
  sessions: recordsByKey(StaffSession, StaffSessionKey), tasks: recordsByKey(Task, TaskKey),
  questions: recordsByKey(Question, QuestionKey), acts: recordsByKey(RelayedAct, RelayedActKey), phase: ProjectPhase,
  changedIn: EventNumber, read: ReadPosition,
})
export type Project = Of<typeof Project>
export const Projection = Schema.NullOr(Project)
export type Projection = Of<typeof Projection>
