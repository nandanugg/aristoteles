module directReturn {
  type Task = Whole | Segment | OtherSegment | Piece | OtherPiece
  type Position = SegmentDone | OlderSegment | OtherSegmentDone | PieceDone | OlderPiece | OtherPieceDone
  type Ref = { task: Task, doneIn: Position }
  type Line = | CitedLine
  type Citation = Exact(Ref) | Unpinned
  type Report = { basis: Ref, citation: Citation }
  type Evidence = { through: Ref, source: Ref, line: Line }
  type Session = Live | Paused | Ended
  type Phase = Reviewing | Split | Working | Done(Position) | Sent
  type Move = WholeBack | SegmentBack(Evidence) | PieceBack(Evidence)
  type Delivery = Complete | AfterWhole | AfterSegment
  type Refusal = StaleSegment | StalePiece | Ambiguous | MissingSegment | MissingPiece | PausedExecutor

  pure val segment = { task: Segment, doneIn: SegmentDone }
  pure val sibling = { task: OtherSegment, doneIn: OtherSegmentDone }
  pure val piece = { task: Piece, doneIn: PieceDone }
  pure val other = { task: OtherPiece, doneIn: OtherPieceDone }
  pure val earlier = { task: Piece, doneIn: OlderPiece }
  pure val priorSegment = { task: Segment, doneIn: OlderSegment }
  pure val rootBasis = Set(segment, sibling)
  pure val collected = Map(segment -> Set(piece, other), sibling -> Set())
  pure val correct = { through: segment, source: piece, line: CitedLine }
  pure val opening = Map(Whole -> Reviewing, Segment -> Done(SegmentDone), OtherSegment -> Done(OtherSegmentDone),
    Piece -> Done(PieceDone), OtherPiece -> Done(OtherPieceDone))

  // The fixture has two occurrences of the same quoted line in this T2.
  pure def routes(report: Report): Set[Evidence] =
    if (not(rootBasis.contains(report.basis))) Set()
    else {
      val inputs = collected.get(report.basis)
      val matching = match report.citation {
        | Exact(source) => inputs.intersect(Set(source))
        | Unpinned => inputs
      }
      matching.map(source => { through: report.basis, source: source, line: CitedLine })
    }

  pure def fresh(tasks: Task -> Phase, ref: Ref): bool = tasks.get(ref.task) == Done(ref.doneIn)

  // These are distinct Task events. The caller validates the evidence and batch before append.
  // A live executor resumes its own attempt; an ended one starts fresh from Sent.
  pure def applyBack(tasks: Task -> Phase, move: Move, session: Session): Task -> Phase = match move {
    | WholeBack => if (tasks.get(Whole) == Reviewing) tasks.set(Whole, Split) else tasks
    | SegmentBack(evidence) =>
      if (fresh(tasks, evidence.through)) tasks.set(evidence.through.task, Split) else tasks
    | PieceBack(evidence) =>
      if (tasks.get(evidence.through.task) == Split)
        tasks.set(evidence.source.task, if (session == Live) Working else Sent) else tasks
  }
}
