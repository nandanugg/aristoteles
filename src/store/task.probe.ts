import { Effect, Schema } from 'effect'
import { Authority, recordObserved, submit } from '../../core/actions/project.ts'
import { assignProposalReview } from '../../core/actions/proposal.ts'
import { observeSession, readOpenProject } from '../../core/actions/staff-session.ts'
import { recordTaskCommands, sendTask } from '../../core/actions/task.ts'
import { hostRole, projectStaffing, staffedIn,
  ApprovedFiles, Direction, Name, ReadPosition, Rationale, Role, StaffingPlan, TokenCount, VersionNumber, refuse, rolesOf, ProposalKey, StaffSessionKey, Submission, TaskDraft, TaskKey, staffOf,
  type Of, type Project,
} from '../../core/schema/project.ts'
import { journalGuidance, sameGuidanceValue, type Journal } from '../../core/services/project.ts'
import { startSession, create, host, ownerInput, pipeline, session, staff, staffInput, subscription, startFixtureSession } from './project.probe.ts'
import { acceptSettings, cliProposal, direction, evidence, proposeStaffing, stageNameFor, stagesAndRelations } from './proposal.probe.ts'

export const taskKey = TaskKey.make('task:sample')
export const taskLine = { line: 'Task', key: taskKey } as const
export const boundHost = session.key

export const acceptDirection = (journal: Journal, project: Project, value: Direction, previous?: Of<typeof TaskDraft>['direction'] | { readonly number: Of<typeof VersionNumber>; readonly value: Direction }) => Effect.gen(function* () {
  const assigned = staffOf(project, hostRole(project).key)!
  const existing = [...project.sessions.values()].find((value) => value._tag === 'Live' && value.staff === assigned.key)
  const key = existing?.key ?? StaffSessionKey.make('session:direction-' + project.read)
  const current = existing ? project : (yield* startSession(journal, project, {
    key, staff: assigned.key, address: session.address, staffedIn: staffedIn(project),
  })).state
  const active = current.sessions.get(key)
  if (active?._tag !== 'Live') throw new Error('Missing direction review session')
  const proposalKey = ProposalKey.make('proposal:direction-' + project.read)
  const line = { line: 'Proposal', key: proposalKey } as const
  const drafted = yield* cliProposal(journal, current, { line: 'Proposal', key: proposalKey, move: 'open', input: { subject: { _tag: 'Onboarding' }, value, previous: previous ? { _tag: 'Version', version: 'value' in previous ? {
    kind: 'Direction', name: previous.value.name, number: previous.number,
  } : previous } : { _tag: 'None' } } })
  const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value } })
  const proposal = submitted.state.proposals.get(proposalKey)
  if (!proposal) throw new Error('Missing direction to approve')
  // Onboarding directions wait for the owner directly; a later version still has its review.
  let available = submitted.state
  if (proposal.phase._tag === 'Reviewing') {
    const reviewing = yield* assignProposalReview(journal, proposal, active, submitted.state.read)
    const reviewed = yield* cliProposal(journal, reviewing.state, {
      ...line, move: 'review', input: { findings: evidence('Holds'), risk: { _tag: 'Major', why: Rationale.make('The direction changes.') } },
    }, { _tag: 'Review', session: active, ...line, queuedIn: proposal.changedIn })
    available = reviewed.state
  }
  const acceptedState = available.proposals.get(proposalKey)?.phase._tag === 'Accepted' ? available
    : (yield* cliProposal(journal, available, { ...line, move: 'accept', input: {} })).state
  return existing ? acceptedState : (yield* observeSession(journal, acceptedState, key, 'Ended')).state
})

const submitOnboardingStaffing = (journal: Journal, project: Project, plan: StaffingPlan) => Effect.gen(function* () {
  const key = ProposalKey.make('proposal:staffing-' + project.read)
  const proposed = yield* proposeStaffing(journal, project, plan, key)
  const line = { line: 'Proposal', key } as const
  return (yield* cliProposal(journal, proposed.state, {
    ...line, move: 'submit', input: { value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } },
  })).state
})

const submitOnboardingDirection = (journal: Journal, project: Project, value: Direction) => Effect.gen(function* () {
  const key = ProposalKey.make('proposal:direction-' + project.read)
  const line = { line: 'Proposal', key } as const
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject: { _tag: 'Onboarding' }, value, previous: { _tag: 'None' } },
  })
  return (yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value } })).state
})

const files = Schema.decodeUnknownSync(ApprovedFiles)([{ path: 'AGENTS.md', hash: 'a'.repeat(64), before: 'Unmarked' }])
export const activateTasks = (
  journal: Journal, project: Project, value?: Direction, artifacts: readonly Of<typeof Name>[] = [],
) => Effect.gen(function* () {
  void artifacts
  if (project.phase._tag === 'Started') {
    const ready = value ? yield* acceptDirection(journal, project, value) : project
    const live = [...ready.sessions.values()].find((item) => item._tag === 'Live' && item.key === boundHost)
    if (live) return ready
    const assigned = staffOf(ready, hostRole(ready).key)!
    return (yield* startSession(journal, ready, {
      key: boundHost, staff: assigned.key, address: session.address, staffedIn: staffedIn(ready),
    })).state
  }
  const storedStaffing = journalGuidance(journal).latest('Staffing', Name.make('staffing'))
  const current = projectStaffing(project)
  const hasWaitingStaffing = [...project.proposals.values()].some((proposal) =>
    proposal.subject._tag === 'Onboarding' && proposal.subject.value._tag === 'Staffing' &&
    proposal.phase._tag === 'WaitingForOwner')
  const staffed = hasWaitingStaffing || (storedStaffing && current && sameGuidanceValue(storedStaffing.value, current))
    ? project : yield* submitOnboardingStaffing(journal, project,
      { staff: new Map([[staff.key, staff]]), subscriptions: new Map([[subscription.key, subscription]]) })
  const selected = value ?? Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [],
    ...stagesAndRelations(direction, rolesOf(staffed).map((role) => ({
      name: String(role.name), role: role.key,
    }))),
  })
  const ready = yield* submitOnboardingDirection(journal, staffed, selected)
  const line = { line: 'Project' } as const
  const authorized = yield* ownerInput(journal, { read: ready.read, ...line, move: 'next', input: { files } })
  const assigned = staffOf(authorized.state, hostRole(authorized.state).key)!
  return (yield* startSession(journal, authorized.state, {
    key: boundHost, staff: assigned.key, address: session.address, staffedIn: staffedIn(authorized.state),
  })).state
})

export const draftFor = (
  project: Project, key = taskKey, role: Pick<Role, 'key'> = host, reviewer: Pick<Role, 'key'> = pipeline,
) => {
  const accepted = [...project.proposals.values()].findLast(({ phase, subject }) =>
    phase._tag === 'Accepted' && subject.value._tag === 'Direction')
  if (accepted?.phase._tag !== 'Accepted' || accepted.subject.value._tag !== 'Direction')
    throw new Error('Missing task direction')
  return Schema.decodeUnknownSync(Schema.Struct({ key: TaskKey, ...TaskDraft.fields }))({
    key, name: 'First work', summary: { lead: 'Supply a result.', points: ['The result is checked against the direction.'] },
    brief: 'Supply a result', stage: stageNameFor(accepted.subject.value, role.key, reviewer.key), reviewer: reviewer.key,
    direction: { kind: 'Direction', name: accepted.subject.value.name, number: accepted.phase.number },
    labels: [],
    artifact: { _tag: 'None' },
    run: { _tag: 'None' },
  })
}

export const send = (
  journal: Journal, read: Of<typeof ReadPosition>, key = taskKey,
  role: Pick<Role, 'key'> = host, reviewer: Pick<Role, 'key'> = pipeline,
) => Effect.gen(function* () {
  const project = yield* readOpenProject(journal)
  const { key: task, ...draft } = draftFor(project, key, role, reviewer)
  return yield* sendTask(journal, task, read, draft).pipe(Effect.provideService(Authority, {
    actor: Effect.succeed({ _tag: 'Host', session } as const),
  }))
})
export const begin = (journal: Journal, read: Of<typeof ReadPosition>) => staffInput(journal, { read, ...taskLine, move: 'next', input: {} })
export const resultInput = (
  read: Of<typeof ReadPosition>, artifact = 7, attempt = 1, found?: 'Finished' | 'NotStarted' | 'Partly',
): Submission =>
  Schema.decodeUnknownSync(Submission, { onExcessProperty: 'error' })({ read, ...taskLine, move: 'next', input: {
    attempt, answer: 'Result',
    ...(found === undefined ? {} : { found: { _tag: found, evidence: [artifactQuote] } }),
    files: [{ path: 'output', image: { _tag: 'Present', contents: String(artifact) }, changed: [{ first: 1, last: 1 }] }],
  } })
export const commandOutcomes = (journal: Journal, read: Of<typeof ReadPosition>) => recordTaskCommands(journal, taskLine.key, read, [])

export const toWorking = (
  journal: Journal, value?: Direction, settings?: Parameters<typeof acceptSettings>[2],
) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const started = yield* activateTasks(journal, opened.state, value)
  const live = yield* startFixtureSession(journal, started)
  // An accepted settings version before the first attempt is the value that attempt pins.
  const configured = settings ? yield* acceptSettings(journal, live.state, settings) : live.state
  const sent = yield* send(journal, configured.read)
  return yield* begin(journal, sent.state.read)
})

export const promptDirection = Schema.decodeUnknownSync(Direction)({
  ...direction, standards: direction.standards.map((standard) => ({ ...standard, rules: [{
    _tag: 'Rule', name: 'Readable result', brief: 'Use clear wording.',
    verification: { _tag: 'Prompt', question: 'Is the result clear?',
      source: { _tag: 'Quote', file: 'output', lines: { first: 1, last: 1 }, text: '7' } },
    knownBreaks: [], examples: { holds: [{ _tag: 'MadeUp', text: 'Use a clear result.' }], breaks: [{ _tag: 'MadeUp', text: 'Done, details omitted.' }] },
  }] })),
})
export const artifactQuote = {
  source: { _tag: 'None' }, observed: { _tag: 'Quote', file: 'output', lines: { first: 1, last: 1 }, text: '7' },
} as const

export const directionOutcome = (value: Direction) => ({
  _tag: 'Holds', criterion: { _tag: 'Direction', name: value.name, brief: value.brief }, evidence: artifactQuote,
} as const)

export const reviewAs = (project: Project, line = taskLine, live = session) => {
  const phase = project.tasks.get(line.key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing task review assignment')
  return { _tag: 'Review', ...line, session: live, queuedIn: phase.assignment.queuedIn } as const
}

export const reportReview = (
  journal: Journal, project: Project, holds: 'Holds' | 'Breaks', line = taskLine,
  actor = reviewAs(project, line), brokenIndex = 0,
) => {
  const direction = project.tasks.get(line.key)!.direction.value
  const rules = direction.standards.flatMap((standard) => standard.rules)
    .filter((rule) => rule.verification._tag === 'Prompt')
  return submit(journal, { read: project.read, ...line, move: 'review', input: { findings: {
    outcomes: [directionOutcome(direction),
      ...rules.map((rule, index) => ({ _tag: index === brokenIndex ? holds : 'Holds' as const, criterion: rule, evidence: artifactQuote }))],
    notes: [],
  } } }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))
}

// Pause the live host session with a measured report, then resume it. The fold keeps the
// reported total, so a run's spend is each session's growth after the run opened.
export const reportSessionUsage = (journal: Journal, tokens: Of<typeof TokenCount>) => Effect.gen(function* () {
  const project = yield* readOpenProject(journal)
  const live = [...project.sessions.values()].find((held) => held._tag === 'Live')
  if (!live) return yield* Effect.fail(refuse('WrongMove', Rationale.make('No live session.')))
  const paused = yield* recordObserved(journal, { _tag: 'Human' }, project.read, {
    line: 'Session', key: live.key, from: 'Live', move: 'next',
    input: { observed: { _tag: 'Paused', usage: { _tag: 'Reported', tokens } } },
  })
  return yield* recordObserved(journal, { _tag: 'Human' }, paused.state.read, {
    line: 'Session', key: live.key, from: 'Paused', move: 'next',
    input: { observed: { _tag: 'Live' } },
  })
})
