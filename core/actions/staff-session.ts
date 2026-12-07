import { Effect, Result } from 'effect'
import {
  aiStaffOf,
  Rationale, ReadPosition, refuse, liveSession, staffedIn, TokenCount, type LiveSession, type Of, type Pane, type Thread, type Project, type Refusal, type Staff,
  type StaffSessionKey, type EventNumber, type StoredEvent, type TaskKey, type Usage,
} from '../schema/project.ts'
import type { Committed, Journal } from '../services/project.ts'
import type { History } from '../state/history.ts'
import { foldWithHistory } from '../state/project.ts'
import { hostTaskGroups } from '../state/host-review.ts'
import { assignTaskReview, assignTaskReviewGroup } from './task-review.ts'
import { recordObserved } from './project.ts'

export const readProjectWithHistory = (journal: Journal): Effect.Effect<{
  readonly project: Project; readonly history: History; readonly events: readonly StoredEvent[]
}, Refusal> =>
  Effect.flatMap(journal.eventsAfter(ReadPosition.make(0)), (events) => {
    const folded = foldWithHistory(events)
    if (Result.isFailure(folded)) return Effect.fail(folded.failure)
    const { state, history } = folded.success
    return state
      ? Effect.succeed({ project: state, history, events })
      : Effect.fail(refuse('WrongMove', Rationale.make('Open the project first.')))
  })

export const readProject = (journal: Journal): Effect.Effect<Project, Refusal> =>
  Effect.map(readProjectWithHistory(journal), ({ project }) => project)

export const readOpenProjectWithHistory = (journal: Journal): Effect.Effect<{
  readonly project: Project; readonly history: History; readonly events: readonly StoredEvent[]
}, Refusal> =>
  Effect.flatMap(readProjectWithHistory(journal), ({ project, history, events }) => project.phase._tag === 'Ended'
    ? Effect.fail(refuse('ProjectEnded', Rationale.make('This project has ended.')))
    : Effect.succeed({ project, history, events }))

export const readOpenProject = (journal: Journal): Effect.Effect<Project, Refusal> =>
  Effect.map(readOpenProjectWithHistory(journal), ({ project }) => project)

export const staffAuthority = (
  project: Project, key: Of<typeof StaffSessionKey>,
): Effect.Effect<LiveSession, Refusal> => {
  const session = liveSession(project, key)
  return session ? Effect.succeed(session)
    : Effect.fail(refuse('RetiredSession', Rationale.make('This staff session is unavailable. Run work wait when the session is live.')))
}

export const reserveSession = (
  journal: Journal, project: Project, key: Of<typeof StaffSessionKey>, staff: Staff,
  staffedIn: Of<typeof EventNumber>,
): Effect.Effect<Committed, Refusal> => recordObserved(journal, { _tag: 'Human' }, project.read, {
  line: 'Session', key, from: null, move: 'open', input: { staff: staff.key, staffedIn },
})

export const acknowledgeSession = (
  journal: Journal, project: Project, key: Of<typeof StaffSessionKey>, address: Of<typeof Pane> | Of<typeof Thread>,
): Effect.Effect<Committed, Refusal> => recordObserved(journal, { _tag: 'Human' }, project.read, {
  line: 'Session', key, from: 'Starting', move: 'next', input: { address },
})

export const cancelSession = (
  journal: Journal, project: Project, key: Of<typeof StaffSessionKey>,
): Effect.Effect<Committed, Refusal> => recordObserved(journal, { _tag: 'Human' }, project.read, {
  line: 'Session', key, from: 'Starting', move: 'cancel', input: {},
})

// An observation of a session's phase. A Paused or Ended observation carries the provider's
// measured usage, or NotReported when this observation has no report. A resume names only Live.
export const observeSession = (
  journal: Journal, project: Project, key: Of<typeof StaffSessionKey>, observed: 'Live' | 'Paused' | 'Ended',
  usage: Usage = { _tag: 'NotReported' },
): Effect.Effect<Committed, Refusal> => {
  const session = project.sessions.get(key)
  const actor = { _tag: 'Human' } as const
  if (session?._tag === 'Live' && observed === 'Paused')
    return recordObserved(journal, actor, project.read, { line: 'Session', key, from: 'Live', move: 'next',
      input: { observed: { _tag: 'Paused', usage } } })
  if (session?._tag === 'Live' && observed === 'Ended')
    return recordObserved(journal, actor, project.read, { line: 'Session', key, from: 'Live', move: 'next',
      input: { observed: { _tag: 'Ended', usage } } })
  if (session?._tag === 'Paused' && observed === 'Ended')
    return recordObserved(journal, actor, project.read, { line: 'Session', key, from: 'Paused', move: 'next',
      input: { observed: { _tag: 'Ended', usage } } })
  if (session?._tag === 'Paused' && observed === 'Live')
    return recordObserved(journal, actor, project.read, { line: 'Session', key, from: 'Paused', move: 'next',
      input: { observed: { _tag: 'Live' } } })
  return Effect.fail(refuse('WrongMove', Rationale.make('The observation does not change this session.')))
}

// Correct the measured total on a paused or ended session's own observation. The report is a
// fact about the session, not a phase move: it never stops the process or ends a live session.
export const reportSessionUsage = (
  journal: Journal, project: Project, key: Of<typeof StaffSessionKey>, tokens: Of<typeof TokenCount>,
): Effect.Effect<Committed, Refusal> => {
  const session = project.sessions.get(key)
  if (session?._tag !== 'Paused' && session?._tag !== 'Ended') return Effect.fail(refuse('WrongMove',
    Rationale.make('Pause or end the session before reporting its measured usage.')))
  return recordObserved(journal, { _tag: 'Human' }, project.read, {
    line: 'Session', key, from: session._tag, move: 'report',
    input: { usage: { _tag: 'Reported', tokens } },
  })
}

export const startChild = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, session: LiveSession, work: 'Work' | 'Review',
): Effect.Effect<Committed, Refusal> => {
  const actor = { _tag: 'Session', key: session.key } as const
  const input = { staffedIn: staffedIn(project) }
  if (work === 'Work')
    return recordObserved(journal, actor, project.read, { line: 'Task', key, from: 'Sent', move: 'next', input: { ...input, where: 'Subagent' } })
  const task = project.tasks.get(key)
  // A role with its own subagents takes the review itself; only a hosted review queues.
  if (!task || task.reviewer._tag !== 'Role' || aiStaffOf(project, task.reviewer.key)?.subagents !== 0)
    return assignTaskReview(journal, project, key, session)
  const group = hostTaskGroups(project).find(({ members }) => members.some(({ key: member }) => member === key))
  return group && group.head.key === key
    ? assignTaskReviewGroup(journal, project, group.members.map(({ key: member }) => member), session)
    : Effect.fail(refuse('WrongMove', Rationale.make('Wait for review in the host queue. The host opens the review.')))
}
