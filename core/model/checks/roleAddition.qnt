// A work role exists only through opening or an accepted Role proposal; a task is
// never sent to a role no staff serves; and a role is never removed.
//
// The model opens with Host and Pipeline, adds a new role by acceptance, covers it
// by a staffing change, and then sends it work. Faults modelled: a human adding the
// role without review, a task reaching the uncovered role, and a human deleting a
// role. The mutant drops the one guard, so each bad attempt succeeds.
module roleAdditionCase {
  const acceptOnly: bool
  const coverBeforeSend: bool
  const neverRemove: bool
  type Role = Host | Pipeline | NewRole

  var state: {
    roles: Set[Role],
    covered: Set[Role],
    added: bool,
    staffed: bool,
    sentNew: bool,
    lastRole: Role,
    badAdd: bool,
    badSend: bool,
    badRemove: bool,
    refusedSend: bool,
    refusedRemove: bool,
  }

  action init = {
    state' = {
      roles: Set(Host, Pipeline), covered: Set(Host, Pipeline),
      added: false, staffed: false, sentNew: false, lastRole: Host,
      badAdd: false, badSend: false, badRemove: false,
      refusedSend: false, refusedRemove: false,
    }
  }

  // The owner accepts the reviewed Role proposal.
  action acceptRole = all {
    not(state.added),
    state' = { ...state, roles: state.roles.union(Set(NewRole)), added: true }
  }

  // A human adds the role without its review; only the mutant allows it.
  action addWithoutAccept = all {
    not(acceptOnly), not(state.added),
    state' = { ...state, roles: state.roles.union(Set(NewRole)), added: true, badAdd: true }
  }

  // A staffing change covers every role, including the new one.
  action staff = all {
    state.added, not(state.staffed),
    state' = { ...state, covered: state.covered.union(Set(NewRole)), staffed: true }
  }

  // A task is sent to one existing role.
  action send = {
    nondet role = state.roles.oneOf()
    all {
      if (state.covered.contains(role))
        state' = { ...state, lastRole: role, sentNew: state.sentNew or role == NewRole }
      else if (coverBeforeSend)
        state' = { ...state, lastRole: role, refusedSend: true }
      else
        state' = { ...state, lastRole: role, badSend: true }
    }
  }

  // A human tries to delete a role.
  action remove = {
    nondet role = state.roles.oneOf()
    all {
      if (neverRemove) state' = { ...state, lastRole: role, refusedRemove: true }
      else state' = { ...state, lastRole: role, roles: state.roles.exclude(Set(role)), badRemove: true }
    }
  }

  action step = any { acceptRole, addWithoutAccept, staff, send, remove, state' = state }

  // Every role came from opening or an acceptance, every task went to a served
  // role, and no role was deleted.
  val Safety = all {
    ((state.roles == Set(Host, Pipeline) and not(state.added)) or
      (state.roles == Set(Host, Pipeline, NewRole) and state.added)),
    state.covered.subseteq(state.roles),
    not(state.badAdd), not(state.badSend), not(state.badRemove),
  }

  // The added role was staffed and received work.
  val Success =
    state.added and state.staffed and state.sentNew and
    not(state.badAdd) and not(state.badSend) and not(state.badRemove)

  // The uncovered send and the deletion were refused while the proper flow ran.
  val Fault =
    state.added and state.staffed and state.sentNew and
    state.refusedSend and state.refusedRemove and
    not(state.badAdd) and not(state.badSend) and not(state.badRemove)
}
module roleAddition { import roleAdditionCase(acceptOnly = true, coverBeforeSend = true, neverRemove = true).* from "./roleAddition" }
module roleAdditionMutant { import roleAdditionCase(acceptOnly = false, coverBeforeSend = true, neverRemove = true).* from "./roleAddition" }
