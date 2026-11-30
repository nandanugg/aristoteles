// A stopped child that served a review cohort releases every member to Waiting at the
// group's oldest entry exactly once; on restart exactly one replacement child serves the
// cohort head, no member stays Assigned under the stopped credential, and none is
// released twice. Stopping the group's one child ends the whole assignment (B19): a crash
// before the append leaves the assignment and one intent, and a restart opens one child
// for the cohort head; a crash after the append leaves only a stale intent to clear.
// `cohortOnce` is the guard: stop, release and replacement are one act for the cohort.
// Without it the head is released twice at a fresh entry, the tail stays Assigned, and
// the restart opens a child per member.
module acceptanceGroupStopCase {
  const cohortOnce: bool
  type Phase = Assigned(int) | Waiting(int)
  type Child = { head: int, live: bool }
  pure val cohortHead = 1
  pure val group = 10
  pure val members = Set(1, 2, 3)
  var state: {
    members: int -> Phase, children: Set[Child], intent: bool, released: List[int],
    replacements: List[int], crashed: bool, appended: bool, replaced: bool,
  }
  val live = state.children.filter(child => child.live)
  val allWaiting = members.forall(id => state.members.get(id) == Waiting(group))
  val releasedOnce = state.released.length() == members.size() and state.released.foldl(Set(), (seen, id) => seen.union(Set(id))) == members
  action init = state' = {
    members: Map(1 -> Assigned(group), 2 -> Assigned(group), 3 -> Assigned(group)),
    children: Set({ head: cohortHead, live: true }), intent: false, released: [],
    replacements: [], crashed: false, appended: false, replaced: false,
  }
  // The acceptance writes its intent and stops the group's one child; then the process dies.
  action stopChild = all {
    not(state.crashed), not(state.appended), not(state.replaced), live.size() == 1,
    state' = { ...state, intent: true, crashed: true, children: Set({ head: cohortHead, live: false }) },
  }
  // The append lands before the crash: the group is released at its entry, once each.
  action releaseGroup = all {
    state.crashed, state.intent, not(state.appended), not(state.replaced),
    if (cohortOnce)
      state' = { ...state, appended: true, released: [1, 2, 3],
        members: Map(1 -> Waiting(group), 2 -> Waiting(group), 3 -> Waiting(group)) }
    else
      state' = { ...state, appended: true, released: [1, 1, 2],
        members: Map(1 -> Waiting(group + 1), 2 -> Waiting(group), 3 -> Assigned(group)) }
  }
  // The restart after the append: the assignment is gone, so the stale intent is cleared.
  action clearStale = all {
    state.appended, state.intent, state' = { ...state, intent: false, crashed: false },
  }
  // The restart before the append: exactly one fresh child is opened for the cohort head.
  action replace = all {
    state.crashed, state.intent, not(state.appended), not(state.replaced),
    if (cohortOnce)
      state' = { ...state, intent: false, crashed: false, replaced: true,
        replacements: [cohortHead], children: Set({ head: cohortHead, live: true }) }
    else
      state' = { ...state, intent: false, crashed: false, replaced: true, replacements: [1, 2, 3],
        children: Set({ head: 1, live: true }, { head: 2, live: true }, { head: 3, live: true }) }
  }
  action step = any { stopChild, releaseGroup, clearStale, replace, state' = state }
  // One child, one entry, one release per member; after the crash boundary every member
  // is Waiting or served by the one live replacement.
  val Safety = all {
    live.size() <= 1,
    live.forall(child => child.head == cohortHead),
    state.replacements == [] or state.replacements == [cohortHead],
    not(state.appended) or (allWaiting and releasedOnce),
    state.crashed or allWaiting or live.size() == 1,
    state.crashed or not(state.intent),
  }
  // The append landed before the crash: every member waits at the group's oldest entry.
  val Success = state.appended and not(state.crashed) and allWaiting and releasedOnce and not(state.intent)
  // The crash came before the append: one replacement child serves the cohort head.
  val Fault = state.replaced and not(state.crashed) and not(state.appended) and
    state.replacements == [cohortHead] and live.size() == 1 and not(allWaiting) and
    live.forall(child => child.head == cohortHead) and not(state.intent)
}
module acceptanceGroupStop { import acceptanceGroupStopCase(cohortOnce = true).* from "./acceptanceGroupStop" }
module acceptanceGroupStopMutant { import acceptanceGroupStopCase(cohortOnce = false).* from "./acceptanceGroupStop" }
