import { Schema } from 'effect'
import { ProjectPhase } from './activation.ts'
import { Proposal, staffing } from './proposal.ts'
import { Owner, Roles, StaffSession } from './staff.ts'
import { Picked, versionKey } from './version.ts'
import {
  EventNumber, recordsByKey,
  ProposalKey, QuestionKey, ReadPosition, RelayedActKey, StaffSessionKey,
  TaskKey, type Of,
} from './values.ts'
import { Task } from './task.ts'
import { RelayedAct } from './act.ts'
import { Question } from './question.ts'

// The shared guidance versions this project follows. The pick is a project field; the value
// it names is read from the fold's snapshot of the shared store, never copied here.
const Picks = Schema.Array(Picked).check(
  Schema.makeFilter((picks) => new Set(picks.map(versionKey)).size === picks.length),
)

export const Project = Schema.Struct({
  owner: Owner,
  roles: Roles,
  openedIn: EventNumber,
  staffing: staffing,
  picks: Picks,
  proposals: recordsByKey(Proposal, ProposalKey),
  sessions: recordsByKey(StaffSession, StaffSessionKey), tasks: recordsByKey(Task, TaskKey),
  questions: recordsByKey(Question, QuestionKey), acts: recordsByKey(RelayedAct, RelayedActKey), phase: ProjectPhase,
  changedIn: EventNumber, read: ReadPosition,
})

export type Project = Of<typeof Project>
export const Projection = Schema.NullOr(Project)
export type Projection = Project | null
