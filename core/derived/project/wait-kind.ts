import { raisedReason, type Task } from '../../schema/project.ts'
import type { OwnerWait } from './owner-waits.ts'

// The owner-wait badge is the page's grouping of the engine's due steps. A raised task is a
// guidance problem when the fault is in a rule, a contract, a task brief or the app the
// guidance describes; a staff failure, an interference or a result the owner rejected is a
// system problem. The pipeline's own assessment decides when it has one.
export type WaitKind = 'System' | 'Guidance' | 'Owner' | 'Relay' | 'Question' | 'Proposal' | 'Activation' | 'End'

const taskKind = (task: Task, duty: OwnerWait['for']): WaitKind => {
  if (duty === 'Review') return 'Owner'
  if (task.phase._tag === 'Raised') {
    if (task.phase.fix._tag === 'Assessed')
      return task.phase.fix.assessment.missed === 'Staff' ? 'System' : 'Guidance'
    switch (raisedReason(task.phase)) {
      case 'NoRule': case 'Misses': case 'ContractWrong': case 'TooBig': case 'WrongTask': return 'Guidance'
      case 'Tries': case 'Interference': case 'RejectedByHuman': case 'Budget': return 'System'
    }
  }
  switch (duty) {
    case 'Assess':
    case 'DraftFix':
    case 'TryAgain': return 'Guidance'
    default: return 'System'
  }
}

export const waitKind = (wait: OwnerWait): WaitKind => {
  switch (wait.subject._tag) {
    case 'Project': return 'Activation'
    case 'Act': return wait.subject.act.move._tag === 'End' ? 'End' : 'Relay'
    case 'Question': return 'Question'
    case 'Proposal': return 'Proposal'
    case 'Task': return taskKind(wait.subject.task, wait.for)
  }
}
