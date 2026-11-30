// A rollback restores the approved image one file at a time. A crash between restores leaves the
// remaining files marked; the restart resumes exactly those restores and keeps the person's edit.
// `resumeRestore` is the guard: only files still marked are restored. The mutant replays every
// file, so a restore that already landed runs twice and the edit is lost.
module rollbackRestartCase {
  import activation.* from "../activation"
  const whole: bool
  pure val edit = 3
  pure val paths = Set(1, 2, 3)
  // The person edited path 3 before the owner canceled; paths 1 and 2 still carry the mark.
  pure val start = Map(1 -> Marked, 2 -> Marked, 3 -> Newer)
  pure def aggregate(files: int -> Mark): Mark =
    if (paths.exists(id => files.get(id) == Marked)) Marked
    else if (paths.exists(id => files.get(id) == Newer)) Newer else Approved
  // Only a marked file is restored; an approved one already is, and a newer one is the person's.
  pure def resumeFiles(files: int -> Mark): int -> Mark =
    paths.fold(files, (out, id) =>
      if (whole or files.get(id) == Marked) out.put(id, Approved) else out)
  var state: {
    record: Record, files: int -> Mark, restored: Set[int],
    crashed: bool, resumed: bool, finished: bool, rewritten: bool
  }
  action init = state' = {
    record: mark(authorize(initial, true)), files: start, restored: Set(),
    crashed: false, resumed: false, finished: false, rewritten: false
  }
  action cancel = {
    val record = rollback(state.record)
    all { record != state.record, state' = { ...state, record: record } }
  }
  // One file's restore lands. A crash can follow any one of them.
  action restoreOne = {
    nondet id = paths.oneOf()
    val updated = state.files.put(id, Approved)
    all { state.record.phase == RollingBack, state.files.get(id) == Marked,
      state' = { ...state, files: updated, restored: state.restored.union(Set(id)),
        record: { ...state.record, file: aggregate(updated) } } }
  }
  action crashBetween = all {
    state.record.phase == RollingBack, state.restored.size() > 0, not(state.crashed),
    paths.exists(id => state.files.get(id) == Marked), state' = { ...state, crashed: true } }
  // The restart: it restores the remaining marked files, never the ones that landed.
  action resumeRestore = {
    val updated = resumeFiles(state.files)
    all { state.crashed, not(state.resumed),
      state' = { ...state, files: updated, resumed: true,
        rewritten: state.rewritten or (whole and state.restored.size() > 0),
        record: { ...state.record, file: aggregate(updated) } } }
  }
  action finishCleanup = {
    val record = clean(state.record)
    all { record != state.record, state' = { ...state, record: record, finished: true } }
  }
  action step = any { cancel, restoreOne, crashBetween, resumeRestore, finishCleanup,
    state' = state }
  // The person's file is never rolled back to approved, a restore that landed is never
  // replayed, a resumed rollback has no path left marked, and cleanup ends only settled.
  val Safety = state.files.get(edit) == Newer and not(state.rewritten) and
    (state.resumed implies paths.forall(id => state.files.get(id) != Marked)) and
    (state.finished implies state.record.phase == Onboarding and
      paths.forall(id => state.files.get(id) != Marked))
  // The normal rollback: both marked files restored, the edit kept.
  val Success = state.finished and not(state.crashed)
  // The crash between restores: one landed, the restart restored the other.
  val Fault = state.crashed and state.resumed and state.finished
}
module rollbackRestart {
  import rollbackRestartCase(whole = false).* from "./rollbackRestart"
}
module rollbackRestartMutant {
  import rollbackRestartCase(whole = true).* from "./rollbackRestart"
}
