// Who must act on a raised task: the one derived answer P20 labels, over the existing Human
// and Role tags. Nothing here is stored; the task's phase, cause, fix state, pending proposals
// and sender are the engine's own facts. Human is the owner ("Waits for you"); Role names the
// project role ("Waits for <role>").
//
// The rules follow the engine's own duties in priority order:
// 1. A Budget raise belongs to the owner: addBudget, takeAsIs or drop (Owner choice).
// 2. The sender answers TooBig, WrongTask and Interference (back, split or drop). A root task's
//    sender is the owner; a part's sender is the worker role of its parent task.
// 3. A pending Fix or Contract proposal attached to the task (or to the leaf's contract-fix
//    parent) is on the proposal line: WaitingForOwner waits for the owner; Reviewing waits for
//    the fresh proposal reviewer, which runs in the host role; Drafting waits for its drafter
//    (the pipeline for a Fix proposal; for a Contract proposal the parent task's role, or the
//    pipeline when a raised parent allows it and the pipeline proposed it). A Drafting draft
//    returned by the owner first needs the pipeline's fresh assessment (fixDuty Assess).
// 4. A leaf raised ContractWrong on an assessed Guidance miss waits for its parent task's role
//    to replace the parent's contract (contractFixParent).
// 5. The pipeline assesses and drafts a staff-fix cause: fixDuty Assess, DraftFix or TryAgain.
// 6. The owner's own next-step choice (a root sender, a budget cause or a retained result
//    takeAsIs may take) waits for the owner.
// A non-current or non-Raised task, or a raised state the engine gives no actor, returns null.
import {
  actorFor, contractFixParent, fixDuty, hostRole, parentOf, pendingFix, pipelineStaff, raisedReason,
  senderOf, takeAsIsEligibility, taskMembership, taskRole,
  type Human, type Of, type Project, type Proposal, type RoleKey, type ScopeRole, type Task,
} from '../../schema/project.ts'

export type RaisedWaiter =
  | Human
  | Extract<Of<typeof ScopeRole>, { readonly _tag: 'Role' }>

const human = (): RaisedWaiter => ({ _tag: 'Human' })
const role = (key: Of<typeof RoleKey>): RaisedWaiter => ({ _tag: 'Role', key })

// The sender of a root task is the owner; a part's sender is the parent task's worker role.
// senderOf answers Human for a root and the parent role's staff for a part, or undefined when
// no staff serves that role; the parent role still owns the sender move when unresolved.
const senderWaiter = (project: Project, task: Task): RaisedWaiter | null => {
  const sender = senderOf(project, task)
  if (sender?._tag === 'Human') return human()
  const parent = parentOf(project, task.key)
  return parent === undefined ? null : role(taskRole(parent))
}

// The role that drafts a pending proposal. A Fix proposal is always drafted by the pipeline
// (core/state/proposal.ts opens and submits it from the pipeline's session). A Contract
// proposal is written by the parent task's role, or by the pipeline while the parent itself is
// raised (writesContract); resolve the proposer's staff against those two writers.
const drafterWaiter = (project: Project, proposal: Proposal): RaisedWaiter | null => {
  if (proposal.subject._tag === 'Fix') return role(project.roles.pipeline.key)
  if (proposal.subject._tag !== 'Contract') return null
  const parent = project.tasks.get(proposal.subject.parent)
  if (parent === undefined) return null
  const parentRole = taskRole(parent)
  if (parent.phase._tag !== 'Raised') return role(parentRole)
  const proposer = actorFor(project, proposal.proposer)
  return proposer?._tag === 'Staff' && proposer.key === pipelineStaff(project)?.key
    ? role(project.roles.pipeline.key)
    : role(parentRole)
}

export const raisedWaiter = (project: Project, task: Task): RaisedWaiter | null => {
  const phase = task.phase
  if (phase._tag !== 'Raised' || taskMembership(project, task) !== 'Current') return null

  // The engine raises Budget only on a run root; only the owner can addBudget, takeAsIs or
  // send the drop on.
  if (phase.cause._tag === 'Budget') return human()

  const reason = raisedReason(phase)
  if (reason === 'TooBig' || reason === 'WrongTask' || reason === 'Interference')
    return senderWaiter(project, task)

  const duty = fixDuty(project, task)
  const pending = pendingFix(project, task.key)
  if (pending !== undefined) {
    switch (pending.phase._tag) {
      case 'WaitingForOwner': return human()
      // Proposal reviews run in the host role's live session (core/state/proposal.ts).
      case 'Reviewing': return role(hostRole(project).key)
      case 'Drafting':
        // An owner return requires a fresh pipeline assessment before the fix can resubmit.
        if (duty === 'Assess') return role(project.roles.pipeline.key)
        return drafterWaiter(project, pending)
      default: break
    }
  }

  // A leaf's broken promise is fixed by its parent task's role replacing the parent contract.
  const contractParent = contractFixParent(project, task)
  if (contractParent !== undefined) return role(taskRole(contractParent))

  // Assessment, drafting a Fix proposal and automatic retry all belong to the pipeline.
  if (duty !== undefined) return role(project.roles.pipeline.key)

  // The owner's next-step Choose: no pending fix and the sender is Human or takeAsIs is allowed.
  if (takeAsIsEligibility(phase) === 'Allowed' || senderOf(project, task)?._tag === 'Human')
    return human()
  return null
}
