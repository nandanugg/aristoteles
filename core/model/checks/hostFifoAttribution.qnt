// A completed grouped report files every member's fact under that member. The completion
// is atomic here, so only attribution is under test.
module hostFifoAttribution {
  import hostFifoReportCase(atomic = true, attributed = true).* from "./hostFifoReport"
}
// Flattened facts: the group's facts all land on the first member.
module hostFifoAttributionMutant {
  import hostFifoReportCase(atomic = true, attributed = false).* from "./hostFifoReport"
}
