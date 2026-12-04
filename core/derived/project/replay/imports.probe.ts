// The code derivations the conformance compares, imported through one door so a caller
// cannot compare only one of two paths by accident.
export {
  attemptToDrop, attemptToObserve, observationWaits, taskAdmission, taskMembership, taskStart, unsettledAttempt,
} from '../../../schema/project.ts'
export { taskDutyOf } from '../waits.ts'
export { dropRequiresFinding } from '../../../../adapters/web/app/task.ts'
export { ownerWaits } from '../owner-waits.ts'
export { waitReasonWords } from '../../../../adapters/words/project.ts'
