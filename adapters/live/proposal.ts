import { Effect } from 'effect'
import { assignProposalReview } from '../../core/actions/proposal.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { nextProposalReview, proposalReviewEntry } from '../../core/derived/project/review.ts'
import { Rationale, refuse, staffOfSession, type Project, type Proposal, type Refusal, type LiveSession, type EventNumber, type Of, type Staff } from '../../core/schema/project.ts'
import { nameOfDatabase, projectLock } from '../../core/services/project.ts'
import type { Committed, Journal } from '../../core/services/project.ts'

export interface Reviews {
  readonly reconcile: (project: Project) => Effect.Effect<void, Refusal>
  // The provider privately binds the child's credential to this run and the assignment event.
  readonly open: (proposal: Proposal, session: LiveSession, staff: Staff, queuedIn: Of<typeof EventNumber>) => Effect.Effect<void, Refusal>
}

export const launchNextReview = (
  directory: string, journal: Journal, provider: Reviews,
): Effect.Effect<Committed | null, Refusal> => Effect.scoped(Effect.gen(function* () {
  yield* Effect.mapError(projectLock(directory, nameOfDatabase(journal.database)), () =>
    refuse('Unavailable', Rationale.make('Could not acquire the onboarding review lock.')))
  yield* Effect.flatMap(readOpenProject(journal), provider.reconcile)
  const project = yield* readOpenProject(journal)
  const next = nextProposalReview(project)
  if (!next) return null
  const entry = proposalReviewEntry(next.proposal)
  const staff = staffOfSession(project, next.session)
  if (entry === undefined || !staff) return null
  const start = Effect.andThen(provider.open(next.proposal, next.session, staff, entry),
    assignProposalReview(journal, next.proposal, next.session, project.read))
  return yield* Effect.uninterruptible(Effect.catch(start, (failure) =>
    Effect.andThen(Effect.flatMap(readOpenProject(journal), provider.reconcile), Effect.fail(failure)),
  ))
}))
