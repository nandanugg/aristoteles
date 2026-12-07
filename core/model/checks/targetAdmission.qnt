// A write result cites an approved Write target. The owner approves the target set at
// activation; a later direction version adds or removes targets through its B18
// difference. An added target joins the approved set without replacing it, and work
// using a removed target is rechecked. `addKeeps` is the guard: the mutant replaces
// the approved set, losing a target work already used. `recheckRemoved` is the guard:
// the mutant skips the recheck, leaving work on a removed target done. A write to a
// Read target is refused on its own path.
module targetAdmissionCase {
  const addKeeps: bool
  const recheckRemoved: bool
  const recheckSettles: bool
  type Access = Read | Write
  type Target = { name: int, access: Access }
  var state: {
    declared: List[Target], approved: Set[int], retired: Set[int], reopened: Set[int],
    settled: Set[int], stranded: bool,
    added: bool, named: Set[int], cited: Set[int], writes: Set[int], refused: Set[int],
  }
  action init = state' = {
    declared: [{ name: 10, access: Read }, { name: 11, access: Write },
      { name: 12, access: Write }],
    approved: Set(), retired: Set(), reopened: Set(), settled: Set(), stranded: false, added: false,
    named: Set(), cited: Set(), writes: Set(), refused: Set(),
  }
  def declaredNames: Set[int] =
    state.declared.foldl(Set(), (names, target) => names.union(Set(target.name)))
  def accessOf(name: int): Access =
    state.declared.foldl(Read, (found, target) =>
      if (target.name == name) target.access else found)
  // The owner approves two declared targets at activation.
  action approve = all {
    not(state.approved.contains(11)),
    state' = { ...state, approved: state.approved.union(Set(11, 12)) },
  }
  // The ordinary task flow on 11: name, cite, write.
  action use11 = all {
    state.approved.contains(11),
    not(state.writes.contains(11)),
    state' = { ...state, named: state.named.union(Set(11)),
      cited: state.cited.union(Set(11)), writes: state.writes.union(Set(11)) },
  }
  action use12 = all {
    state.approved.contains(12),
    not(state.retired.contains(12)),
    not(state.writes.contains(12)),
    state' = { ...state, named: state.named.union(Set(12)),
      cited: state.cited.union(Set(12)), writes: state.writes.union(Set(12)) },
  }
  // B56: a direction version declares 14 and its acceptance adds it to the approved
  // set. The mutant replaces the set instead of adding to it.
  action acceptAdd = all {
    not(state.added),
    state' = { ...state, added: true,
      declared: state.declared.append({ name: 14, access: Write }),
      approved: if (addKeeps) state.approved.union(Set(14)) else Set(14) },
  }
  action use14 = all {
    state.approved.contains(14),
    not(state.writes.contains(14)),
    state' = { ...state, named: state.named.union(Set(14)),
      cited: state.cited.union(Set(14)), writes: state.writes.union(Set(14)) },
  }
  // B56: a direction version removes 12. Work already done on it is reopened for a
  // recheck; the mutant leaves it done.
  action acceptRemove = all {
    state.approved.contains(12),
    not(state.retired.contains(12)),
    if (recheckRemoved)
      state' = { ...state, retired: state.retired.union(Set(12)),
        writes: state.writes.exclude(Set(12)), reopened: state.reopened.union(Set(12)) }
    else
      state' = { ...state, retired: state.retired.union(Set(12)) },
  }
  // D1: a reopened removed-target recheck settles cleanly (Holds or Breaks) instead of
  // stranding on stale/missing target errors.
  action settleRecheck = all {
    state.reopened.contains(12),
    if (recheckSettles)
      state' = { ...state, reopened: state.reopened.exclude(Set(12)),
        settled: state.settled.union(Set(12)) }
    else
      state' = { ...state, stranded: true },
  }
  // A task cites the approved Read target and tries to write it: the write is refused.
  action tryRead = all {
    not(state.cited.contains(10)),
    state' = { ...state, approved: state.approved.union(Set(10)),
      named: state.named.union(Set(10)), cited: state.cited.union(Set(10)),
      refused: state.refused.union(Set(10)) },
  }
  action step = any { approve, use11, use12, use14, acceptAdd, acceptRemove, settleRecheck, tryRead,
    state' = state }
  // Every write is declared, named, cited and approved; a removed target's work is
  // never left done, an added target never drops an approved one, and rechecks settle.
  val Safety = all {
    state.named.subseteq(declaredNames),
    state.cited.subseteq(state.named),
    state.cited.subseteq(state.approved),
    state.writes.subseteq(state.cited),
    state.writes.subseteq(state.named),
    state.writes.subseteq(state.approved),
    state.writes.forall(name => accessOf(name) == Write),
    state.writes.intersect(state.retired) == Set(),
    not(state.stranded),
  }
  // The added target kept the approved target's work and was written itself.
  val Success = state.approved.contains(11) and state.approved.contains(14) and
    state.writes.contains(11)
  // The Read target's write was refused, and the removed target's recheck settled.
  val Fault = state.refused.contains(10) and state.settled.contains(12)
}
module targetAdmission {
  import targetAdmissionCase(addKeeps = true, recheckRemoved = true, recheckSettles = true).* from "./targetAdmission"
}
module targetAdmissionMutant {
  import targetAdmissionCase(addKeeps = false, recheckRemoved = true, recheckSettles = true).* from "./targetAdmission"
}
module targetAdmissionRecheckMutant {
  import targetAdmissionCase(addKeeps = true, recheckRemoved = false, recheckSettles = true).* from "./targetAdmission"
}
module targetAdmissionSettleMutant {
  import targetAdmissionCase(addKeeps = true, recheckRemoved = true, recheckSettles = false).* from "./targetAdmission"
}
