// A role removed by an accepted change enters removed; work already there may finish
// or move; a new send to a removed role is refused.
//
// The model accepts and staffs a new role, sends it work, removes the role while that
// work runs, then finishes or moves the work and tries a new send. The mutant drops
// the send guard, so the send succeeds and Safety fails.
module removedRoleNoSendCase {
  const refuseRemovedSend: bool
  type Role = Host | Pipeline | NewRole
  var state: {
    roles: Set[Role], removed: Set[Role], covered: Set[Role],
    work: bool, finished: bool, moved: bool,
    refusedSend: bool, sentRemoved: bool, lastRole: Role,
  }
  action init = state' = {
    roles: Set(Host, Pipeline), removed: Set(), covered: Set(Host, Pipeline),
    work: false, finished: false, moved: false,
    refusedSend: false, sentRemoved: false, lastRole: Host,
  }
  // The owner accepts a new work role; a staffing change covers it.
  action acceptRole = all {
    not(state.roles.contains(NewRole)), not(state.removed.contains(NewRole)),
    state' = { ...state, roles: state.roles.union(Set(NewRole)) }
  }
  action staff = all {
    state.roles.contains(NewRole), not(state.covered.contains(NewRole)),
    state' = { ...state, covered: state.covered.union(Set(NewRole)) }
  }
  // Existing work is sent to the new role before its removal.
  action sendExisting = all {
    state.roles.contains(NewRole), state.covered.contains(NewRole),
    not(state.work), not(state.finished), not(state.moved),
    state' = { ...state, work: true, lastRole: NewRole }
  }
  // An accepted removal moves the role to removed while its work is still there.
  action removeRole = all {
    state.roles.contains(NewRole), state.work, not(state.removed.contains(NewRole)),
    state' = { ...state,
      roles: state.roles.exclude(Set(NewRole)), removed: state.removed.union(Set(NewRole)),
    }
  }
  // Work at the removed role may finish or be moved.
  action finishOrMove = all {
    state.removed.contains(NewRole), state.work,
    any {
      state' = { ...state, work: false, finished: true },
      state' = { ...state, work: false, moved: true },
    }
  }
  // A new task is sent to an active or removed role.
  action send = {
    nondet role = state.roles.union(state.removed).oneOf()
    all {
      if (not(state.removed.contains(role))) state' = { ...state, lastRole: role }
      else if (refuseRemovedSend) state' = { ...state, lastRole: role, refusedSend: true }
      else state' = { ...state, lastRole: role, sentRemoved: true }
    }
  }
  action step = any { acceptRole, staff, sendExisting, removeRole, finishOrMove, send, state' = state }
  // A removed role is out of the active set and never takes a new send.
  val Safety = not(state.sentRemoved) and state.removed.intersect(state.roles) == Set()
  // The removed role's existing work finished and a new send was refused.
  val Success = state.removed.contains(NewRole) and state.finished and state.refusedSend and not(state.sentRemoved)
  // The removed role's existing work moved and a new send was refused.
  val Fault = state.removed.contains(NewRole) and state.moved and state.refusedSend and not(state.sentRemoved)
}
module removedRoleNoSend { import removedRoleNoSendCase(refuseRemovedSend = true).* from "./removedRoleNoSend" }
module removedRoleNoSendMutant { import removedRoleNoSendCase(refuseRemovedSend = false).* from "./removedRoleNoSend" }
