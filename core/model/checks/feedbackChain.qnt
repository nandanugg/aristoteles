module feedbackChainCase {
  import directReturn.* from "../direct-return"
  const checkLeaf: bool
  var state: { session: Session, tasks: Task -> Phase, batch: List[Move], refused: Set[Refusal] }
  pure def piecePhase(executor: Session): Phase = if (executor == Live) Working else Sent
  pure def repaired(executor: Session): Task -> Phase =
    opening.set(Whole, Split).set(Segment, Split).set(Piece, piecePhase(executor))
  action init = {
    nondet session = Set(Live, Paused, Ended).oneOf()
    state' = { session: session, tasks: opening, batch: [], refused: Set() }
  }
  action back = {
    nondet basis = Set(segment, priorSegment).oneOf()
    nondet citation = Set(Exact(piece), Exact(earlier), Unpinned).oneOf()
    nondet delivery = Set(Complete, AfterWhole, AfterSegment).oneOf()
    val candidates = routes({ basis: basis, citation: citation })
    val evidence = candidates.fold(correct, (_, candidate) => candidate)
    val pair = [WholeBack, SegmentBack(evidence)]
    val full = pair.append(PieceBack(evidence))
    val supplied = match delivery {
      | Complete => full
      | AfterWhole => [WholeBack]
      | AfterSegment => pair
    }
    all { state.tasks.get(Whole) == Reviewing,
      state' = if (candidates.size() > 1) { ...state, refused: state.refused.union(Set(Ambiguous)) }
        else if (candidates.size() != 1 or not(fresh(state.tasks, evidence.through)) or not(fresh(state.tasks, evidence.source)))
          { ...state, refused: state.refused.union(Set(if (basis == priorSegment) StaleSegment else StalePiece)) }
        else if (state.session == Paused) { ...state, refused: state.refused.union(Set(PausedExecutor)) }
        else if (delivery == AfterWhole) { ...state, refused: state.refused.union(Set(MissingSegment)) }
        else if (checkLeaf and delivery == AfterSegment) { ...state, refused: state.refused.union(Set(MissingPiece)) }
        else { ...state, batch: supplied,
          tasks: supplied.foldl(state.tasks, (tasks, move) => applyBack(tasks, move, state.session)) } }
  }
  action step = any { back, state' = state }
  pure val entire = [WholeBack, SegmentBack(correct), PieceBack(correct)]
  val Safety = if (state.batch == []) state.tasks == opening
    else state.session != Paused and state.batch == entire and state.tasks == repaired(state.session)
  val Success = state.batch == entire
  val Fault = state.batch == [] and Set(Ambiguous, StaleSegment, StalePiece, MissingSegment, MissingPiece).subseteq(state.refused)
}
module feedbackChain { import feedbackChainCase(checkLeaf = true).* from "./feedbackChain" }
module feedbackChainMutant { import feedbackChainCase(checkLeaf = false).* from "./feedbackChain" }
