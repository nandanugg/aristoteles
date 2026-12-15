// A review command whose receipt reservation is raced by a direction acceptance
// replacing the review basis fails with Stale, never starts the command, and
// releases its reservation so a later runner for the new basis can reserve and run.
// `basisCheck` is the guard: after acquiring the reservation, the runner re-reads
// the journal's review basis before starting the command. Without it the runner
// starts the command for the replaced basis.
module commandBasisStaleCase {
  const basisCheck: bool
  type Phase = ReadyToReview | Reviewing
  var state: {
    phase: Phase, basis: int, reserved: int,
    ran: List[int], staleRun: bool, refused: bool
  }

  action init = state' = {
    phase: ReadyToReview, basis: 1, reserved: 0,
    ran: [], staleRun: false, refused: false
  }

  // A runner reads the current review basis and reserves its command receipt.
  action reserve = all {
    state.phase == ReadyToReview, state.reserved == 0,
    state' = { ...state, reserved: state.basis }
  }

  // A direction acceptance replaces the review basis while the task awaits review.
  action acceptDirection = all {
    state.phase == ReadyToReview, state.basis == 1,
    state' = { ...state, basis: 2 }
  }

  // After reservation, the runner re-reads the review basis before starting the
  // command. When the basis changed, the guard refuses Stale, skips the command,
  // and releases the reservation; otherwise it runs, releases, and commits.
  action runCheck = all {
    state.phase == ReadyToReview, state.reserved != 0,
    if (basisCheck and state.reserved != state.basis) {
      state' = { ...state, reserved: 0, refused: true }
    } else {
      state' = {
        ...state, reserved: 0, ran: state.ran.append(state.reserved),
        staleRun: state.staleRun or state.reserved != state.basis,
        phase: if (state.reserved == state.basis) Reviewing else ReadyToReview
      }
    }
  }

  action step = any { reserve, acceptDirection, runCheck, state' = state }

  // No command starts for a replaced basis; a stale refusal leaves the old basis
  // unrun and its reservation released; review opens only for the current basis.
  val Safety = all {
    not(state.staleRun),
    state.refused implies (state.reserved != 1 and
      not(state.ran.indices().exists(i => state.ran[i] == 1))),
    state.phase == Reviewing implies (state.reserved == 0 and state.ran == [state.basis])
  }

  // No race: reserve basis 1, re-read matches, run command, release, and commit.
  val Success = state.phase == Reviewing and state.basis == 1 and
    state.reserved == 0 and not(state.refused) and state.ran == [1]

  // Race: reserve basis 1, direction acceptance replaces basis with 2, re-read
  // refuses Stale without running and releases the reservation; a later runner for
  // basis 2 reserves, runs, releases, and commits.
  val Fault = state.phase == Reviewing and state.basis == 2 and
    state.reserved == 0 and state.refused and state.ran == [2]
}
module commandBasisStale {
  import commandBasisStaleCase(basisCheck = true).* from "./commandBasisStale"
}
module commandBasisStaleMutant {
  import commandBasisStaleCase(basisCheck = false).* from "./commandBasisStale"
}
