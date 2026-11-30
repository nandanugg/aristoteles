// A group keeps one queue place: its oldest member's entry. The dispatch is batched here,
// so only the queue order is under test.
module hostFifoQueueOrder {
  import hostFifoGroupingCase(batched = true, ordered = true).* from "./hostFifoGrouping"
}
// The group takes its newest member's entry, so an unrelated review that arrived between
// its members opens first.
module hostFifoQueueOrderMutant {
  import hostFifoGroupingCase(batched = true, ordered = false).* from "./hostFifoGrouping"
}
