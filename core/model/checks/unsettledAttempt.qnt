// An attempt that began without a result is never handed out as fresh work.
//
// The journal records the attempt's start and, after a crash or a partial execution,
// its return to Sent with no result. `dirty` is that reading. The next pickup may
// start only by observing what the earlier attempt left; a Fresh pickup while dirty
// is the violation. `derive` is the guard: dropping it restores the plain
// restart-to-Sent that hands the work out as if nothing ran.
module unsettledAttemptCase {
  const derive: bool
  type Task = Sent | Working | Complete
  type Brief = Fresh | Observe
  type Event = Begin | Crash | Partial | Finish | Pickup(Brief)
  var state: {
    task: Task, dirty: bool, crashed: bool, partial: bool,
    handed: Set[Brief], freshOnDirty: bool, journal: List[Event]
  }

  action init = state' = {
    task: Sent, dirty: false, crashed: false, partial: false,
    handed: Set(), freshOnDirty: false, journal: []
  }
  action begin = all {
    state.task == Sent,
    state' = { ...state, task: Working, dirty: false, journal: state.journal.append(Begin) }
  }
  action finish = all {
    state.task == Working,
    state' = { ...state, task: Complete, dirty: false, journal: state.journal.append(Finish) }
  }
  // A crash ends the attempt with no result: the task returns to Sent, unsettled.
  action crash = all {
    state.task == Working,
    state' = { ...state, task: Sent, dirty: true, crashed: true,
      journal: state.journal.append(Crash) }
  }
  // A partial execution is the same reading: work may have landed, nothing reported.
  action partial = all {
    state.task == Working,
    state' = { ...state, task: Sent, dirty: true, partial: true,
      journal: state.journal.append(Partial) }
  }
  action pickup = {
    nondet brief = Set(Fresh, Observe).oneOf()
    all {
      state.task == Sent,
      not(derive and state.dirty and brief == Fresh),
      state' = { ...state, task: Working, dirty: false,
        handed: state.handed.union(Set(brief)),
        freshOnDirty: state.freshOnDirty or (state.dirty and brief == Fresh),
        journal: state.journal.append(Pickup(brief)) }
    }
  }
  action step = any { begin, finish, crash, partial, pickup, state' = state }

  val Safety = not(state.freshOnDirty)
  val Success = state.handed.contains(Observe) and state.crashed
  val Fault = state.handed.contains(Observe) and state.crashed and state.partial
}
module unsettledAttempt {
  import unsettledAttemptCase(derive = true).* from "./unsettledAttempt"
}
module unsettledAttemptMutant {
  import unsettledAttemptCase(derive = false).* from "./unsettledAttempt"
}
