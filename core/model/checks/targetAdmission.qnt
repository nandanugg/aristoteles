// A write result cites an approved Write target. The owner approves the target set at
// activation and may change it afterwards with the same approval act; a task names its
// target through a fact and cites that name in evidence. `approvalChecked` is the guard:
// without it the owner approves a name no direction declares, and a task names, cites and
// writes it, breaking Safety. A write to a Read target is refused on its own path, and a
// target the owner dropped from the set is refused afterwards.
module targetAdmissionCase {
  const approvalChecked: bool
  type Access = Read | Write
  type Target = { name: int, access: Access }
  var state: {
    declared: List[Target], approved: Set[int], late: Set[int], lost: Set[int],
    named: Set[int], cited: Set[int], writes: Set[int], refused: Set[int],
  }
  action init = state' = {
    declared: [{ name: 10, access: Read }, { name: 11, access: Write },
      { name: 12, access: Write }],
    approved: Set(), late: Set(), lost: Set(),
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
  // The same approval act after activation: the owner approves a name no direction
  // declares. The checked act refuses it; the mutant approves it.
  action approveLate = {
    nondet name = Set(13).oneOf()
    all {
      not(state.approved.contains(name)),
      if (approvalChecked)
        state' = { ...state, refused: state.refused.union(Set(name)) }
      else state' = { ...state, approved: state.approved.union(Set(name)),
        late: state.late.union(Set(name)) },
    }
  }
  // The owner drops 12 from the approved set: the target is lost, and the task that
  // tries to write it is refused.
  action replaceApproval = all {
    state.approved.contains(12),
    not(state.lost.contains(12)),
    state' = { ...state, approved: state.approved.exclude(Set(12)),
      lost: state.lost.union(Set(12)), refused: state.refused.union(Set(12)) },
  }
  // The ordinary task flow on 11: name, cite, write.
  action use11 = all {
    state.approved.contains(11),
    not(state.writes.contains(11)),
    state' = { ...state, named: state.named.union(Set(11)),
      cited: state.cited.union(Set(11)), writes: state.writes.union(Set(11)) },
  }
  // A task cites the approved Read target and tries to write it: the write is refused.
  action tryRead = all {
    not(state.cited.contains(10)),
    state' = { ...state, approved: state.approved.union(Set(10)),
      named: state.named.union(Set(10)), cited: state.cited.union(Set(10)),
      refused: state.refused.union(Set(10)) },
  }
  // A name the owner approved without a declaration is named, cited and written.
  action useLate = {
    nondet name = state.late.oneOf()
    all {
      not(state.named.contains(name)),
      state' = { ...state, named: state.named.union(Set(name)),
        cited: state.cited.union(Set(name)), writes: state.writes.union(Set(name)) },
    }
  }
  action step = any { approve, tryRead, use11, replaceApproval, approveLate, useLate,
    state' = state }
  // Every named, cited or written target is declared (or a late approval), approved and
  // named; a write is a Write target and never a target dropped from the set.
  val Safety = all {
    state.named.subseteq(declaredNames.union(state.late)),
    state.cited.subseteq(state.named),
    state.cited.subseteq(state.approved),
    state.writes.subseteq(state.cited),
    state.writes.subseteq(state.named),
    state.writes.subseteq(state.approved),
    state.writes.forall(name => accessOf(name) == Write),
    state.writes.intersect(state.lost) == Set(),
  }
  // The Write target was approved, named, cited and written.
  val Success = state.approved.contains(11) and state.named.contains(11) and
    state.cited.contains(11) and state.writes.contains(11)
  // The Read target's write was refused, and so was the dropped target's.
  val Fault = state.refused.contains(10) and state.refused.contains(12)
}
module targetAdmission {
  import targetAdmissionCase(approvalChecked = true).* from "./targetAdmission"
}
module targetAdmissionMutant {
  import targetAdmissionCase(approvalChecked = false).* from "./targetAdmission"
}
