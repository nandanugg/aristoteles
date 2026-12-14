import { Effect, Result, Schema } from 'effect'
import { projectActivationFiles } from '../live/activation.ts'
import { readProjectWithHistory } from '../../core/actions/staff-session.ts'
import { Authority, submit } from '../../core/actions/project.ts'
import { ApprovedFiles, approvedProposals, Name, Projection, ProposalValue, ReadPosition, Refusal, Rationale, StoredEvents, refuse, type Of, type TaskKey } from '../../core/schema/project.ts'
import { journalGuidance, type Committed, type Journal } from '../../core/services/project.ts'
import { foldWithHistory } from '../../core/state/project.ts'

const GuidanceEntries = Schema.Array(Schema.Struct({ key: Name, value: ProposalValue }))
const Snapshot = Schema.Struct({ project: Projection, events: StoredEvents,
  guidance: GuidanceEntries.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))) })
const encodeSnapshot = Schema.encodeSync(Snapshot)
const noStore = { headers: { 'cache-control': 'no-store' } } as const

// The server binds the journal to the authenticated project before supplying it to these handlers.
// The snapshot carries the journal events beside the folded projection; the page folds the
// events itself, so every past result it resolves comes from a Done event it has seen.
export const projectSnapshot = (journal: Journal): Effect.Effect<Response, Refusal> =>
  Effect.flatMap(journal.eventsAfter(ReadPosition.make(0)), (events) => {
    const folded = foldWithHistory(events, null, journalGuidance(journal).snapshot())
    return Result.isFailure(folded) ? Effect.fail(folded.failure) : Effect.succeed(Response.json(
      (() => {
        const guidance = [...journalGuidance(journal).snapshot()].map(([key, value]) => ({ key: Name.make(String(key)), value }))
        return encodeSnapshot({ project: folded.success.state, events, guidance })
      })(), noStore,
    ))
  })

const EventBatch = Schema.Struct({ events: StoredEvents, guidance: GuidanceEntries })
const encodeBatch = Schema.encodeSync(EventBatch)
export const projectEvents = (
  journal: Journal, after: Of<typeof ReadPosition>,
): Effect.Effect<Response, Refusal> =>
  Effect.map(journal.eventsAfter(after), (events) => {
    const guidance = [...journalGuidance(journal).snapshot()].map(([key, value]) => ({ key: Name.make(String(key)), value }))
    return Response.json(encodeBatch({ events, guidance }), noStore)
  })

// The server supplies the journal and authenticates the actor before responding to the page.
export const projectSubmission = (
  journal: Journal, request: Request, review?: Effect.Effect<Committed | null, Refusal>, activate?: Effect.Effect<void, Refusal>,
  commands?: (key: Of<typeof TaskKey>) => Effect.Effect<Committed, Refusal>,
): Effect.Effect<Response, never, Authority> => {
  const input = Effect.tryPromise({
    try: async (): Promise<unknown> => request.json(),
    catch: () => refuse('InvalidInput', Rationale.make('Send a checked project submission.')),
  })
  return Effect.matchEffect(Effect.flatMap(input, (body) => submit(journal, body, { settingsAtOnce: true })), {
    onSuccess: ({ event, following }) => Effect.gen(function* () {
      if (review && (event.line === 'Proposal' && (event.from !== null || event.move === 'submit') ||
          following.some((entry) => entry.line === 'Proposal' && entry.move === 'remove')))
        yield* Effect.forkDetach(Effect.result(review))
      if (activate && event.line === 'Project' && event.from === 'Onboarding' && event.move === 'next')
        yield* Effect.forkDetach(Effect.result(activate))
      if (commands && event.line === 'Task' && event.from === 'Working' && event.move === 'next')
        yield* Effect.forkDetach(Effect.result(commands(event.key)))
      // The response carries the shared snapshot beside the events, so the page resolves a
      // shared apply without waiting for its next event poll.
      const guidance = [...journalGuidance(journal).snapshot()].map(([key, value]) => ({ key: Name.make(String(key)), value }))
      return Response.json(encodeBatch({ events: [event, ...following], guidance }))
    }),
    onFailure: (failure) => Effect.succeed(Response.json(Schema.encodeSync(Refusal)(failure), {
      status: failure.code === 'WrongActor' || failure.code === 'RetiredSession' ? 403
        : failure.code === 'Stale' || failure.code === 'WrongMove' ? 409 : 400,
    })),
  })
}

export const projectActivationApproval = (journal: Journal, directory: string): Effect.Effect<Response, Refusal, Authority> =>
  Effect.gen(function* () {
    const actor = yield* (yield* Authority).actor
    const { project, history } = yield* readProjectWithHistory(journal)
    if (actor._tag !== 'Human')
      return yield* Effect.fail(refuse('WrongActor', Rationale.make('Only the owner approves the activation files.')))
    if (project.phase._tag !== 'Onboarding' || !approvedProposals(project, history.guidance))
      return yield* Effect.fail(refuse('WrongMove', Rationale.make('Accept the onboarding proposals before activation.')))
    const files = yield* projectActivationFiles(directory)
    return Response.json(Schema.encodeSync(ApprovedFiles)(files))
  })
