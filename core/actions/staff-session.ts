import { Effect, Result } from 'effect'
import {
  staffOf,
  Rationale, ReadPosition, refuse, liveSession, staffedIn, taskReviewer, TokenCount, type LiveSession, type Of, type Runner, type Project, type Refusal, type Staff,
  type StaffCheck, type StaffSessionKey, type EventNumber, type StoredEvent, type TaskKey, type Usage,
} from '../schema/project.ts'
import { journalGuidance, type Committed, type Journal } from '../services/project.ts'
import type { History } from '../state/history.ts'
import { foldWithHistory } from '../state/project.ts'
import { hostTaskGroups } from '../state/host-review.ts'
import { staffCheckFacts } from '../derived/project/staff-rows.ts'
import { assignTaskReview, assignTaskReviewGroup } from './task-review.ts'
import { recordObserved } from './project.ts'

export const readProjectWithHistory = (journal: Journal): Effect.Effect<{
  readonly project: Project; readonly history: History; readonly events: readonly StoredEvent[]
}, Refusal> =>
  Effect.flatMap(journal.eventsAfter(ReadPosition.make(0)), (events) => {
    const folded = foldWithHistory(events, null, journalGuidance(journal).snapshot())
    if (Result.isFailure(folded)) return Effect.fail(folded.failure)
    const { state, history } = folded.success
    return state
      ? Effect.succeed({ project: state, history, events })
      : Effect.fail(refuse('WrongMove', Rationale.make('Open the project first.')))
  })

export const readProject = (journal: Journal): Effect.Effect<Project, Refusal> =>
  Effect.map(readProjectWithHistory(journal), ({ project }) => project)

export const readOpenProject = (journal: Journal): Effect.Effect<Project, Refusal> =>
  Effect.map(readProjectWithHistory(journal), ({ project }) => project)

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
  journal: Journal, project: Project, key: Of<typeof StaffSessionKey>, address: Of<typeof Runner>,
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

// Record one of the five staff checks as a fact about the session's staff. A fact already
// recorded is not appended again; only a Live or Paused session may take the check move.
export const recordStaffCheck = (
  journal: Journal, project: Project, key: Of<typeof StaffSessionKey>, check: Of<typeof StaffCheck>,
): Effect.Effect<Committed | null, Refusal> => {
  const session = project.sessions.get(key)
  if (!session) return Effect.fail(refuse('WrongMove', Rationale.make('That staff session is unavailable.')))
  if (session._tag !== 'Live' && session._tag !== 'Paused') return Effect.fail(refuse('WrongMove',
    Rationale.make('Record a check only while the session is live or paused.')))
  return Effect.flatMap(journal.eventsAfter(ReadPosition.make(0)), (events) => {
    if (staffCheckFacts(project, events, session.staff).some(({ _tag }) => _tag === check._tag))
      return Effect.succeed(null)
    return recordObserved(journal, { _tag: 'Human' }, project.read, {
      line: 'Session', key, from: session._tag, move: 'check', input: { check },
    })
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
  if (!task || staffOf(project, taskReviewer(task))?.subagents._tag !== 'None')
    return assignTaskReview(journal, project, key, session)
  const group = hostTaskGroups(project).find(({ members }) => members.some(({ key: member }) => member === key))
  return group && group.head.key === key
    ? assignTaskReviewGroup(journal, project, group.members.map(({ key: member }) => member), session)
    : Effect.fail(refuse('WrongMove', Rationale.make('Wait for review in the host queue. The host opens the review.')))
}
