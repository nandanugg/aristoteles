// A work role exists only through opening or an accepted Role proposal, and a task is
// never sent to a role no staff serves.
//
// The model opens with Host and Pipeline, adds a new role by acceptance, covers it
// by a staffing change, and then sends it work. Faults modelled: a human adding the
// role without review, and a task reaching the uncovered role. Each mutant drops its
// one guard, so the bad attempt succeeds.
module roleAdditionCase {
  const acceptOnly: bool
  const coverBeforeSend: bool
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
    refusedSend: bool,
  }

  action init = {
    state' = {
      roles: Set(Host, Pipeline), covered: Set(Host, Pipeline),
      added: false, staffed: false, sentNew: false, lastRole: Host,
      badAdd: false, badSend: false, refusedSend: false,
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

  action step = any { acceptRole, addWithoutAccept, staff, send, state' = state }

  // Every role came from opening or an acceptance, and every task went to a served role.
  val Safety = all {
    ((state.roles == Set(Host, Pipeline) and not(state.added)) or
      (state.roles == Set(Host, Pipeline, NewRole) and state.added)),
    state.covered.subseteq(state.roles),
    not(state.badAdd), not(state.badSend),
  }

  // The added role was staffed and received work.
  val Success =
    state.added and state.staffed and state.sentNew and
    not(state.badAdd) and not(state.badSend)

  // The uncovered send was refused while the proper flow ran.
  val Fault =
    state.added and state.staffed and state.sentNew and
    state.refusedSend and
    not(state.badAdd) and not(state.badSend)
}
module roleAddition { import roleAdditionCase(acceptOnly = true, coverBeforeSend = true).* from "./roleAddition" }
module roleAdditionMutant { import roleAdditionCase(acceptOnly = false, coverBeforeSend = true).* from "./roleAddition" }
