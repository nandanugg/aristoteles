// A page catches up from the read it shows. Its projection is the fold of the journal
// prefix at that read. A batch that starts at the next event continues the read; a gapped
// batch is refused and recovered from the snapshot. A submission at an older read is
// refused. The snapshot replaces the projection only at the current or a later read; the
// mutant removes that guard, so a delayed older snapshot rewinds the page.
module pageCatchUpCase {
  type Actor = Host | Pipeline | Owner
  type Phase = Sent | Working | Reviewing
  type Event = { phase: Phase, owed: Actor }
  type Refusal = Stale | Gap
  type Seen = { phase: Phase, owed: Actor }
  type Outcome = Waiting | Showing(Seen) | Refused(Refusal)
  type Page = { read: int, events: List[Event] }
  // `reconnected` records a newer snapshot that replaced the page after the connection
  // dropped; `recovered` records a gap that was refused and then caught up to the journal.
  type State = { page: Page, floor: int, outcome: Outcome, connected: bool,
    reconnected: bool, recovered: bool }

  const checkRead: bool
  pure val journal: List[Event] = [
    { phase: Sent, owed: Host },
    { phase: Working, owed: Pipeline },
    { phase: Reviewing, owed: Owner },
  ]

  pure def prefix(read: int): List[Event] = journal.slice(0, read)
  pure def shown(read: int): Outcome =
    if (read == 0) Waiting
    else { val event = journal[read - 1]; Showing({ phase: event.phase, owed: event.owed }) }
  pure def later(now: int, seen: int): int = if (now > seen) now else seen
  pure def gapRefused(outcome: Outcome): bool =
    match outcome { | Refused(Gap) => true | _ => false }

  var state: State

  action init = state' = { page: { read: 0, events: [] }, floor: 0, outcome: Waiting,
    connected: true, reconnected: false, recovered: false }
  // The browser drops the connection; the projection it shows stays put.
  action disconnect = all { state' = { ...state, connected: false } }
  // The snapshot installs the journal it folded, at the read it describes.
  action replace = { nondet read = Set(0, 1, 2, 3).oneOf()
    all { checkRead implies read >= state.page.read,
      state' = { ...state, page: { read: read, events: prefix(read) },
        floor: later(state.page.read, state.floor), outcome: shown(read), connected: true,
        reconnected: state.reconnected or (not(state.connected) and read > state.page.read),
        recovered: state.recovered or gapRefused(state.outcome) } } }
  // The batch starts at the next event and runs on; its last event is the new read.
  action receive = { nondet first = Set(1, 2, 3).oneOf()
    nondet last = Set(1, 2, 3).oneOf()
    all { first == state.page.read + 1, last >= first,
      state' = { ...state, page: { read: last, events: prefix(last) },
        floor: later(state.page.read, state.floor), outcome: shown(last), connected: true,
        recovered: state.recovered or gapRefused(state.outcome) } } }
  // A batch that starts after a missing event is a gap: refused, then recovered.
  action gap = { nondet first = Set(1, 2, 3).oneOf()
    all { first > state.page.read + 1,
      state' = { ...state, outcome: Refused(Gap), connected: true, recovered: false } } }
  // A submission at an older read is refused; the page keeps the facts it shows.
  action submit = { nondet basis = Set(0, 1, 2, 3).oneOf()
    all { basis < state.page.read, state' = { ...state, outcome: Refused(Stale) } } }

  action step = any { disconnect, replace, receive, gap, submit }

  val Safety = state.page.events == prefix(state.page.read) and state.page.read >= state.floor and
    state.page.read >= 0 and state.page.read <= journal.length()
  // A dropped connection then a newer snapshot catches up to the current phase and owner.
  val Success = state.page.read == journal.length() and state.page.events == journal and
    state.outcome == Showing({ phase: Reviewing, owed: Owner }) and state.connected and
    state.reconnected
  // A gapped batch is refused and then recovers to the authoritative journal.
  val Fault = state.recovered and state.page.read == journal.length() and
    state.page.events == journal and state.outcome == Showing({ phase: Reviewing, owed: Owner }) and
    state.connected
}

module pageCatchUp { import pageCatchUpCase(checkRead = true).* from "./pageCatchUp" }
module pageCatchUpMutant { import pageCatchUpCase(checkRead = false).* from "./pageCatchUp" }
