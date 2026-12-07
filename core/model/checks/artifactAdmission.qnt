// A write result cites an approved Write artifact. The owner approves the artifact set at
// activation; a later direction version adds or removes artifacts through its B18
// difference. An added artifact joins the approved set without replacing it, and work
// using a removed artifact is rechecked: a Holds verdict settles it to Done (judged to
// still hold under the new direction), and a Breaks verdict returns it for rework.
// Three single-guard mutants check each guarantee independently: `addKeeps` (replaces
// approved set), `recheckRemoved` (skips recheck), and `recheckSettles` (judges the
// recheck against the new direction that no longer declares the artifact, refusing it).
// A write to a Read artifact is refused.
module artifactAdmissionCase {
  const addKeeps: bool
  const recheckRemoved: bool
  const recheckSettles: bool
  type Access = Read | Write
  type Artifact = { name: int, access: Access }
  var state: {
    declared: List[Artifact], approved: Set[int], retired: Set[int], reopened: Set[int],
    heldAfterRemove: Set[int], returnedAfterRemove: Set[int],
    added: bool, named: Set[int], cited: Set[int], writes: Set[int], refused: Set[int],
  }
  action init = state' = {
    declared: [{ name: 10, access: Read }, { name: 11, access: Write },
      { name: 12, access: Write }],
    approved: Set(), retired: Set(), reopened: Set(),
    heldAfterRemove: Set(), returnedAfterRemove: Set(), added: false,
    named: Set(), cited: Set(), writes: Set(), refused: Set(),
  }
  def declaredNames: Set[int] =
    state.declared.foldl(Set(), (names, artifact) => names.union(Set(artifact.name)))
  def accessOf(name: int): Access =
    state.declared.foldl(Read, (found, artifact) =>
      if (artifact.name == name) artifact.access else found)
  // The owner approves two declared artifacts at activation.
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
  // B56: a direction version removes 12 (whether or not work already wrote it). If work
  // was Done on 12, it is reopened for recheck; the mutant leaves it done without rechecking.
  action acceptRemove = all {
    state.approved.contains(12),
    not(state.retired.contains(12)),
    if (recheckRemoved and state.writes.contains(12))
      state' = { ...state, retired: state.retired.union(Set(12)),
        writes: state.writes.exclude(Set(12)), reopened: state.reopened.union(Set(12)) }
    else
      state' = { ...state, retired: state.retired.union(Set(12)) },
  }
  // F2 + E4: a Holds verdict on a removed-artifact recheck settles to Done (kept in writes
  // with heldAfterRemove). When recheckSettles is false (the original D1 bug), the review
  // is judged against the new direction (which retired 12) and refused while still reopened.
  action settleHolds = all {
    state.reopened.contains(12),
    if (recheckSettles)
      state' = { ...state,
        reopened: state.reopened.exclude(Set(12)),
        writes: state.writes.union(Set(12)),
        heldAfterRemove: state.heldAfterRemove.union(Set(12)) }
    else
      state' = { ...state, refused: state.refused.union(Set(12)) },
  }
  // E4: a Breaks verdict on a removed-artifact recheck returns the task for rework.
  action settleBreaks = all {
    state.reopened.contains(12),
    if (recheckSettles)
      state' = { ...state,
        reopened: state.reopened.exclude(Set(12)),
        returnedAfterRemove: state.returnedAfterRemove.union(Set(12)) }
    else
      state' = { ...state, refused: state.refused.union(Set(12)) },
  }
  // A task cites the approved Read artifact and tries to write it: the write is refused.
  action tryRead = all {
    not(state.cited.contains(10)),
    state' = { ...state, approved: state.approved.union(Set(10)),
      named: state.named.union(Set(10)), cited: state.cited.union(Set(10)),
      refused: state.refused.union(Set(10)) },
  }
  action step = any { approve, use11, use12, use14, acceptAdd, acceptRemove, settleHolds, settleBreaks, tryRead,
    state' = state }
  // Every write is declared, named, cited and approved; a write on a retired artifact
  // stays done only after a Holds recheck; no reopened recheck is refused on its removed artifact.
  val Safety = all {
    state.named.subseteq(declaredNames),
    state.cited.subseteq(state.named),
    state.cited.subseteq(state.approved),
    state.writes.subseteq(state.cited),
    state.writes.subseteq(state.named),
    state.writes.subseteq(state.approved),
    state.writes.forall(name => accessOf(name) == Write),
    state.writes.intersect(state.retired).subseteq(state.heldAfterRemove),
    state.writes.intersect(state.reopened) == Set(),
    state.refused.intersect(state.reopened) == Set(),
  }
  // The added artifact kept the approved artifact's work and was written itself.
  val Success = state.approved.contains(11) and state.approved.contains(14) and
    state.writes.contains(11)
  // The Read artifact's write was refused, and the removed artifact's recheck settled.
  val Fault = state.refused.contains(10) and
    (state.heldAfterRemove.contains(12) or state.returnedAfterRemove.contains(12))
}
module artifactAdmission {
  import artifactAdmissionCase(addKeeps = true, recheckRemoved = true, recheckSettles = true).* from "./artifactAdmission"
}
module artifactAdmissionMutant {
  import artifactAdmissionCase(addKeeps = false, recheckRemoved = true, recheckSettles = true).* from "./artifactAdmission"
}
module artifactAdmissionRecheckMutant {
  import artifactAdmissionCase(addKeeps = true, recheckRemoved = false, recheckSettles = true).* from "./artifactAdmission"
}
module artifactAdmissionSettleMutant {
  import artifactAdmissionCase(addKeeps = true, recheckRemoved = true, recheckSettles = false).* from "./artifactAdmission"
}
