// Each phase names its duty and the destinations of its moves.
module lines {
  type PhaseKey = | NoPayload
  type Duty = Assignee | Reviewer | Proposer | Owner | Engine | Recipient | NoDuty
  type Line[s, m] = s -> { owes: Duty, moves: Set[(m, s)] }
  pure def allows(line: Line[s, m], from: s, move: m, destination: s): bool =
    line.get(from).moves.contains((move, destination))
  pure def owed(line: Line[s, m], phase: s): Duty = line.get(phase).owes

  type RaiseReason = Tries | Misses | NoRule | TooBig | WrongTask | ContractWrong
  type Review = Waiting | By(int)
  // The judged size of a proposed change: Minor accepts on its fresh review, Major waits
  // for the owner.
  type Risk = Minor | Major
  type Attempt = { number: int, session: int, retries: int, pointedOut: Set[int] }
  type Outcome = { rule: int, breaks: bool, evidence: bool }
  type Result = { result: int, attempt: Attempt }
  type ReviewInput = { result: Result, commands: List[Outcome], review: Review }
  type TaskPhase[sent, work, ready, review, done, raised] =
    Sent(sent) | Working(work) | ReadyToReview(ready) | Reviewing(review) | Done(done) | Raised(raised)
  type Task = TaskPhase[{ last: int, retries: int, pointedOut: Set[int] }, Attempt, Result,
    ReviewInput, { result: Result, outcomes: List[Outcome] }, RaiseReason]
  type TaskKey = TaskPhase[PhaseKey, PhaseKey, PhaseKey, PhaseKey, PhaseKey, PhaseKey]

  type TaskMove = Next | Back | Raise(RaiseReason) | Restart | ReleaseTaskReview | Recheck
  pure val raises: Set[(TaskMove, TaskKey)] =
    Set(Tries, Misses, NoRule, TooBig, WrongTask, ContractWrong).map(reason => (Raise(reason), Raised(NoPayload)))
  pure val taskLine: Line[TaskKey, TaskMove] = Map(
    Sent(NoPayload) -> { owes: Assignee, moves: Set((Next, Working(NoPayload))) },
    Working(NoPayload) -> { owes: Assignee,
      moves: Set((Next, ReadyToReview(NoPayload)), (Restart, Sent(NoPayload))).union(raises) },
    ReadyToReview(NoPayload) -> { owes: Engine, moves: Set((Next, Reviewing(NoPayload))) },
    Reviewing(NoPayload) -> { owes: Reviewer,
      moves: Set((Next, Reviewing(NoPayload)), (ReleaseTaskReview, Reviewing(NoPayload)), (Next, Done(NoPayload)), (Back, Working(NoPayload)),
        (Recheck, ReadyToReview(NoPayload))).union(raises) },
    Done(NoPayload) -> { owes: NoDuty, moves: Set() },
    Raised(NoPayload) -> { owes: NoDuty, moves: Set() }
  )
  pure def taskPhase(task: Task): TaskKey = match task {
    | Sent(_) => Sent(NoPayload)
    | Working(_) => Working(NoPayload)
    | ReadyToReview(_) => ReadyToReview(NoPayload)
    | Reviewing(_) => Reviewing(NoPayload)
    | Done(_) => Done(NoPayload)
    | Raised(_) => Raised(NoPayload)
  }
  pure def taskMove(task: Task, move: TaskMove, destination: Task): Task =
    if (allows(taskLine, taskPhase(task), move, taskPhase(destination))) destination else task

  pure val newTask: Task = Sent({ last: 0, retries: 0, pointedOut: Set() })
  pure def beginWork(task: Task, session: int): Task = match task {
    | Sent(sent) => taskMove(task, Next, Working({
        number: sent.last + 1, session: session, retries: sent.retries, pointedOut: sent.pointedOut
      }))
    | _ => task
  }
  pure def reportResult(task: Task, attempt: int, session: int, result: int): Task = match task {
    | Working(work) => if (work.number == attempt and work.session == session)
        taskMove(task, Next, ReadyToReview({ result: result, attempt: work }))
      else task
    | _ => task
  }
  pure def enterReview(task: Task, commands: List[Outcome]): Task = match task {
    | ReadyToReview(result) => taskMove(task, Next, Reviewing({
        result: result, commands: commands, review: Waiting
      }))
    | _ => task
  }
  pure def startReview(task: Task, by: int): Task = match task {
    | Reviewing(input) => if (input.review == Waiting)
        taskMove(task, Next, Reviewing({ ...input, review: By(by) }))
      else task
    | _ => task
  }

  pure def checked(commands: List[Outcome], reports: List[Outcome], expected: Set[int]): bool = {
    val outcomes = commands.concat(reports)
    outcomes.length() == expected.size() and
      outcomes.foldl(Set(), (seen, outcome) => seen.union(Set(outcome.rule))) == expected and
      outcomes.foldl(true, (valid, outcome) => valid and outcome.evidence)
  }
  pure def broken(outcomes: List[Outcome]): Set[int] =
    outcomes.foldl(Set(), (hits, outcome) => if (outcome.breaks) hits.union(Set(outcome.rule)) else hits)
  pure def judgement(command: List[Outcome], report: List[Outcome], finding: bool,
                     contractWrong: bool, known: Set[int], attempt: Attempt, limit: int): TaskMove = {
    val breaks = broken(command.concat(report)).exclude(known)
    if (contractWrong) Raise(ContractWrong)
    else if (finding) Raise(NoRule)
    else if (breaks == Set()) Next
    else if (breaks.intersect(attempt.pointedOut) != Set()) Raise(Misses)
    else if (attempt.retries >= limit) Raise(Tries)
    else Back
  }
  pure def reviewTask(task: Task, by: int, reports: List[Outcome], expected: Set[int],
                      finding: bool, contractWrong: bool, known: Set[int], limit: int,
                      checkEvidence: bool): Task = match task {
    | Reviewing(input) =>
      if (input.review != By(by) or (checkEvidence and not(checked(input.commands, reports, expected)))) task
      else {
        val attempt = input.result.attempt
        val derived = judgement(input.commands, reports, finding, contractWrong, known, attempt, limit)
        match derived {
          | Next => taskMove(task, derived, Done({ result: input.result, outcomes: input.commands.concat(reports) }))
          | Back => taskMove(task, derived, Working({
              ...attempt, retries: attempt.retries + 1,
              pointedOut: attempt.pointedOut.union(broken(input.commands.concat(reports)).exclude(known))
            }))
          | Raise(reason) => taskMove(task, derived, Raised(reason))
          | Restart => task
          | ReleaseTaskReview => task
          | Recheck => task
        }
      }
    | _ => task
  }
  pure def restartTask(task: Task, session: int): Task = match task {
    | Working(attempt) => if (attempt.session == session)
        taskMove(task, Restart, Sent({
          last: attempt.number, retries: attempt.retries, pointedOut: attempt.pointedOut
        }))
      else task
    | _ => task
  }
  pure def releaseTaskReview(task: Task, staff: int): Task = match task {
    | Reviewing(input) => if (input.review == By(staff))
        taskMove(task, ReleaseTaskReview, Reviewing({ ...input, review: Waiting }))
      else task
    | _ => task
  }
  type ProposalPhase[draft, review] =
    Drafting(draft) | ProposalReview(review) | WaitingForOwner(draft) | Accepted(draft) | Removed
  type Proposal = ProposalPhase[int, { draft: int, review: Review }]
  type ProposalKey = ProposalPhase[PhaseKey, PhaseKey]
  type ProposalMove = ProposalNext | Submit | SendBack | Accept | Remove | ReleaseProposalReview
  pure val proposalLine: Line[ProposalKey, ProposalMove] = Map(
    Drafting(NoPayload) -> { owes: Proposer, moves: Set((Submit, ProposalReview(NoPayload)), (Submit, WaitingForOwner(NoPayload)),
      (Accept, Accepted(NoPayload))) },
    ProposalReview(NoPayload) -> { owes: Reviewer, moves: Set((ProposalNext, ProposalReview(NoPayload)), (ReleaseProposalReview, ProposalReview(NoPayload)),
      (ProposalNext, WaitingForOwner(NoPayload)), (ProposalNext, Accepted(NoPayload)), (SendBack, Drafting(NoPayload))) },
    WaitingForOwner(NoPayload) -> { owes: Owner, moves: Set((SendBack, Drafting(NoPayload)),
      (Accept, Accepted(NoPayload)), (Remove, Removed)) },
    Accepted(NoPayload) -> { owes: NoDuty, moves: Set() },
    Removed -> { owes: NoDuty, moves: Set() }
  )
  pure def proposalPhase(proposal: Proposal): ProposalKey = match proposal {
    | Drafting(_) => Drafting(NoPayload)
    | ProposalReview(_) => ProposalReview(NoPayload)
    | WaitingForOwner(_) => WaitingForOwner(NoPayload)
    | Accepted(_) => Accepted(NoPayload)
    | Removed => Removed
  }
  pure def proposalMove(proposal: Proposal, move: ProposalMove, destination: Proposal): Proposal =
    if (allows(proposalLine, proposalPhase(proposal), move, proposalPhase(destination))) destination else proposal

  pure def submit(proposal: Proposal): Proposal = match proposal {
    | Drafting(draft) => proposalMove(proposal, Submit, ProposalReview({ draft: draft, review: Waiting }))
    | _ => proposal
  }
  // An onboarding draft goes straight to the owner: no fresh review serves it.
  pure def submitToOwner(proposal: Proposal): Proposal = match proposal {
    | Drafting(draft) => proposalMove(proposal, Submit, WaitingForOwner(draft))
    | _ => proposal
  }
  pure def reviewProposal(proposal: Proposal, by: int): Proposal = match proposal {
    | ProposalReview(input) => if (input.review == Waiting)
        proposalMove(proposal, ProposalNext, ProposalReview({ ...input, review: By(by) }))
      else proposal
    | _ => proposal
  }
  // A hold accepts a Minor change on its review and sends a Major one to the owner.
  pure def proposalFacts(proposal: Proposal, by: int, holds: bool, risk: Risk): Proposal = match proposal {
    | ProposalReview(input) => if (input.review != By(by)) proposal
      else if (holds) proposalMove(proposal, ProposalNext,
        if (risk == Minor) Accepted(input.draft) else WaitingForOwner(input.draft))
      else proposalMove(proposal, SendBack, Drafting(input.draft))
    | _ => proposal
  }
  pure def ownerChoice(proposal: Proposal, actor: int, owner: int, draft: int, choice: ProposalMove): Proposal =
    if (actor != owner or proposal != WaitingForOwner(draft)) proposal
    else match choice {
      | Accept => proposalMove(proposal, choice, Accepted(draft))
      | Remove => proposalMove(proposal, choice, Removed)
      | SendBack => proposalMove(proposal, choice, Drafting(draft + 1))
      | _ => proposal
    }
  pure def releaseProposalReview(proposal: Proposal, staff: int): Proposal = match proposal {
    | ProposalReview(input) => if (input.review == By(staff))
        proposalMove(proposal, ReleaseProposalReview, ProposalReview({ ...input, review: Waiting }))
      else proposal
    | _ => proposal
  }

}

// The wait line: the real task phases and the party that owes each move ending a wait.
// It mirrors `src/domain/project/events.ts`: `ReadyToReview` is the Engine step before
// `Reviewing`, `Done` keeps its Engine back moves, and `Split`/`Raised`/`Dropped` are real.
// `Reviewing.back` carries the reviewer's return; `Reviewing.recheck` is the engine's
// newer-basis move, so that row names Engine for both recheck destinations.
// `owes` is the row's default/effective party; every edge also carries its own `by` duty, so
// a state with several actors (`Raised`) names each one. `Blocked` is a model-local overlay
// for the dead-end probe: the edge into it names its proposer, while `Blocked` itself owes
// nobody and has no move. The task and proposal models above are smaller than the engine line,
// so this table is separate rather than imported from `taskLine`.
module waitLine {
  type WaitPhase = Sent | Working | ReadyToReview | Reviewing | Done | Split | Raised | Requested | Dropped | Blocked
  type WaitDuty = Assignee | Reviewer | Sender | Engine | Pipeline | Owner | Staff | NoDuty
  type WaitMove = { to: WaitPhase, by: WaitDuty }
  type WaitRow = { owes: WaitDuty, moves: Set[WaitMove] }
  pure val waitLine: WaitPhase -> WaitRow = Map(
    Sent -> { owes: Assignee, moves: Set(
      { to: Working, by: Assignee }, { to: Split, by: Sender },
      { to: Dropped, by: Sender }, { to: Sent, by: Owner },
      { to: Raised, by: Assignee }) },
    Working -> { owes: Assignee, moves: Set(
      { to: Working, by: Assignee }, { to: Working, by: Owner },
      { to: ReadyToReview, by: Assignee },
      { to: Sent, by: Engine }, { to: Requested, by: Sender },
      { to: Requested, by: Engine },
      { to: Raised, by: Assignee }) },
    ReadyToReview -> { owes: Engine, moves: Set(
      { to: Reviewing, by: Engine }, { to: Split, by: Engine },
      { to: ReadyToReview, by: Engine }, { to: Dropped, by: Sender }) },
    Reviewing -> { owes: Reviewer, moves: Set(
      { to: Reviewing, by: Engine }, { to: Requested, by: Sender },
      { to: Dropped, by: Sender }, { to: Done, by: Reviewer },
      { to: Working, by: Reviewer }, { to: Split, by: Reviewer },
      { to: Sent, by: Reviewer }, { to: Split, by: Engine },
      { to: ReadyToReview, by: Engine },
      { to: Raised, by: Reviewer }, { to: Blocked, by: Reviewer }) },
    Done -> { owes: NoDuty, moves: Set(
      { to: Sent, by: Engine }, { to: Split, by: Engine },
      { to: ReadyToReview, by: Engine }) },
    Split -> { owes: Sender, moves: Set(
      { to: Dropped, by: Sender }, { to: ReadyToReview, by: Engine },
      { to: Split, by: Sender }, { to: Split, by: Owner },
      { to: Raised, by: Engine }) },
    Raised -> { owes: NoDuty, moves: Set(
      { to: Split, by: Sender }, { to: Sent, by: Sender },
      { to: Raised, by: Pipeline }, { to: Sent, by: Pipeline },
      { to: Sent, by: Engine }, { to: ReadyToReview, by: Engine },
      { to: Split, by: Engine }, { to: Done, by: Owner },
      { to: Sent, by: Owner }, { to: Split, by: Owner },
      { to: Dropped, by: Sender }) },
    Requested -> { owes: NoDuty, moves: Set(
      { to: Dropped, by: Staff }, { to: Raised, by: Staff },
      { to: Dropped, by: Engine },
      { to: Raised, by: Engine }) },
    Dropped -> { owes: NoDuty, moves: Set({ to: Dropped, by: Sender }) },
    Blocked -> { owes: NoDuty, moves: Set() }
  )
  // A dropped task that still misses its attempt's finding owes the sender the settle move,
  // so Dropped now waits like the other rows; a settled Dropped simply never takes it.
  pure def waitingIn(phase: WaitPhase): bool = phase == Blocked or waitMoves(phase).size() > 0
  pure def waitOwed(phase: WaitPhase): WaitDuty = waitLine.get(phase).owes
  pure def waitMoves(phase: WaitPhase): Set[WaitPhase] = waitLine.get(phase).moves.map(move => move.to)
  pure def waitOwned(phase: WaitPhase): bool =
    waitLine.get(phase).moves.size() > 0 and
      waitLine.get(phase).moves.forall(move => move.by != NoDuty)
}

// The one derivation of the four task answers the engine, the page and the replay share:
// which attempt is unsettled (and which one a report or a drop must account for), who owes
// the next move (and whether a move is possible for each authority), whether a Sent part may
// start, and why it waits. The checks import this module; none restates a rule. The flags
// are mechanism parameters (a finding settles, a requested stop names its staff, a Serial
// Result needs Done, the host queue blocks); a check passes the true rules and its mutant
// flips exactly one. `wait = WReady` means no staff-session block, not that nobody owes a
// move: Raised, Split and Done keep line parties but no staff wait.
module derivation {
  import waitLine.* from "./lines"

  const settlesFound: bool
  const settlesRetained: bool
  const requestedOwesNone: bool
  const resultNeedsDone: bool
  const queueBlocks: bool

  type DPhase =
    | DSent | DWorking | DReadyToReview | DReviewing | DDone | DSplit | DRaised | DRequested | DDropped
  type DWork = DLeaf | DParent
  type DAttempt = NoAttempt | Attempted(int)
  type DCarried = NoCarry | Carried(int)
  type DCause = CBrief | CWork
  type DStopWork = WorkAttempt | WorkReview
  type DMembership = CurrentMember | ReplacedMember
  type DParentKind = NoParent | SplitParent | StaleParent | OtherParent | PreviousParent
  type DOrder = Independent | SerialFinished | SerialResult | Parallel
  type DPrior =
    | NoPrior | PriorDone | PriorDroppedSettled | PriorDroppedUnsettled
    | PriorOpen | PriorOpenUnsettled | PriorMissing | PriorUnread
  type DSession = SessionLive | SessionPaused | SessionStarting | SessionEnded | SessionMissing
  type DReason =
    | RTries | RMisses | RNoRule | RTooBig | RWrongTask | RInterference | RContractWrong
  type DParty = PartyAssignee | PartyReviewer | PartySender | PartyEngine | PartyPipeline | PartyOwner | PartyStaff | PartyNone
  type DAdmission = AReady | APredecessor | AContract | AReplaced
  type TaskRef = Subject | Blocker | Parent
  type DWait =
    | WReady | WReplaced | WPredecessor(TaskRef) | WContract(TaskRef) | WReviewQueue
    | WCapacity | WPaused | WNoSession | WUnsettled(int)

  // What the four questions read. The fixture builds a real Project/Task from these fields;
  // the model never reads the fixture. `outer` names a second Split ancestor's attempt for
  // the depth witness; `previous`/`observed`/`retained` are the carried results the journal
  // keeps by value.
  type Facts = {
    phase: DPhase, taskWork: DWork, membership: DMembership, parent: DParentKind,
    attempt: int, own: DAttempt, previous: DCarried, observed: DCarried, retained: DCarried,
    found: bool, cause: DCause, feedbackCarried: bool, inherited: DAttempt, outer: int,
    order: DOrder, prior: DPrior, contract: bool,
    work: DStopWork, reason: DReason, fixPending: bool, fixDue: bool,
    fixGuidance: bool, contractFixDue: bool, ownerEligible: bool,
    reviewWaiting: bool, collected: bool, nested: bool,
    assigneeSession: DSession, reviewerSession: DSession,
    capacity: bool, queue: bool, senderHuman: bool, senderLive: bool,
  }

  pure def waitPhase(phase: DPhase): WaitPhase = match phase {
    | DSent => Sent | DWorking => Working | DReadyToReview => ReadyToReview
    | DReviewing => Reviewing | DDone => Done | DSplit => Split
    | DRaised => Raised | DRequested => Requested | DDropped => Dropped
  }

  // The one settlement predicate: a carried result or finding names the exact attempt it
  // reports, never a later or earlier one. A finding settles only when the mechanism says a
  // raise's or drop's finding counts (9B M1); the mutant forgets that. A raise's finding
  // settles the raised attempt only for a Brief cause, where it observes that attempt; a Work
  // raise's finding observes the attempt it replaced, so the raised attempt stays unsettled.
  pure def carried(value: DCarried, attempt: int): bool = value == Carried(attempt)
  pure def settled(facts: Facts, attempt: int): bool = match facts.phase {
    | DDropped => (settlesFound and facts.found) or (settlesRetained and carried(facts.observed, attempt))
    | DRaised => (settlesFound and facts.cause == CBrief and facts.found) or
      (settlesRetained and carried(facts.retained, attempt))
    | _ => carried(facts.previous, attempt)
  }
  pure def ownSettles(facts: Facts, n: int): DAttempt =
    if (settled(facts, n)) NoAttempt else Attempted(n)
  pure def ownUnsettled(facts: Facts): DAttempt =
    if (facts.phase == DSent or facts.phase == DDropped)
      (match facts.own {
        | NoAttempt => NoAttempt
        | Attempted(n) => ownSettles(facts, n)
      })
    else NoAttempt

  // "This attempt came back from review" is its own review feedback plus the reviewed result
  // it keeps as `previous`. A later attempt that merely carries the feedback names an earlier
  // attempt, so a crash before its report still owes the observation.
  pure def returned(facts: Facts): bool =
    facts.feedbackCarried and match facts.previous {
      | NoCarry => false
      | Carried(n) => n == facts.attempt
    }
  // The earlier attempt a result or a raise must account for. A Working report names the
  // attempt it replaced, except a review return: review hands the same attempt back on the
  // spot, so the earlier attempt was already observed when it began. A later attempt that
  // merely carries that review feedback names a different attempt, so a crash before its
  // report still owes the observation. A Brief raise's finding observes the attempt it names;
  // a Work raise's finding observes the attempt it replaced, so the raised attempt stays.
  // Otherwise the own record is read and the nearest Split ancestor's attempt is inherited.
  pure def ownOrInherited(facts: Facts, n: int, settledOwn: bool): DAttempt =
    if (settledOwn) facts.inherited else Attempted(n)
  // The effective answer a page or a replay uses: a replaced task is off the line, and a
  // dropped task's settle move asks the same attempt its own record holds. `ownUnsettled`
  // keeps the raw record answer for a replaced part's history.
  pure def observe(facts: Facts): DAttempt =
    if (facts.membership == ReplacedMember) NoAttempt
    else if (facts.phase == DDropped) ownUnsettled(facts)
    else match facts.phase {
    | DWorking => {
        val prior = facts.attempt - 1
        if (returned(facts)) facts.inherited
        else if (prior >= 1 and not(carried(facts.previous, prior))) Attempted(prior) else facts.inherited
      }
    | DSent => match facts.own {
        | NoAttempt => facts.inherited
        | Attempted(n) => ownOrInherited(facts, n, settled(facts, n))
      }
    | DRaised =>
        if (settlesFound and facts.cause == CBrief and facts.found) NoAttempt
        else (match facts.own {
          | NoAttempt => facts.inherited
          | Attempted(n) => ownOrInherited(facts, n, carried(facts.retained, n))
        })
    | DSplit => match facts.own {
        | NoAttempt => facts.inherited
        | Attempted(_) => facts.own
      }
    | _ => facts.inherited
  }

  // The attempt a drop settles. A Working drop ends the current attempt; a report accounts
  // for the one it replaced. An already dropped task does not ask again; a started result
  // being dropped asks what it found. Every other phase reads the same record as observe.
  pure def drop(facts: Facts): DAttempt =
    if (facts.membership == ReplacedMember) NoAttempt
    else if (facts.phase == DDropped) ownUnsettled(facts)
    else match facts.phase {
    | DDropped => ownUnsettled(facts)
    | DWorking => if (facts.attempt >= 1) Attempted(facts.attempt) else NoAttempt
    | DReadyToReview =>
      if (facts.collected) facts.inherited
      else if (facts.attempt >= 1) Attempted(facts.attempt) else facts.inherited
    | DReviewing =>
      if (facts.collected) facts.inherited
      else if (facts.attempt >= 1) Attempted(facts.attempt) else facts.inherited
    | _ => observe(facts)
  }

  // Membership, parent partition, read, order and contract: the exact gate the engine checks
  // on the move out of Sent. Observation waits are a separate start refusal below.
  pure def serialFinishedReady(prior: DPrior): bool = match prior {
    | NoPrior => true | PriorDone => true | PriorDroppedSettled => true
    | PriorDroppedUnsettled => true | PriorOpen => false | PriorOpenUnsettled => false
    | PriorMissing => false | PriorUnread => false
  }
  pure def serialResultReady(prior: DPrior): bool = match prior {
    | PriorDone => true
    | PriorDroppedSettled => not(resultNeedsDone)
    | PriorDroppedUnsettled => not(resultNeedsDone)
    | _ => false
  }
  pure def splitAdmission(facts: Facts): DAdmission = match facts.order {
    | Independent => AReady
    | Parallel => if (facts.contract) AReady else AContract
    | SerialFinished => if (serialFinishedReady(facts.prior)) AReady else APredecessor
    | SerialResult => if (serialResultReady(facts.prior)) AReady else APredecessor
  }
  pure def admission(facts: Facts): DAdmission =
    if (facts.membership == ReplacedMember) AReplaced
    else (match facts.parent {
      | NoParent => AReady
      | OtherParent => APredecessor
      | StaleParent => APredecessor
      | PreviousParent => AReplaced
      | SplitParent => splitAdmission(facts)
    })
  pure def observationWait(facts: Facts): Set[TaskRef] =
    if (facts.membership == CurrentMember and facts.parent == SplitParent and
      facts.order == SerialFinished and facts.prior == PriorDroppedUnsettled)
    (Set(Blocker)) else Set()
  pure def mayStart(facts: Facts): bool =
    admission(facts) == AReady and observationWait(facts).size() == 0

  pure def nextSession(facts: Facts): DSession =
    if (facts.phase == DSent or facts.phase == DWorking) facts.assigneeSession
    else if (facts.phase == DReviewing) facts.reviewerSession
    else SessionLive

  pure def workingWait(facts: Facts): DWait = match observe(facts) {
    | NoAttempt => WReady
    | Attempted(n) => WUnsettled(n)
  }
  pure def waitAfterAdmission(facts: Facts): DWait =
    if (queueBlocks and facts.queue and facts.phase == DReviewing and facts.reviewWaiting) WReviewQueue
    else if (nextSession(facts) == SessionPaused) WPaused
    else if ((facts.phase == DSent or (facts.phase == DReviewing and facts.reviewWaiting)) and
      nextSession(facts) != SessionLive) WNoSession
    else if (facts.phase == DReviewing and facts.reviewWaiting and not(facts.capacity)) WCapacity
    else if (facts.phase == DWorking and observe(facts) != NoAttempt) workingWait(facts)
    else WReady

  // The code's WaitReason order: admission, Dropped, Sent predecessor/contract/observation,
  // host queue, paused, no session, capacity, working observation, ready.
  pure def wait(facts: Facts): DWait =
    if (admission(facts) == AReplaced) WReplaced
    else if (facts.phase == DDropped) (match ownUnsettled(facts) {
      | NoAttempt => WReady
      | Attempted(n) => WUnsettled(n)
    })
    else if (facts.phase == DSent)
      (if (admission(facts) == APredecessor) WPredecessor(Blocker)
      else if (admission(facts) == AContract) WContract(Parent)
      else if (observationWait(facts).size() > 0) WPredecessor(Blocker)
      else waitAfterAdmission(facts))
    else waitAfterAdmission(facts)

  pure def engineEdge(facts: Facts): bool = match facts.phase {
    | DWorking => true | DReadyToReview => true | DReviewing => true
    | DDone => true | DSplit => true | DRaised => true | DRequested => true
    | _ => false
  }
  pure def assigneePossible(facts: Facts): bool =
    (facts.phase == DSent and admission(facts) == AReady and observationWait(facts).size() == 0 and
      facts.assigneeSession == SessionLive) or
    (facts.phase == DWorking and facts.assigneeSession == SessionLive)
  pure def reviewerPossible(facts: Facts): bool =
    facts.phase == DReviewing and facts.reviewWaiting and facts.reviewerSession == SessionLive and
      facts.capacity and (not(queueBlocks) or not(facts.queue))
  pure def staffPossible(facts: Facts): bool =
    facts.phase == DRequested and
      ((facts.work == WorkAttempt and facts.assigneeSession == SessionLive) or
        (facts.work == WorkReview and facts.reviewerSession == SessionLive))
  pure def senderPossible(facts: Facts): bool =
    (facts.phase == DSent and admission(facts) == AContract and facts.senderLive) or
    (facts.phase == DRaised and
      (facts.reason == RTooBig or facts.reason == RWrongTask or facts.reason == RInterference) and
      facts.senderLive) or
    // A leaf raised for a broken promise names the parent role that drafts the replacement
    // contract; the fix is not the pipeline's DraftFix, so it has its own fact.
    (facts.phase == DRaised and facts.taskWork == DLeaf and facts.reason == RContractWrong and
      facts.contractFixDue and facts.senderLive) or
    (facts.phase == DDropped and ownUnsettled(facts) != NoAttempt and facts.senderLive)
  pure def ownerPossible(facts: Facts): bool =
    // The owner chooses a raised result as is. A root's human owner is also the sender and
    // may splice its brief even while a fix waits; an eligible owner (a child) may only
    // take the result as is, so a pending fix still holds that choice.
    (facts.phase == DRaised and
      ((facts.senderHuman and
        (not(facts.fixPending) or facts.reason == RTooBig or facts.reason == RWrongTask or
          facts.reason == RInterference)) or
       (not(facts.fixPending) and facts.ownerEligible))) or
    (facts.phase == DDropped and ownUnsettled(facts) != NoAttempt and facts.senderHuman)
  pure def possible(facts: Facts, party: DParty): bool =
    if (facts.membership == ReplacedMember) false
    else if (party == PartyEngine) engineEdge(facts)
    else if (party == PartyOwner) ownerPossible(facts)
    else if (party == PartyAssignee) assigneePossible(facts)
    else if (party == PartyReviewer) reviewerPossible(facts)
    else if (party == PartyStaff) staffPossible(facts)
    else if (party == PartySender) senderPossible(facts)
    else if (party == PartyPipeline) facts.fixDue
    else false
  pure val authorities = Set(PartyOwner, PartyAssignee, PartyReviewer, PartySender, PartyPipeline, PartyEngine, PartyStaff)
  pure def possibleParties(facts: Facts): Set[DParty] =
    authorities.filter(party => possible(facts, party))

  // The by-duty set of the wait line, narrowed by a Dropped task's own finding; a
  // Replaced task owes nobody.
  pure def parties(facts: Facts): Set[DParty] =
    if (facts.membership == ReplacedMember) Set()
    else if (facts.phase == DDropped)
      (if (ownUnsettled(facts) != NoAttempt) Set(PartySender) else Set())
    else waitLine.get(waitPhase(facts.phase)).moves.map(move => party(move.by))

  pure def party(duty: WaitDuty): DParty = match duty {
    | Assignee => PartyAssignee | Reviewer => PartyReviewer | Sender => PartySender
    | Engine => PartyEngine | Pipeline => PartyPipeline | Owner => PartyOwner
    | Staff => PartyStaff | NoDuty => PartyNone
  }
  pure def requestedDuty: DParty = PartyStaff
  pure def defaultOwed(facts: Facts): DParty =
    if (facts.membership == ReplacedMember) PartyNone
    else if (facts.phase == DRequested)
      (if (requestedOwesNone) PartyNone else requestedDuty)
    else if (facts.phase == DDropped)
      (if (ownUnsettled(facts) != NoAttempt) PartySender else PartyNone)
    else party(waitLine.get(waitPhase(facts.phase)).owes)

  type UnsettledAnswers = { own: DAttempt, observe: DAttempt, drop: DAttempt }
  type OwesAnswers = { owed: DParty, parties: Set[DParty], possible: Set[DParty] }
  type AdmissionAnswers = { admission: DAdmission, observationWait: Set[TaskRef], mayStart: bool }
  type WaitAnswers = { reason: DWait }

  pure def unsettledAnswers(facts: Facts): UnsettledAnswers =
    { own: ownUnsettled(facts), observe: observe(facts), drop: drop(facts) }
  pure def owesAnswers(facts: Facts): OwesAnswers =
    { owed: defaultOwed(facts), parties: parties(facts), possible: possibleParties(facts) }
  pure def admissionAnswers(facts: Facts): AdmissionAnswers =
    { admission: admission(facts), observationWait: observationWait(facts), mayStart: mayStart(facts) }
  pure def waitAnswers(facts: Facts): WaitAnswers = { reason: wait(facts) }

  pure val baseFacts: Facts = {
    phase: DSent, taskWork: DLeaf, membership: CurrentMember, parent: NoParent,
    attempt: 0, own: NoAttempt, previous: NoCarry, observed: NoCarry, retained: NoCarry,
    found: false, cause: CWork, feedbackCarried: false, inherited: NoAttempt, outer: 0,
    order: Independent, prior: NoPrior, contract: false,
    work: WorkAttempt, reason: RNoRule, fixPending: false, fixDue: false,
    fixGuidance: false, contractFixDue: false, ownerEligible: false,
    reviewWaiting: false, collected: false, nested: false,
    assigneeSession: SessionLive, reviewerSession: SessionLive,
    capacity: true, queue: false, senderHuman: true, senderLive: true,
  }

  // A child's sender is the parent role's staff; a root's sender is the human owner.
  pure val childFacts: Facts = { ...baseFacts, senderHuman: false, senderLive: true }
  pure val working: Facts = { ...baseFacts, phase: DWorking, attempt: 1 }
  pure val droppedOpen: Facts = { ...baseFacts, phase: DDropped }
  pure val raised: Facts = { ...baseFacts, phase: DRaised, own: Attempted(1), cause: CWork }
  // A Brief raise's own finding settles the raised attempt; a Work raise's found is the
  // earlier attempt's observation and never settles the attempt it reports.
  pure val raisedBrief: Facts = { ...raised, cause: CBrief, reason: RTooBig }
  pure val splitParent: Facts = { ...baseFacts, phase: DSplit, taskWork: DParent, own: Attempted(1) }

}
