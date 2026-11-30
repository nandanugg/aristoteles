import { taskCommandBlock, type TaskCommands } from '../../core/effects/project-commands.ts'
import { taskBrief } from '../../core/actions/task.ts'
import { Effect, Result, Schema } from 'effect'
import { projectActivationFiles } from '../live/activation.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { Authority, submit } from '../../core/actions/project.ts'
import { ApprovedFiles, approvedProposals, CompletedResult, Projection, ReadPosition, Refusal, Rationale, StoredEvents, refuse, type Of, type TaskKey } from '../../core/schema/project.ts'
import type { Committed, Journal } from '../../core/services/project.ts'
import { foldWithHistory } from '../../core/state/project.ts'

const Snapshot = Schema.Struct({ project: Projection, history: Schema.Array(CompletedResult) })
const encodeSnapshot = Schema.encodeSync(Snapshot)
const encodeEvents = Schema.encodeSync(StoredEvents)

// The server binds the journal to the authenticated project before supplying it to these handlers.
// The snapshot carries the journal's Done history with the projection, so a reloaded
// page resolves a past result without re-reading the journal from its start.
export const projectSnapshot = (journal: Journal): Effect.Effect<Response, Refusal> =>
  Effect.flatMap(journal.eventsAfter(ReadPosition.make(0)), (events) => {
    const folded = foldWithHistory(events)
    return Result.isFailure(folded) ? Effect.fail(folded.failure) : Effect.succeed(Response.json(
      encodeSnapshot({ project: folded.success.state, history: [...folded.success.history.values()] }),
    ))
  })

export const projectEvents = (
  journal: Journal, after: Of<typeof ReadPosition>,
): Effect.Effect<Response, Refusal> =>
  Effect.map(journal.eventsAfter(after), (events) => Response.json(encodeEvents(events)))

// The server supplies the journal and authenticates the actor before responding to the page.
export const projectSubmission = (
  journal: Journal, request: Request, review?: Effect.Effect<Committed | null, Refusal>, activate?: Effect.Effect<void, Refusal>,
  commands?: (key: Of<typeof TaskKey>) => Effect.Effect<Committed, Refusal>,
): Effect.Effect<Response, never, Authority> => {
  const input = Effect.tryPromise({
    try: async (): Promise<unknown> => request.json(),
    catch: () => refuse('InvalidInput', Rationale.make('Send a checked project submission.')),
  })
  return Effect.matchEffect(Effect.flatMap(input, (body) => submit(journal, body)), {
    onSuccess: ({ event, following }) => Effect.gen(function* () {
      if (review && (event.line === 'Proposal' && (event.from !== null || event.move === 'submit') ||
          following.some((entry) => entry.line === 'Proposal' && entry.move === 'remove')))
        yield* Effect.forkDetach(Effect.result(review))
      if (activate && event.line === 'Project' && event.from === 'Onboarding' && event.move === 'next')
        yield* Effect.forkDetach(Effect.result(activate))
      if (commands && event.line === 'Task' && event.from === 'Working' && event.move === 'next')
        yield* Effect.forkDetach(Effect.result(commands(event.key)))
      return Response.json(encodeEvents([event, ...following]))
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
    const project = yield* readOpenProject(journal)
    if (actor._tag !== 'Human')
      return yield* Effect.fail(refuse('WrongActor', Rationale.make('Only the owner approves the activation files.')))
    if (project.phase._tag !== 'Onboarding' || !approvedProposals(project))
      return yield* Effect.fail(refuse('WrongMove', Rationale.make('Accept the onboarding proposals before activation.')))
    const files = yield* projectActivationFiles(directory)
    return Response.json(Schema.encodeSync(ApprovedFiles)(files))
  })

export const projectCommandStatus = (journal: Journal, key: Of<typeof TaskKey>, commands: TaskCommands) =>
  Effect.flatMap(taskBrief(journal, key), () =>
    Effect.map(taskCommandBlock(journal, key, commands), (why) =>
      Response.json(Schema.encodeSync(Schema.NullOr(Rationale))(why))))
