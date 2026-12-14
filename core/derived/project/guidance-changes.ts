// The derived view of a guidance change: which Done work reopens, the basis it
// carries, and whether an open recheck has been superseded.
export {
  affectedDone, completedResultOf, latestApplicable, recheckPhaseOf, recheckPlan, recheckUnaffected, staleCollection, supersedePlan, supersededRecheck,
  type Collection, type RecheckPlan,
} from '../../state/guidance-changes.ts'
export {
  directionInLineage, guidanceDiff, latestDirection, outcomesFor, promptOutcomes,
  type GuidanceDiff, type Lineage,
} from '../../schema/project.ts'
