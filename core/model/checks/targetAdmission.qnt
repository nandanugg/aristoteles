// A write result cites an approved Write target. The owner approves the target set at
// activation; a task names its target through a fact and cites that name in evidence.
// `ownerApproves` is the guard: without it a task names, cites and writes a target the owner
// never approved, breaking Safety. A write to a Read target is refused on its own path.
module targetAdmissionCase {
  const ownerApproves: bool
  type Access = Read | Write
  type Target = { name: int, access: Access }
  var state: {
    declared: List[Target], approved: Set[int], named: Set[int],
    cited: Set[int], writes: Set[int], refused: Set[int],
  }
  action init = state' = {
    declared: [{ name: 10, access: Read }, { name: 11, access: Write },
      { name: 12, access: Write }],
    approved: Set(), named: Set(), cited: Set(), writes: Set(), refused: Set(),
  }
  def declaredNames: Set[int] =
    state.declared.foldl(Set(), (names, target) => names.union(Set(target.name)))
  def accessOf(name: int): Access =
    state.declared.foldl(Read, (found, target) =>
      if (target.name == name) target.access else found)
  // The owner approves a declared target; target 12 stays unapproved.
  action approve = {
    nondet name = Set(10, 11).oneOf()
    all {
      not(state.approved.contains(name)),
      state' = { ...state, approved: state.approved.union(Set(name)) },
    }
  }
  // A task may name only an approved target.
  action nameTarget = {
    nondet name = declaredNames.oneOf()
    all {
      state.approved.contains(name) or not(ownerApproves),
      not(state.named.contains(name)),
      state' = { ...state, named: state.named.union(Set(name)) },
    }
  }
  // Evidence names the target it observed; the target must be approved and named.
  action cite = {
    nondet name = declaredNames.oneOf()
    all {
      state.named.contains(name),
      state.approved.contains(name) or not(ownerApproves),
      not(state.cited.contains(name)),
      state' = { ...state, cited: state.cited.union(Set(name)) },
    }
  }
  // A write result needs a cited target; a Read target is refused, never written.
  action write = {
    nondet name = declaredNames.oneOf()
    all {
      state.cited.contains(name),
      if (accessOf(name) == Read)
        state' = { ...state, refused: state.refused.union(Set(name)) }
      else all {
        state.approved.contains(name) or not(ownerApproves),
        not(state.writes.contains(name)),
        state' = { ...state, writes: state.writes.union(Set(name)) },
      },
    }
  }
  // A declared target the owner did not approve is refused; the mutant names it instead.
  action tryUnapproved = {
    nondet name = declaredNames.exclude(state.approved).oneOf()
    all {
      not(state.refused.contains(name)),
      if (ownerApproves)
        state' = { ...state, refused: state.refused.union(Set(name)) }
      else state' = { ...state, named: state.named.union(Set(name)),
        cited: state.cited.union(Set(name)) },
    }
  }
  action step = any { approve, nameTarget, cite, write, tryUnapproved, state' = state }
  // Every cited or written target is approved and named; a write is a Write target.
  val Safety = all {
    state.named.subseteq(declaredNames),
    state.cited.subseteq(state.named),
    state.cited.subseteq(state.approved),
    state.writes.subseteq(state.cited),
    state.writes.subseteq(state.named),
    state.writes.forall(name => accessOf(name) == Write),
  }
  // Both usable targets were approved; the task cited and wrote the Write target.
  val Success = state.approved == Set(10, 11) and state.named == Set(11) and
    state.cited == Set(11) and state.writes == Set(11)
  // The Read target was cited and its write refused; no write succeeded.
  val Fault = state.cited.contains(10) and state.refused.contains(10) and state.writes == Set()
}
module targetAdmission {
  import targetAdmissionCase(ownerApproves = true).* from "./targetAdmission"
}
module targetAdmissionMutant {
  import targetAdmissionCase(ownerApproves = false).* from "./targetAdmission"
}
