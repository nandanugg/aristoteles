// A raise or a drop from Sent on a task that carries or inherits an unsettled attempt
// states what the attempt found with observation evidence. The reading is the shared
// `ownUnsettled`; `journalReading` is the mechanism that asks the journal again after a
// restart instead of trusting a memory flag. The mutant clears the memory flag and may settle
// the attempt without its finding.
//
// Registered check (partial execution, human intervention).
module unsettledFindingCase {
  const journalReading: bool
  import derivation(
    settlesFound = true, settlesRetained = true, requestedOwesNone = false,
    resultNeedsDone = true, queueBlocks = true).* from "../lines"
  type Phase = Working | Sent | Raised | Dropped
  type Found = None | Finished | NotStarted | Partly

  pure def facts: Facts = { ...baseFacts, phase: DSent,
    own: if (state.started and not(state.reported)) Attempted(1) else NoAttempt }
  pure def journalDuty: bool = ownUnsettled(facts) != NoAttempt
  pure def aware: bool = if (journalReading) journalDuty else state.known and journalDuty

  var state: {
    phase: Phase, started: bool, reported: bool, known: bool, crashed: bool,
    partial: bool, restarted: bool, found: Found, evidence: bool, unfounded: bool
  }

  action init = state' = {
    phase: Working, started: true, reported: false, known: true, crashed: false,
    partial: false, restarted: false, found: None, evidence: false, unfounded: false
  }
  // The session ends with the attempt unresolved; the task returns to Sent. The engine
  // restart re-reads the journal; the mutant's memory flag is cleared.
  action crash = all { state.phase == Working,
    state' = { ...state, phase: Sent, crashed: true } }
  action partial = all { state.phase == Working,
    state' = { ...state, phase: Sent, crashed: true, partial: true } }
  action restart = all { state.phase == Sent,
    state' = { ...state, known: false, restarted: true } }

  pure def stated(found: Found, evidence: bool): bool = found != None and evidence
  def gap(found: Found, evidence: bool): bool =
    journalDuty and not(stated(found, evidence))

  // A Sent-phase raise states the finding before it raises the task.
  action raise = {
    nondet found = Set(None, Finished, NotStarted, Partly).oneOf()
    nondet evidence = Set(false, true).oneOf()
    all {
      state.phase == Sent,
      not(aware and not(stated(found, evidence))),
      state' = { ...state, phase: Raised, found: found, evidence: evidence, reported: true,
        unfounded: state.unfounded or gap(found, evidence) }
    }
  }
  // A Sent-phase drop states the finding too; the drop settles the attempt on those facts.
  action dropSent = {
    nondet found = Set(None, Finished, NotStarted, Partly).oneOf()
    nondet evidence = Set(false, true).oneOf()
    all {
      state.phase == Sent,
      not(aware and not(stated(found, evidence))),
      state' = { ...state, phase: Dropped, found: found, evidence: evidence, reported: true,
        unfounded: state.unfounded or gap(found, evidence) }
    }
  }
  action step = any { crash, partial, restart, raise, dropSent, state' = state }

  // No Sent move settles an attempt that began and was never reported without its finding.
  val Safety = not(state.unfounded)
  // The restarted task raises with the finding read from the journal.
  val Success = state.crashed and state.restarted and state.phase == Raised and
    state.found == Partly and state.evidence
  // A partial execution drops with the finding read from the journal.
  val Fault = state.partial and state.restarted and state.phase == Dropped and
    state.found == NotStarted and state.evidence
}
module unsettledFinding {
  import unsettledFindingCase(journalReading = true).* from "./unsettledFinding"
}
module unsettledFindingMutant {
  import unsettledFindingCase(journalReading = false).* from "./unsettledFinding"
}
