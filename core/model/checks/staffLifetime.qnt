// Work moves only after the session is Ended with its process stopped.
//
// `retire` is the move that ends the session and restarts the attempt for the next executor.
// `stopBeforeEnd` holds that move until the process is confirmed stopped: a crash is the
// durable stop, and an intervention while Paused is the human stop. Without the guard the
// session ends while the process is still running and the attempt moves under a live
// executor, so two executors can hold the same work.
//
// Pause retention is `staffReplacement`; this check keeps `retainOnPause` at its faithful
// value so its one mutant certifies only the lifetime.
module staffLifetime {
  import staffReplacementCase(retainOnPause = true, stopBeforeEnd = true).* from "./staffReplacement"
}
module staffLifetimeMutant {
  import staffReplacementCase(retainOnPause = true, stopBeforeEnd = false).* from "./staffReplacement"
}
