// A staff's subagents list only roles the staff itself holds. A staffing plan is refused
// otherwise; the mutant drops that guard so an outsider role enters the plan and breaks
// Safety.
module subagentRolesCase {
  const subsetGuard: bool
  type Role = Host | Writer | Reviewer
  type Staff = StaffA | StaffB
  var state: {
    staffRoles: Staff -> Set[Role],
    subagentRoles: Staff -> Set[Role],
    accepted: bool,
    refused: bool,
  }
  action init = state' = {
    staffRoles: Map(StaffA -> Set(Host, Writer), StaffB -> Set(Reviewer)),
    subagentRoles: Map(StaffA -> Set(Host), StaffB -> Set(Reviewer)),
    accepted: false,
    refused: false,
  }
  action acceptGood = all {
    not(state.accepted),
    state.subagentRoles.get(StaffA).subseteq(state.staffRoles.get(StaffA)),
    state.subagentRoles.get(StaffB).subseteq(state.staffRoles.get(StaffB)),
    state' = { ...state, accepted: true },
  }
  action tryOutsider = all {
    not(state.accepted), not(state.refused),
    if (subsetGuard)
      state' = { ...state, refused: true }
    else
      state' = { ...state,
        subagentRoles: state.subagentRoles.set(StaffA, state.subagentRoles.get(StaffA).union(Set(Reviewer))) },
  }
  action step = any { acceptGood, tryOutsider, state' = state }
  val Safety = state.subagentRoles.keys().forall(staff =>
    state.subagentRoles.get(staff).subseteq(state.staffRoles.get(staff)))
  val Success = state.accepted and not(state.refused)
  val Fault = state.refused and not(state.accepted)
}
module subagentRoles {
  import subagentRolesCase(subsetGuard = true).* from "./subagentRoles"
}
module subagentRolesMutant {
  import subagentRolesCase(subsetGuard = false).* from "./subagentRoles"
}
