// The order of the host's derived review FIFO. Each check imports these helpers.
module hostQueue {
  pure def member(history: List[int], id: int): bool =
    history.foldl(false, (found, other) => found or other == id)

  // No review opens twice.
  pure def unique(history: List[int]): bool =
    history.indices().forall(i => history.indices().forall(j => i == j or history[i] != history[j]))

  pure def indexOf(history: List[int], id: int): int =
    history.foldl((0, -1), (acc, other) =>
      (acc._1 + 1, if (acc._2 < 0 and other == id) acc._1 else acc._2))._2

  // x opened before y whenever y opened at all.
  pure def precedes(history: List[int], x: int, y: int): bool = {
    val yIndex = indexOf(history, y)
    yIndex < 0 or (indexOf(history, x) >= 0 and indexOf(history, x) < yIndex)
  }
}
