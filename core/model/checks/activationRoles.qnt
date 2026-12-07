// Activation needs every role named by the accepted direction and staffing to be accepted.
//
// The owner accepts roles one at a time and may try activation early: with `admitAccepted` the
// activation step requires `named.subseteq(accepted)`, so an early attempt is refused and does
// not commit. The mutant drops that guard, activates an incomplete set, and so breaks Safety.
module activationRolesCase {
  const admitAccepted: bool
  var state: {
    named: Set[int], accepted: Set[int], active: bool, refused: bool, early: bool,
  }
  action init = state' = {
    named: Set(1, 2, 3), accepted: Set(1), active: false, refused: false, early: false,
  }
  action acceptRole = {
    nondet role = state.named.exclude(state.accepted).oneOf()
    all {
      not(state.active), state.accepted != state.named,
      state' = { ...state, accepted: state.accepted.union(Set(role)) }
    }
  }
  action tryActivate = all {
    not(state.active), not(state.named.subseteq(state.accepted)),
    state' = { ...state, refused: true }
  }
  action activate = all {
    not(state.active),
    if (admitAccepted) state.named.subseteq(state.accepted) else true,
    state' = { ...state, active: true, early: state.early or not(state.named.subseteq(state.accepted)) }
  }
  action step = any { acceptRole, tryActivate, activate, state' = state }
  val Safety = not(state.early) and (state.active implies state.named.subseteq(state.accepted))
  val Success = state.active and state.accepted == state.named
  val Fault = state.refused and state.active
}
module activationRoles {
  import activationRolesCase(admitAccepted = true).* from "./activationRoles"
}
module activationRolesMutant {
  import activationRolesCase(admitAccepted = false).* from "./activationRoles"
}
