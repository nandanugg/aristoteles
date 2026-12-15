import { existsSync, readFileSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DateTime, Effect, Exit, Result, Schema } from 'effect'
import { Authority, CommitSubmission, submit, syncGuidance, withStaffProbe, type AuthenticatedActor } from '../../core/actions/project.ts'
import { sessionRead, sessionUpdates } from '../../core/derived/project/session-read.ts'
import { onboardingProposals, onboardingSteps } from '../../core/derived/project/onboarding-step.ts'
import { ownerWaits } from '../../core/derived/project/owner-waits.ts'
import { readProject, readProjectWithHistory, recordStaffCheck } from '../../core/actions/staff-session.ts'
import { taskViewerModel } from '../../core/actions/task.ts'
import {
  Assessment, BudgetMinutes, EventNumber, Found, ModelName, Name, Projection, Proposal, ProposalKey, ProjectName, Rationale, ReadPosition, Refusal, ReviewFindings, ReviewGroup, Risk, Runner, StaffSessionKey, StaffKey, TaskKey, TaskReviewFindings, TokenCount, Version, staffByKey, staffOf, hostRole, hostSession, latestSession, raisedReason, liveSession, pinnedContracts, projectLine, promptCriteriaIn, proposalReviewDirection, proposalReviewRules, proposalReviewText, refuse, runnerId, settingsOf, staffOfSession, staffedIn, taskDropRequest, taskPromptCriteria, taskReviewCriteria, type Of, type Project, type StoredEvent, type Submission, type Task,
} from '../../core/schema/project.ts'
import { currentHost, currentRunner, dbPath, guidancePath, LaunchNonce, openGuidanceStore, openProjectJournal, ProjectCredential, projectJournalMissing, projectLock, workArea, type Committed, type Journal } from '../../core/services/project.ts'
import { runReadyTaskCommands } from '../../core/effects/project-commands.ts'
import type { History } from '../../core/state/history.ts'
import {
  activationOwner, liveProjectBootstrap, projectActivationOperations, projectDirectoryAt, resumeProjectActivation,
} from '../live/activation.ts'
import { hostSessionCredentials } from '../live/host-session.ts'
import { bootstrapPane, briefedProjectBootstrap, NONCE_ENV, observeBootstrap, PROJECT_ENV } from '../live/bootstrap.ts'
import { installSkill } from '../live/skill-install.ts'
import { pageAlive, pageRecordUrl, pageServerUrl, readPageRecord, stopPageUnit } from '../live/project-page.ts'
import { missingTools, missingToolsLine, type HostTool } from '../live/tools.ts'
import {
  clearLivenessWait, noteStaffActivity, observationDue, probeLivenessSession, processAlive, ProcessId,
  readLivenessRecords, recordLivenessObservation, setLivenessWait,
} from '../live/liveness.ts'
import { hostWarnings, projectStaffLiveness } from '../../core/derived/project/liveness.ts'
import { newStaffSession, projectRuns } from '../live/project-runs.ts'
import { commandHelp, guideLines } from './guide.ts'
import { schemaTextLines } from './schema-text.ts'
import { guideText, refusalHint } from '../../guides/registry.ts'
import { liveTaskCommands } from '../live/task-commands.ts'
import {
  projectAddBudgetCommand, projectBriefCommand, projectOnboard, projectQuestionCommand, projectReportCommand,
  projectSendCommand, projectTrackCommand, projectActCommand, projectUsageWords, waitOnProject, waitOnTaskReview,
} from './commands/project.ts'
import { acknowledgeProjectHost, collectProjectHost } from './commands/project-activation.ts'
import { resolveProjectFromArgv } from './work-project.ts'
import { contractBasisWords, criterionBrief, pageServerDownWords, projectIntroductionWords, projectQuestionWords, projectTaskWords, sessionUpdateWords, staffLivenessWarningWords, staffWaitingWords, TaskBriefText, taskCriterionWords, threadNotStoppedRefusal, threadStartedUnrecordedRefusal, withStaffBrief } from '../words/project.ts'

// Raw argv stays at the CLI boundary. Each command checks its flags before decoding input.
const parseArgs = (argv: readonly string[]) => {
  const positional: string[] = []
  const flags: Array<readonly [key: string, value: string | true]> = []
  let malformed = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const match = /^--([a-z-]+)(?:=(.*))?$/su.exec(arg)
    if (arg === '--on' && /^\d+$/.test(argv[i + 1] ?? '')) flags.push(['on', argv[++i]!])
    else if (match?.[1] === 'project') {
      // The project flag is read before the command parser; it is never a command input.
      if (match[2] === undefined) i++
    } else if (match) flags.push([match[1]!, match[2] ?? true])
    else if (arg.startsWith('--')) malformed = true
    else positional.push(arg)
  }
  const one = (key: string) => {
    const value = flags.findLast(([name]) => name === key)?.[1]
    return typeof value === 'string' && value.trim() !== '' ? value : undefined
  }
  return { positional, flags, malformed, one }
}


const invalid = () => refuse('InvalidInput', Rationale.make(guideText('pointer/InvalidInput')))
const denied = () => refuse('WrongActor', Rationale.make(guideText('pointer/OwnerShell')))
const decode = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, value: unknown) =>
  Effect.mapError(Schema.decodeUnknownEffect(schema, { onExcessProperty: 'error' })(value), invalid)
const load = (file: string) => Effect.try({
  try: () => readFileSync(file, 'utf8'),
  catch: () => refuse('InvalidInput', Rationale.make(`Cannot read ${file}. Use --file=<path> with an existing YAML file.`)),
})
const yaml = (text: string, file: string) => Effect.try({
  try: (): unknown => Bun.YAML.parse(text),
  catch: () => refuse('InvalidInput', Rationale.make(`Load valid YAML in ${file}.`)),
})
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
// A review file is one member's findings or a full group's `members`, never a bare head.
export const reviewMembers = (head: Of<typeof TaskKey>, value: unknown) => Effect.gen(function* () {
  if (isRecord(value) && 'members' in value)
    return (yield* decode(Schema.Struct({ members: ReviewGroup }), value)).members
  return [{ task: head, findings: yield* decode(TaskReviewFindings, value) }]
})
// One fresh review may serve a whole guidance group. Wait prints every member's own findings
// and the group's review command; a member with a requested stop gets the stop command
// under the same group credential.
export const taskReviewWaitText = (
  view: Project, history: History, events: readonly StoredEvent[], group: readonly Task[], head: Of<typeof TaskKey>,
  read: Of<typeof ReadPosition>,
  viewerModel?: (task: Task) => Of<typeof ModelName> | undefined,
): Of<typeof TaskBriefText> => {
  const stopping = group.filter((task) => taskDropRequest(task))
  const live = group.filter((task) => !taskDropRequest(task))
  // The group credential names the head; stopping the head ends that credential, so wait
  // only asks for the stop and does not print a review command the caller cannot use.
  const reviewable = live.length > 0 && !stopping.some(({ key }) => key === head)
  const memberWords = (task: Task) => {
    const phase = task.phase
    const recheck = phase._tag === 'Reviewing' && phase.basis._tag === 'Recheck' ? phase.basis : undefined
    const criteria = recheck
      ? promptCriteriaIn(taskPromptCriteria(view, task), recheck.changed)
      : taskReviewCriteria(view, task)
    const pinned = pinnedContracts(view, task)
    return [
      ...(group.length > 1 ? [`Member ${task.key}`] : []),
      projectTaskWords(view, task, null, history, events, viewerModel?.(task)),
      JSON.stringify(task.phase, null, 2),
      ...(recheck ? [
        `Recheck of Done under direction version ${recheck.direction.number}`,
        ...recheck.removed.map((criterion) => `Removed guidance: ${taskCriterionWords(view, task, criterion)}: ${criterionBrief(criterion)}`),
      ] : []),
      'Criteria this review checks:',
      ...criteria.map((criterion) => JSON.stringify(criterion)),
      // A part's earlier execution pin is history, not a criterion of the current review.
      ...(pinned.length ? [
        'Earlier execution contracts (history):',
        ...pinned.flatMap(({ contract }) => [
          `Earlier contract ${contract.number} basis: ${contractBasisWords(view, contract.value.basis)}`,
          ...contract.value.promises.map((promise) => '- ' + promise),
        ]),
      ] : []),
    ]
  }
  const lines = stopping.length ? [
    ...stopping.flatMap((task) => [
      projectTaskWords(view, task, null, history, events, viewerModel?.(task)),
      guideText('pointer/ReviewStopped', { task: task.key, read }),
    ]),
    ...(reviewable ? [
      ...live.flatMap(memberWords),
      guideText('pointer/Review', { key: head, read }),
      `The findings file carries members: ${live.map(({ key }) => key).join(', ')}.`,
    ] : []),
  ] : [
    ...group.flatMap(memberWords),
    guideText('pointer/Review', { key: head, read }),
    ...(group.length > 1 ? [`The findings file carries members: ${group.map(({ key }) => key).join(', ')}.`] : []),
  ]
  return TaskBriefText.make(lines.join('\n'))
}
const words = (event: { readonly number: typeof EventNumber.Type }) =>
  'Committed event ' + event.number + '.'
const commitWords = ({ event, following }: Committed) => [event, ...following].map(words)

const oneLine = (text: string) => text.replaceAll(/\s+/gu, ' ').trim()
const opening = projectLine.null.moves.open.submission.input
const openingShape = ['Expected the opening input:', ...schemaTextLines(opening, '  ').map(String)].join('\n')
const openingIssue = (_input: unknown, message: string) =>
  `${oneLine(message)}.\n${openingShape}`
const decodeOpening = (input: unknown) => {
  const decoded = Schema.decodeUnknownResult(opening)(input, { onExcessProperty: 'error' })
  return decoded._tag === 'Success' ? Effect.succeed(decoded.success)
    : Effect.fail(refuse('InvalidInput', Rationale.make(openingIssue(input, decoded.failure.message))))
}
type Placeholder = { readonly path: Of<typeof Name>; readonly value: Of<typeof Name> }
const isPlaceholder = (value: string) => /^REPLACE(?:[-_].*)?$/iu.test(value) || value.includes('REPLACE-')
const placeholdersIn = (input: unknown): ReadonlyArray<Placeholder> => {
  const found: Array<Placeholder> = []
  const walk = (value: unknown, path: string): void => {
    if (typeof value === 'string') {
      if (isPlaceholder(value)) found.push({ path: Name.make(path), value: Name.make(value) })
      return
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}[${index}]`))
      return
    }
    if (value !== null && typeof value === 'object')
      for (const [key, item] of Object.entries(value)) walk(item, path ? `${path}.${key}` : key)
  }
  walk(input, '')
  return found
}
const placeholderIssue = (file: string, found: ReadonlyArray<Placeholder>) => {
  const shown = found.slice(0, 5).map(({ path, value }) => `${path} is ${value}`)
  const more = found.length > shown.length ? `; ${found.length - shown.length} more` : ''
  return `${shown.join('; ')}${more}; replace the REPLACE values in ${file} before opening.`
}
const requireTools = (names: ReadonlyArray<HostTool>) => {
  const missing = missingTools(names)
  return missing.length ? Effect.fail(refuse('Unavailable', Rationale.make(missingToolsLine(missing))))
    : Effect.void
}

const startingWords = (
  journal: Journal, project: Project, key: Of<typeof StaffSessionKey>,
) => Effect.gen(function* () {
  const session = liveSession(project, key)
  if (!session) return []
  const events = (yield* journal.eventsAfter(ReadPosition.make(0))).filter(({ number }) => number <= project.read)
  const after = sessionRead(session, events)
  const updates = sessionUpdates(project, session, events, after).map((event) => sessionUpdateWords(project, session, event))
  const { history } = yield* readProjectWithHistory(journal)
  return [...updates, projectIntroductionWords(project, history.guidance, session, project.read)]
})

const sessionPhaseWords = (phase: string | undefined): string =>
  phase === 'Ended' ? 'The session has ended.'
    : phase === 'Live' ? 'The session is still live.'
      : phase === 'Starting' ? 'The session is starting.'
        : phase === 'Paused' ? 'The session is paused.'
          : 'The session is unknown.'

// The command a parsed call runs: a credential or token is not a command word, and bare help,
// `--help`, and `help` all print the help. The guide selector reads this same parse, so a value
// flag such as `--on 12` never hides the command.
const commandWords = (parsed: ReturnType<typeof parseArgs>): readonly string[] => {
  const [command, act] = parsed.positional.filter((word) => !word.startsWith('run.') && !word.startsWith('host.'))
  if (!command || command === 'help') return ['help']
  return act === undefined ? [command] : [command, act]
}

// The host opens a fresh project from its own pane (B66): its own staff card, the default
// Host and Pipeline roles, and one local subscription. The owner never sees an opening form;
// the first page is Set up -> Directions. An explicit `work onboard open --file` remains for a
// host that wants other values.
const hostOpening = () => ({
  owner: { _tag: 'Human' },
  roles: {
    host: { key: 'role:host', name: 'Host', icon: 'https://example.com/icons/host.svg',
      responsibility: { number: 1, acceptedIn: 1, value: {
        summary: {
          lead: 'Sends scoped work to the role a direction names.',
          points: ['Keeps each task tied to one accepted direction.', 'Relays the owner’s acts to the journal.'],
        },
        introduction: 'Read the project and establish the scope.',
        duties: ['Send a task with one role drawn from an accepted direction.'] } } },
    pipeline: { key: 'role:pipeline', name: 'Pipeline', icon: 'https://example.com/icons/pipeline.svg',
      responsibility: { number: 1, acceptedIn: 1, value: {
        summary: {
          lead: 'Finds the cause when work is raised and drafts the fix.',
          points: ['Assesses raised results from their recorded evidence.', 'Sends a missing change through proposal review.'],
        },
        introduction: 'Read the raised result and its evidence.',
        duties: ['Record the cause of a raised finding.'] } } },
    work: [],
  },
  staff: {
    _tag: 'Staff', key: 'staff:host', name: 'Host staff', roles: ['role:host', 'role:pipeline'],
    subagents: { _tag: 'Present', count: 2, model: 'host', roles: ['role:host', 'role:pipeline'] },
    model: 'host', launch: 'host', brief: { _tag: 'None' },
    why: 'The host runs the project and its reviews.',
    subscription: 'subscription:host',
  },
  subscription: {
    key: 'subscription:host', account: 'default', plan: 'standard',
    usageWindow: 300, sessions: { _tag: 'Unlimited' }, estimate: { _tag: 'NoEstimate' },
  },
})

// Open the host's own project when the page or the host session is the first thing to run.
const openHostProject = (
  io: Parameters<typeof runProjectCli>[1], name: ProjectName, existing?: Journal,
) => Effect.gen(function* () {
  const journal = existing ?? (yield* openProjectJournal(projectDirectoryAt(io.cwd), name, 'Create', io.env))
  const input = hostOpening()
  const actor = { _tag: 'Human', actor: { _tag: 'Human' } } as const
  const runs = projectRuns(io.cwd, journal, io.env, undefined, withStaffBrief)
  return yield* submit(journal, { read: 0, line: 'Project', move: 'open', input }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(actor) }),
    withStaffProbe(runs.staffProbe),
  )
})

// The current onboarding step, from the same function the page uses. The owner and the
// host read the same words: Next: Roles — accept the waiting roles.
const onboardingStepWords = (project: Project): string => {
  const steps = onboardingSteps(project)
  const step = steps.open.find((candidate) => !steps.settled.includes(candidate)) ?? steps.open[0] ?? 'Direction'
  const waiting = step === 'Direction' ? onboardingProposals(project, 'Direction')
    : step === 'Role' ? onboardingProposals(project, 'Role')
      : step === 'Staffing' ? onboardingProposals(project, 'Staffing') : []
  const waitReady = waiting.some(({ phase }) => phase._tag === 'WaitingForOwner')
  if (step === 'Activation') return 'Next: Activation — accept and activate'
  if (step === 'Role') return waitReady
    ? 'Next: Roles — accept the waiting roles' : 'Next: Roles — review the roles'
  if (step === 'Staffing') return waitReady
    ? 'Next: Staffing — accept the proposed staffing' : 'Next: Staffing — review the staffing'
  return waitReady
    ? 'Next: Directions — accept the waiting directions' : 'Next: Directions — the host is drafting the directions'
}


const HostMarker = Schema.Struct({ key: StaffSessionKey, address: Runner })
type HostMarker = Of<typeof HostMarker>
const notHost = (name: ProjectName) => refuse('WrongActor', Rationale.make(
  guideText('pointer/DeleteHost', { name })))
const wrongConfirm = (name: ProjectName) => refuse('InvalidInput', Rationale.make(
  `--confirm must name this project exactly: --confirm=${name}. Nothing was stopped or removed.`))
const markerOf = (dir: string, name: ProjectName) => {
  try { return Schema.decodeUnknownSync(HostMarker)(JSON.parse(readFileSync(currentHost(dir, name), 'utf8'))) }
  catch { return null }
}
const requireHost = (
  io: Parameters<typeof runProjectCli>[1], name: ProjectName, project: Project,
): Effect.Effect<void, Refusal> => Effect.gen(function* () {
  const marker = markerOf(io.cwd, name)
  if (marker === null) return yield* Effect.fail(notHost(name))
  const session = project.sessions.get(marker.key)
  if (!session || session._tag === 'Ended') return yield* Effect.fail(notHost(name))
  const runner = yield* currentRunner(io.env)
  if (marker.address._tag !== runner._tag || runnerId(marker.address) !== runnerId(runner))
    return yield* Effect.fail(notHost(name))
})
const pageWords = (dir: string, name: ProjectName, env: Readonly<Record<string, string | undefined>>): Effect.Effect<string> =>
  Effect.promise(async () => {
    const record = readPageRecord(fileURLToPath(pageRecordUrl(dir, name)))
    const url = await pageServerUrl(dir, name, env)
    if (url !== null) return `page ${url.href}`
    return record === null ? 'page not running' : `page not running (recorded port ${record.port})`
  })
const sessionsOf = (project: Project) =>
  [...project.sessions.values()].filter((session) => session._tag !== 'Ended')

const deleteProjectCommand = (
  io: Parameters<typeof runProjectCli>[1], name: ProjectName, confirm: ProjectName | undefined,
): Effect.Effect<readonly string[], Refusal> => Effect.scoped(Effect.gen(function* () {
  const journal = yield* openProjectJournal(pathToFileURL(io.cwd), name, 'Write', io.env)
  const project = yield* readProject(journal)
  const live = sessionsOf(project)
  if (confirm === undefined) return [
    `Project ${name}`,
    `  path: ${workArea(io.cwd, name)}`,
    live.length === 0 ? '  sessions: none open' : `  sessions: ${live.map((session) => `${session.key} (${session._tag})`).join(', ')}`,
    `  ${yield* pageWords(io.cwd, name, io.env)}`,
    'This stops those sessions and the page, then removes only this folder.',
    guideText('pointer/DeleteConfirm', { name }),
  ]
  if (confirm !== name) return yield* Effect.fail(wrongConfirm(name))
  yield* requireHost(io, name, project)
  const marker = markerOf(io.cwd, name)
  const runs = projectRuns(io.cwd, journal, io.env, {
    notStopped: threadNotStoppedRefusal, unrecorded: threadStartedUnrecordedRefusal,
  }, withStaffBrief)
  for (const session of live) {
    // The asking host is this session: it ends with its folder, not by stopping its own process
    // from inside the command that removes the folder.
    if (marker !== null && session.key === marker.key) continue
    yield* runs.sessions.end(session.key)
  }
  yield* Effect.sync(() => { stopPageUnit(io.cwd, name, io.env) })
  const record = readPageRecord(fileURLToPath(pageRecordUrl(io.cwd, name)))
  if (record !== null && pageAlive(record.pid)) {
    yield* Effect.sync(() => { process.kill(record.pid, 'SIGTERM') })
    for (let index = 0; index < 40 && pageAlive(record.pid); index++)
      yield* Effect.promise(() => Bun.sleep(50))
    if (pageAlive(record.pid)) return yield* Effect.fail(refuse('Unavailable', Rationale.make(
      'The Project page did not stop; nothing was removed.')))
  }
  const path = workArea(io.cwd, name)
  yield* projectLock(io.cwd, name)
  yield* Effect.sync(() => rmSync(path, { recursive: true, force: true }))
  return [`Deleted ${path}. Other projects in this folder are untouched.`]
}))


const projectCommand = (
  parsed: ReturnType<typeof parseArgs>, io: Parameters<typeof runProjectCli>[1], name: ProjectName,
) => Effect.gen(function* () {
  const env = io.env
  // The page server launches reviewers during work. The start path's own record and health
  // check decide the one line `work wait` shows when it is down.
  const pageServerDown = () => Effect.promise(async () => {
    const { pageServerUrl } = await import('../live/project-page.ts')
    return (await pageServerUrl(io.cwd, name, env)) === null
  })
  const explicit = parsed.positional.filter((word) => word.startsWith('run.') || word.startsWith('host.'))
  const token = explicit[0] ?? env.ARISTOTELES_TOKEN
  const [command, act, subject, ...extra] = parsed.positional.filter((word) => !explicit.includes(word))
  if (parsed.malformed || explicit.length > 1 || extra.length) return yield* Effect.fail(invalid())
  if (!command || command === 'help') return commandHelp()
  if (command === 'skill' && act === 'install' && !subject && !parsed.flags.length)
    return yield* Effect.sync(() => [installSkill(io.cwd)])

  const ownerShell = () => !token && !env.ARISTOTELES_SESSION
  // Setup commands need only the owner's shell; an owner choice needs the owner's terminal,
  // so the host cannot make it from its own AI shell.
  const ownerTerminal = () => ownerShell() && io.isTTY
  const ownerProblem = () => token || env.ARISTOTELES_SESSION
    ? refuse('WrongActor', Rationale.make('Use the owner’s terminal without a staff session or token.'))
    : refuse('WrongActor', Rationale.make('The owner’s terminal is required for this choice.'))
  const requireOwnerTerminal = () => ownerTerminal() ? Effect.void : Effect.fail(ownerProblem())
  const open = command === 'onboard' && act === 'open'
  const file = () => {
    const name = parsed.one('file')
    return name ? load(resolve(io.cwd, name)) : Effect.fail(invalid())
  }
  const read = () => {
    const value = parsed.one('on')
    return decode(ReadPosition, value !== undefined && /^\d+$/u.test(value) ? Number(value) : undefined)
  }
  const known = (keys: readonly string[]) => parsed.flags.every(([key, value]) => keys.includes(key) && typeof value === 'string') &&
    new Set(parsed.flags.map(([key]) => key)).size === parsed.flags.length
  const openingFile = () => Effect.gen(function* () {
    const name = parsed.one('file')
    if (name === undefined) return yield* Effect.fail(invalid())
    const path = resolve(io.cwd, name)
    const input = yield* yaml(yield* load(path), name)
    const configuration = yield* decodeOpening(input)
    const placeholders = placeholdersIn(input)
    if (placeholders.length) return yield* Effect.fail(refuse('InvalidInput', Rationale.make(placeholderIssue(name, placeholders))))
    return { name, input, configuration }
  })

  if (command === 'guidance') {
    if (act === 'list' && subject === undefined && known([])) {
      const path = guidancePath(io.cwd)
      if (!existsSync(path)) return ['No shared guidance yet.']
      const entries = yield* Effect.scoped(Effect.map(openGuidanceStore(io.cwd, 'Read'), (store) => store.list()))
      return entries.length
        ? entries.map((entry) => `${entry.kind}/${entry.name} v${entry.version}  ${entry.value._tag}`)
        : ['No shared guidance yet.']
    }
    if (act === 'show' && subject !== undefined && known([])) {
      const [kind, ...name] = subject.split('/')
      if (!kind || name.length === 0 || !Schema.is(Version.fields.kind)(kind)) return yield* Effect.fail(invalid())
      const path = guidancePath(io.cwd)
      if (!existsSync(path)) return ['No shared guidance yet.']
      const entries = yield* Effect.scoped(Effect.map(openGuidanceStore(io.cwd, 'Read'), (store) =>
        store.list().filter((entry) => entry.kind === kind && entry.name === name.join('/'))))
      if (!entries.length) return [`No guidance item ${subject}.`]
      return entries.map((entry) => JSON.stringify({
        kind: entry.kind, name: entry.name, version: entry.version,
        source: entry.source, acceptedIn: entry.acceptedIn, value: entry.value,
      }))
    }
    return yield* Effect.fail(invalid())
  }

  if (command === 'onboard' && act === 'rules' && !subject && known([]))
    return [JSON.stringify(proposalReviewDirection, null, 2)]

  if (command === 'onboard' && act === 'check') {
    if (subject || !known(['file'])) return yield* Effect.fail(invalid())
    const { name } = yield* openingFile()
    return [`OK · ${name} is a valid opening file.`]
  }

  if (open) {
    if (subject || !known(['file'])) return yield* Effect.fail(invalid())
    if (!ownerShell()) return yield* Effect.fail(ownerProblem())
    // An existing store must already be this format before any opening file is decoded or written.
    if (existsSync(dbPath(io.cwd, name))) yield* openProjectJournal(projectDirectoryAt(io.cwd), name, 'Read', env)
    const { input } = yield* openingFile()
    const journal = yield* openProjectJournal(projectDirectoryAt(io.cwd), name, 'Create', env)
    const actor = { _tag: 'Human', actor: { _tag: 'Human' } } as const
    const runs = projectRuns(io.cwd, journal, env, undefined, withStaffBrief)
    const result = yield* submit(journal, { read: 0, line: 'Project', move: 'open', input }).pipe(
      Effect.provideService(Authority, { actor: Effect.succeed(actor) }),
      withStaffProbe(runs.staffProbe),
    )
    return [words(result.event)]
  }

  const directory = projectDirectoryAt(io.cwd)
  if (command === 'session' && (act === 'collect' || act === 'ack' && env[PROJECT_ENV] !== undefined)) {
    if (!subject || !known([]) || !Schema.is(StaffSessionKey)(subject) || !/^session:[a-f0-9]{32}$/u.test(subject) ||
        directory.href !== env[PROJECT_ENV]) return yield* Effect.fail(denied())
    yield* requireTools(['tmux'])
    const pane = bootstrapPane(io.cwd, subject.slice(8))
    if (!pane || pane.pane !== env.TMUX_PANE || pane.socket !== env.TMUX?.split(',')[0]) return yield* Effect.fail(denied())
    const journal = yield* openProjectJournal(directory, name, 'Write', env)
    const provider = briefedProjectBootstrap(
      io.cwd, journal.directory, liveProjectBootstrap(io.cwd), withStaffBrief)
    if (act === 'collect') return [yield* collectProjectHost(hostSessionCredentials(io.cwd, journal, provider, env), subject, env[NONCE_ENV])]
    const operations = projectActivationOperations(io.cwd, journal, provider)
    yield* acknowledgeProjectHost(operations, subject, env[NONCE_ENV])
    const runs = projectRuns(io.cwd, journal, env, undefined, withStaffBrief)
    yield* Effect.result(runs.sessions.check(subject))
    const view = yield* readProject(journal)
    return ['Project host acknowledged.', ...(yield* startingWords(journal, view, subject))]
  }

  if (command === 'session' && act === 'ack') {
    if (!subject || !known([]) || !Schema.is(StaffSessionKey)(subject) || !/^session:[a-f0-9]{32}$/u.test(subject) ||
        env.ARISTOTELES_SESSION !== subject) return yield* Effect.fail(denied())
    yield* requireTools(['tmux'])
    const pane = bootstrapPane(io.cwd, subject.slice(8))
    if (!pane || pane.pane !== env.TMUX_PANE || pane.socket !== env.TMUX?.split(',')[0]) return yield* Effect.fail(denied())
    const journal = yield* openProjectJournal(directory, name, 'Write', env)
    const nonce = yield* decode(LaunchNonce, env[NONCE_ENV])
    const result = yield* projectRuns(io.cwd, journal, env, undefined, withStaffBrief).acknowledge(subject, nonce)
    return [...commitWords(result), ...(yield* startingWords(journal, result.state, subject))]
  }

  const allowed = ['onboard', 'status', 'ping', 'project', 'activation', 'session', 'usage', 'wait', 'send', 'brief', 'report', 'track', 'review', 'stopped', 'question', 'answer', 'assess', 'try-again', 'add-budget', 'take-as-is', 'drop', 'split', 'join-parts', 'redistribute', 'send-back', 'act']
  if (!allowed.includes(command)) return yield* Effect.fail(invalid())
  const ping = command === 'ping'
  if (ping && (act !== undefined || subject !== undefined || parsed.flags.length > 0))
    return yield* Effect.fail(invalid())
  const startRequest = command === 'session' && act === 'start' && !subject && known([])
  // A fresh host start creates the journal at the current format; ping reads it without
  // opening a writer; any other command opens it for writing.
  const journal = yield* openProjectJournal(directory, name, startRequest ? 'Create' : ping ? 'Read' : 'Write', env)
  if (startRequest) {
    const synced = yield* Effect.result(syncGuidance(journal))
    if (Result.isFailure(synced)) io.err(`Guidance sync: ${synced.failure.code} · ${synced.failure.why}`)
    else for (const notice of synced.success.notices) io.err(`Guidance: ${String(notice)}`)
  }
  const runs = projectRuns(io.cwd, journal, env, {
    notStopped: threadNotStoppedRefusal, unrecorded: threadStartedUnrecordedRefusal,
  }, withStaffBrief)
  const authenticate: Effect.Effect<AuthenticatedActor, Refusal> = token
    ? Effect.flatMap(decode(ProjectCredential, token), runs.authenticate)
    : ownerShell() ? activationOwner(journal) : Effect.fail(ownerProblem())
  // Any authenticated staff, host or review session act counts as activity. The local
  // liveness write is best effort: a failure never refuses the act.
  const noteActivity = (by: AuthenticatedActor): Effect.Effect<void> => by._tag === 'Human'
    ? Effect.void
    : Effect.sync(() => {
      try { noteStaffActivity(io.cwd, name, by.session.staff, by.session.key) } catch { /* best effort */ }
    })
  const actor = authenticate.pipe(Effect.tap(noteActivity))
  const asActor = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(
    Effect.provideService(Authority, { actor }), Effect.provideService(CommitSubmission, runs.commitSubmission),
    withStaffProbe(runs.staffProbe),
  )
  const requireOwner = Effect.flatMap(actor, (by) => by._tag === 'Human' ? Effect.void : Effect.fail(denied()))
  let loaded = yield* Effect.result(readProject(journal))
  if (loaded._tag === 'Failure' && startRequest) {
    yield* openHostProject(io, name, journal)
    loaded = yield* Effect.result(readProject(journal))
  }
  const project = loaded._tag === 'Success' ? loaded.success : yield* Effect.fail(loaded.failure)
  // A thread whose session has ended is history: no command from that thread may act again,
  // even as the owner shell that started it. An Ended record drops its address, so the
  // session's own acknowledgement event names the thread it bound.
  if (env.T3CODE_THREAD_ID !== undefined) {
    const ended = new Set([...project.sessions.values()].filter((session) => session._tag === 'Ended').map((session) => session.key))
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const endedThread = ended.size > 0 && events.some((event) => event.line === 'Session' && ended.has(event.key) &&
      'address' in event.input && event.input.address._tag === 'Thread' &&
      event.input.address.thread === env.T3CODE_THREAD_ID)
    if (endedThread) return yield* Effect.fail(refuse('RetiredSession', Rationale.make('This T3 Code thread’s session has ended.')))
  }
  if (ping) {
    const by = yield* authenticate
    if (by._tag === 'Human')
      return yield* Effect.fail(refuse('WrongActor', Rationale.make('Only a staff session can ping the liveness record.')))
    const record = yield* Effect.sync(() => noteStaffActivity(io.cwd, name, by.session.staff, by.session.key))
    if (record === null)
      return yield* Effect.fail(refuse('Unavailable', Rationale.make('The staff liveness record could not be written.')))
    return [`Pong ${record.session} ${new Date(record.at.epochMilliseconds).toISOString()}`]
  }
  if (startRequest) {
    const address = yield* currentRunner(env)
    const host = staffOf(project, hostRole(project).key)
    if (!host) return yield* Effect.fail(invalid())
    const latest = [...project.sessions.values()].findLast((session) => session.staff === host.key)
    const existing = latest ? project.sessions.get(latest.key) : undefined
    if (existing?._tag === 'Live') return ['The host session is already live.']
    const started = yield* runs.startCurrent(host, newStaffSession(), address)
    return ['Host session ' + started.key, 'ARISTOTELES_TOKEN=' + started.token,
      'This is the host session. Keep the token private; run work again for the onboarding step.']
  }
  const projectCommands = liveTaskCommands(io.cwd)

  if ((command === 'status' || (command === 'onboard' && act === 'status')) && !subject && known([])) {
    yield* actor
    return [JSON.stringify(Schema.encodeSync(Projection)(project), null, 2)]
  }
  if (command === 'onboard' && act === 'show' && known([])) {
    yield* actor
    const key = yield* decode(ProposalKey, subject)
    const proposal = project.proposals.get(key)
    if (!proposal) return yield* Effect.fail(invalid())
    return ['Read ' + project.read, JSON.stringify(Schema.encodeSync(Proposal)(proposal), null, 2)]
  }
  if (command === 'usage') {
    if (subject !== undefined || extra.length) return yield* Effect.fail(invalid())
    const session = act as Of<typeof StaffSessionKey> | undefined
    const flags = parsed.flags
    const proper = flags.every(([key, value]) =>
      (key === 'model' && value === true) || (key === 'tokens' && typeof value === 'string')) &&
      new Set(flags.map(([key]) => key)).size === flags.length
    if (!proper) return yield* Effect.fail(invalid())
    const measured = parsed.one('tokens')
    // The per-model view is read-only and needs no session. A manual report names its own
    // session and only corrects that paused or ended observation.
    if (session === undefined) {
      if (measured !== undefined || !flags.some(([key]) => key === 'model')) return yield* Effect.fail(invalid())
      yield* actor
      return [...projectUsageWords(project, yield* journal.eventsAfter(ReadPosition.make(0)))]
    }
    if (measured === undefined || !Schema.is(StaffSessionKey)(session))
      return yield* Effect.fail(invalid())
    // A manual report is an owner-terminal act, never the host's or a staff token's.
    yield* requireOwnerTerminal()
    if (!/^\d+$/u.test(measured)) return yield* Effect.fail(invalid())
    const tokens = yield* decode(TokenCount, Number(measured))
    const committed = yield* runs.sessions.recordUsage(session, tokens)
    if (!committed) return yield* Effect.fail(refuse('WrongMove', Rationale.make(
      'That session cannot record usage.')))
    const view = yield* readProject(journal)
    return [`Recorded ${tokens} tokens on ${session}.`, ...commitWords(committed),
      ...projectUsageWords(view, yield* journal.eventsAfter(ReadPosition.make(0)))]
  }
  if (command === 'session' && known([])) {
    yield* requireOwner
    if (act === 'launch') {
      const host = hostSession(project) ?? (() => {
        const assigned = staffOf(project, hostRole(project).key)
        return assigned ? latestSession(project, assigned) : undefined
      })()
      const runner = host?._tag === 'Live' || host?._tag === 'Paused' ? host.address
        : yield* currentRunner(env)
      if (runner._tag === 'Pane') yield* requireTools(['tmux'])
      const staff = yield* decode(StaffKey, subject)
      const key = newStaffSession()
      const result = yield* runs.sessions.launch(staff, key, staffedIn(project))
      // The wait for the launched pane's words keeps the host wait the wait began under.
      const { history } = yield* readProjectWithHistory(journal)
      const deadline = Date.now() + Number(settingsOf(project, history.guidance).hostWait) * 60_000
      let phase: string | undefined
      for (;;) {
        const view = yield* readProject(journal)
        phase = view.sessions.get(key)?._tag
        if (phase === 'Live' || Date.now() >= deadline) break
        if (runner._tag === 'Pane' && observeBootstrap(io.cwd, key.slice(8)) === 'ended') {
          return ['Staff session ' + key, words(result.event),
            `The session was created, but its pane exited. Check the staff launch template ${staffByKey(project, staff)?.launch ?? '(unknown)'}.`]
        }
        yield* Effect.promise(() => Bun.sleep(100))
      }
      // A thread launch already ran its checks after the thread answered; a pane becomes live
      // only after its own acknowledgement, so the launching command probes it once here.
      if (phase === 'Live' && runner._tag === 'Pane') yield* Effect.result(runs.sessions.check(key))
      return ['Staff session ' + key, words(result.event),
        phase === 'Live' ? 'The session is live.' : runner._tag === 'Pane'
          ? 'The session is starting in its pane.' : 'The session is starting in its thread.']
    }
    if (act === 'end') {
      const key = yield* decode(StaffSessionKey, subject)
      const result = yield* runs.sessions.end(key)
      return result ? commitWords(result) : ['The session is already ended.']
    }
    if (act === 'observe') {
      const key = yield* decode(StaffSessionKey, subject)
      const result = yield* runs.sessions.observe(key)
      const view = yield* readProject(journal)
      const message = sessionPhaseWords(view.sessions.get(key)?._tag)
      return result ? [...commitWords(result), message] : [message]
    }
    return yield* Effect.fail(invalid())
  }
  if (command === 'activation' && known([]) && !subject && (act === 'resume' || act === 'relaunch' || act === 'rollback')) {
    yield* requireOwnerTerminal()
    yield* requireOwner
    yield* requireTools(['tmux'])
    yield* resumeProjectActivation(journal,
      projectActivationOperations(io.cwd, journal, briefedProjectBootstrap(
        io.cwd, journal.directory, liveProjectBootstrap(io.cwd), withStaffBrief)), act)
    return ['Activation updated.']
  }
  if (command === 'wait' && !act && !subject && known(['on'])) {
    const on = parsed.flags.length ? yield* read() : undefined
    const by = yield* actor
    // Resume any review whose command run was interrupted, not only its reporter.
    yield* Effect.result(runReadyTaskCommands(journal, projectCommands))
    // The host's (and owner's) wait warns about Quiet and Gone staff from the same derivation
    // the page reads. Runner probes run only when observationDue says the cached one is stale.
    const waitWarnings = (view: Project, events: readonly StoredEvent[], history: History) =>
      Effect.gen(function* () {
        if (by._tag !== 'Host' && by._tag !== 'Human') return [] as readonly string[]
        const now = yield* DateTime.now
        const records = new Map(readLivenessRecords(io.cwd, name))
        const hostWait = settingsOf(view, history.guidance).hostWait
        const rows = projectStaffLiveness(view, events, records, now, history.guidance, processAlive)
        for (const row of rows) {
          const session = view.sessions.get(row.session)
          if (!session || (session._tag !== 'Live' && session._tag !== 'Paused')) continue
          const record = records.get(row.session)
          if (!observationDue(record, now, hostWait)) continue
          const observed = probeLivenessSession(io.cwd, name, session, env, now)
          const written = recordLivenessObservation(io.cwd, name, row.staff, row.session,
            observed.result, observed.at)
          if (written !== null) records.set(row.session, written)
        }
        return hostWarnings(view, events, records, now, history.guidance, processAlive).flatMap((row) => {
          const staff = staffByKey(view, row.staff, history.guidance)
          const line = staffLivenessWarningWords(String(staff?.name ?? row.staff), row.state)
          return line === undefined ? [] : [line]
        })
      })
    if (by._tag === 'Human') {
      const { project: view, events, history } = yield* readProjectWithHistory(journal)
      const waits = ownerWaits(view, view.owner, events, yield* DateTime.now, history)
      // A run spent on its budget waits for the owner's addition — whether already Raised or
      // crossed while idle — shown as the exact command like every other due owner step.
      const budget = waits.flatMap((wait) =>
        wait.for === 'Choose' && wait.subject._tag === 'Task' && (
          (wait.subject.task.phase._tag === 'Raised' && raisedReason(wait.subject.task.phase) === 'Budget') ||
          wait.subject.task.phase._tag === 'Sent' || wait.subject.task.phase._tag === 'Working' ||
          wait.subject.task.phase._tag === 'Split')
          ? [`work add-budget ${wait.subject.task.key} --on=${view.read}`] : [])
      const down = yield* pageServerDown()
      return [...(yield* waitWarnings(view, events, history)), ...budget,
        ...(view.phase._tag === 'Onboarding' ? [onboardingStepWords(view)] : []),
        ...(down ? [pageServerDownWords()] : ['Open the Project page to see what needs your attention.'])]
    }
    const ahead = () => refuse('Stale', Rationale.make(guideText('pointer/ReadAhead')))
    const continuation = (position: Of<typeof ReadPosition>) => guideText('pointer/ContinueWait', { read: position })
    if (by._tag === 'Review') {
      const taskReview = by.line === 'Task' ? yield* waitOnTaskReview(journal, Effect.succeed(by)) : null
      const loaded = taskReview ?? (yield* readProjectWithHistory(journal))
      const view = loaded.project
      const history = loaded.history
      const events = loaded.events
      if (on !== undefined && on > view.read) return yield* Effect.fail(ahead())
      const after = ReadPosition.make(Math.max(by.queuedIn, on ?? by.queuedIn))
      // A fresh review may serve a whole guidance group: every member shares the group's
      // credential. Wait prints each member's own findings, not only the head's.
      const group = taskReview
        ? [...view.tasks.values()].filter((task) => {
          const phase = task.phase
          return phase._tag === 'Reviewing' && phase.assignment._tag === 'Assigned' &&
            phase.assignment.actor.key === by.session.key && phase.assignment.queuedIn === by.queuedIn
        }).sort((left, right) => left.changedIn - right.changedIn)
        : []
      const assigned = new Set(group.length ? group.map(({ key }) => key) : [by.key])
      const updates = (yield* journal.eventsAfter(after)).filter((event) =>
        event.number <= view.read && event.line === by.line && assigned.has(event.key) &&
        event.from === 'Reviewing' && event.move === 'assign' &&
        event.actor._tag === 'Session' && event.actor.key === by.session.key,
      ).map((event) => sessionUpdateWords(view, by.session, event))
      if (taskReview) {
        return [...updates,
          taskReviewWaitText(view, history, events, group, taskReview.task.key, view.read,
            (task) => taskViewerModel(view, task, by)),
          continuation(view.read),
        ]
      }
      if (by.line !== 'Proposal') return yield* Effect.fail(invalid())
      const proposal = view.proposals.get(by.key)
      if (!proposal || proposal.phase._tag !== 'Reviewing' || proposal.phase.assignment._tag !== 'Assigned' ||
          proposal.phase.assignment.actor.key !== by.session.key || proposal.phase.assignment.queuedIn !== by.queuedIn)
        return yield* Effect.fail(refuse('RetiredSession', Rationale.make('Read from the current fresh review.')))
      return [...updates, 'Draft for review (proposal.json)', proposalReviewText(proposal.subject),
        proposalReviewDirection.name,
        JSON.stringify(proposalReviewRules(proposal.subject.value._tag), null, 2),
        guideText('pointer/Review', { key: proposal.key, read: view.read }),
        continuation(view.read),
      ]
    }
    if (by._tag !== 'Staff' && by._tag !== 'Host') return yield* Effect.fail(invalid())
    const waiting = by
    const shownWarnings = new Set<string>()
    const streamWarnings = (warnings: readonly string[]) => {
      for (const line of warnings) if (!shownWarnings.has(line)) io.out(line)
      shownWarnings.clear()
      for (const line of warnings) shownWarnings.add(line)
    }
    const finalWarnings = (warnings: readonly string[]) =>
      warnings.filter((line) => !shownWarnings.has(line))
    let recordedWait = false
    let listenersInstalled = false
    let idlePrinted = false
    const clearWait = () => {
      if (!recordedWait) return
      recordedWait = false
      try { clearLivenessWait(io.cwd, name, waiting.session.staff, waiting.session.key) } catch { /* best effort */ }
    }
    let removeListeners = () => {}
    const onExit = () => { clearWait() }
    const signalNames = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
    const onSignal = (signal: NodeJS.Signals) => {
      clearWait()
      removeListeners()
      try { process.kill(process.pid, signal) } catch { /* fall through */ }
      process.exit(signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : 143)
    }
    const installListeners = () => {
      if (listenersInstalled) return
      listenersInstalled = true
      process.on('exit', onExit)
      for (const signal of signalNames) process.on(signal, onSignal)
      removeListeners = () => {
        if (!listenersInstalled) return
        listenersInstalled = false
        process.off('exit', onExit)
        for (const signal of signalNames) process.off(signal, onSignal)
      }
    }
    const cleanup = () => {
      clearWait()
      removeListeners()
    }
    return yield* Effect.gen(function* () {
      for (;;) {
        const { project: view, history, events, session, step } = yield* waitOnProject(
          journal, Effect.succeed(waiting.session.key), on)
        if (on !== undefined && on > view.read) return yield* Effect.fail(ahead())
        const after = sessionRead(session, events, on)
        const updates = sessionUpdates(view, session, events, after).map((event) => sessionUpdateWords(view, session, event))
        const warnings = yield* waitWarnings(view, events, history)
        const follow = continuation(view.read)
        const isIdle = step._tag === 'Awaiting' && updates.length === 0
        if (!isIdle) {
          const warningLines = finalWarnings(warnings)
          if (step._tag === 'Introduction') return [...warningLines, ...updates, projectIntroductionWords(step.subject, history.guidance, session, step.read)]
          if (step._tag !== 'Available') {
            // Nothing due for this session still names every task it owes or serves and why, so a
            // journal-derived held task is never silent; the page shows the same reasons per row.
            const assigned = staffOfSession(view, by.session)
            const waitingWords = assigned ? staffWaitingWords(view, assigned, events) : []
            const down = yield* pageServerDown()
            return [...warningLines, ...updates, ...(view.phase._tag === 'Onboarding' ? [onboardingStepWords(view)] : []), by._tag === 'Host'
              ? 'The bound host can send a task. Read ' + view.read + '.' : 'Nothing is due.',
              ...(down ? [pageServerDownWords()] : []), ...waitingWords, follow]
          }
          const { subject, read: basis } = step
          if (subject._tag === 'Question') return [...warningLines, ...updates, ...projectQuestionWords(subject, basis), follow]
          if (subject._tag === 'Proposal') return [...warningLines, ...updates, 'Read ' + basis + '. Proposal ' + subject.proposal.key + ' is due.', follow]
          const task = subject.task
          const brief = (subject: Task) => projectTaskWords(view, subject, null, history, events,
            taskViewerModel(view, subject, by))
          if (step.for === 'Assign') {
            const committed = yield* runs.sessions.child(by.session.key, task.key, 'Review', staffedIn(view))
            const changed = sessionUpdates(committed.state, session, yield* journal.eventsAfter(view.read), view.read)
            return [...warningLines, ...updates, ...changed.map((event) => sessionUpdateWords(committed.state, session, event)),
              'Opened a fresh task review.', words(committed.event), continuation(committed.state.read)]
          }
          if (step.for === 'Stop') {
            // A requested stop is confirmed by the staff whose attempt runs; a dropped task's
            // missing finding is settled by its sender with the drop's own move.
            const settle = task.phase._tag === 'Dropped'
            return [...warningLines, ...updates, brief(task),
              settle
                ? guideText('pointer/DropSettled', { task: task.key, read: view.read })
                : guideText('pointer/Stopped', { task: task.key, read: view.read }), follow]
          }
          if (step.for === 'Interference') return [...warningLines, ...updates, brief(task),
            'Review the reported interference; the sender and app decide how to handle the shared checkout.', follow]
          if (step.for === 'Split') return [...warningLines, ...updates, brief(task),
            guideText('pointer/Split', { task: task.key, read: basis }), follow]
          if (step.for === 'Assess') return [...warningLines, ...updates, brief(task),
            guideText('pointer/Assess', { task: task.key, read: basis }), follow]
          if (step.for === 'TryAgain') return [...warningLines, ...updates, brief(task),
            guideText('pointer/TryAgain', { task: task.key, read: basis }), follow]
          if (step.for === 'DraftFix') return [...warningLines, ...updates, brief(task),
            guideText('pointer/Fix', { read: basis }), follow]
          if (step.for === 'Contract') return [...warningLines, ...updates, brief(task),
            guideText('pointer/Contract', { read: basis }), follow]
          return [...warningLines, ...updates, brief(task),
            guideText('pointer/Report', { task: task.key, read: basis }), follow]
        }
        // No due step and no applicable change: stay running as this session's idle wait,
        // record its pid beside the journal, and print the same waiting lines immediately.
        if (!recordedWait) {
          recordedWait = true
          installListeners()
          try {
            setLivenessWait(io.cwd, name, waiting.session.staff, waiting.session.key,
              ProcessId.make(process.pid))
          } catch { /* best effort: the journal wait still works without the local record */ }
        }
        const assigned = staffOfSession(view, by.session)
        const waitingWords = assigned ? staffWaitingWords(view, assigned, events) : []
        const down = yield* pageServerDown()
        const idleLines = [
          ...(view.phase._tag === 'Onboarding' ? [onboardingStepWords(view)] : []),
          by._tag === 'Host'
            ? 'The bound host can send a task. Read ' + view.read + '.' : 'Nothing is due.',
          ...(down ? [pageServerDownWords()] : []), ...waitingWords, follow,
        ]
        if (idlePrinted) {
          streamWarnings(warnings)
        } else {
          streamWarnings(warnings)
          io.out(idleLines.join('\n'))
          idlePrinted = true
        }
        for (;;) {
          yield* Effect.promise(() => Bun.sleep(100))
          const fresh = yield* journal.eventsAfter(view.read)
          if (fresh.length > 0) break
          streamWarnings(yield* waitWarnings(view, events, history))
        }
        yield* Effect.result(runReadyTaskCommands(journal, projectCommands))
      }
    }).pipe(Effect.ensuring(Effect.sync(cleanup)))
  }
  if (command === 'brief' && act && !subject && known([]))
    return [yield* projectBriefCommand(journal, act).pipe(asActor)]
  if (command === 'add-budget' && act && !subject && known(['on', 'tokens', 'minutes'])) {
    // Extending a limit is the owner's choice, like take-as-is and drop. Each dimension is
    // optional; a given one is a positive integer (0 is not a limit) and blank is Unlimited.
    yield* requireOwnerTerminal()
    const key = yield* decode(TaskKey, act)
    const rawTokens = parsed.one('tokens')
    const rawMinutes = parsed.one('minutes')
    if (rawTokens === undefined && rawMinutes === undefined) return yield* Effect.fail(invalid())
    const positive = (raw: string) => /^[1-9]\d*$/u.test(raw)
    if ((rawTokens !== undefined && !positive(rawTokens)) || (rawMinutes !== undefined && !positive(rawMinutes)))
      return yield* Effect.fail(invalid())
    const tokens = rawTokens === undefined
      ? { _tag: 'Unlimited' as const }
      : { _tag: 'Limited' as const, max: yield* decode(TokenCount, Number(rawTokens)) }
    const minutes = rawMinutes === undefined
      ? { _tag: 'Unlimited' as const }
      : { _tag: 'Limited' as const, max: yield* decode(BudgetMinutes, Number(rawMinutes)) }
    return commitWords(yield* projectAddBudgetCommand(journal, key, yield* read(), { tokens, minutes }).pipe(asActor))
  }

  if (command === 'project' && act === 'delete' && subject && !parsed.one('file') &&
      parsed.flags.every(([key]) => key === 'confirm')) {
    const target = yield* decode(ProjectName, subject)
    const confirm = parsed.one('confirm')
    return yield* deleteProjectCommand(io, target, confirm === undefined ? undefined : yield* decode(ProjectName, confirm))
  }
  if (!known(['on', 'file', 'why'])) return yield* Effect.fail(invalid())
  const basis = yield* read()
  const write = (input: Submission) => submit(journal, input).pipe(asActor)
  if (command === 'act') {
    if (act === 'relay' && !subject && known(['on', 'file']))
      return commitWords(yield* projectActCommand(journal, basis, yield* file()).pipe(asActor))
    return yield* Effect.fail(invalid())
  }
  if (command === 'stopped' && act && !subject && known(['on', 'file'])) {
    const key = yield* decode(TaskKey, act)
    const by = yield* actor
    const view = yield* readProject(journal)
    const task = view.tasks.get(key)
    const pending = task && taskDropRequest(task)
    const head = { read: basis, line: 'Task', key, _tag: 'stopped', move: 'stopped' } as const
    if (!task || !pending) return yield* Effect.fail(invalid())
    const found = yield* decode(Found, yield* yaml(yield* file(), parsed.one('file') ?? 'the finding'))
    const work = pending.work
    const recordStop = (committed: Committed) => Effect.gen(function* () {
      if (by._tag !== 'Staff' && by._tag !== 'Review') return
      yield* Effect.result(recordStaffCheck(journal, committed.state, by.session.key, { _tag: 'Stopped' }))
    })
    if (work._tag === 'Attempt') {
      if (by._tag !== 'Staff' || by.session.key !== work.session) return yield* Effect.fail(invalid())
      const committed = yield* write({ ...head,
        input: { _tag: 'Work', attempt: work.attempt, found } })
      yield* recordStop(committed)
      return commitWords(committed)
    }
    const { assignment } = work
    const reviewStop = by._tag === 'Review' && by.line === 'Task'
      ? { key: by.session.key, queuedIn: by.queuedIn }
      : undefined
    if (reviewStop && reviewStop.key === assignment.actor.key &&
        reviewStop.queuedIn === assignment.queuedIn) {
      const committed = yield* write({ ...head,
        input: { _tag: 'Review', queuedIn: reviewStop.queuedIn, found } })
      yield* recordStop(committed)
      yield* Effect.result(runs.review)
      return commitWords(committed)
    }
    return yield* Effect.fail(invalid())
  }
  if (command === 'onboard' && act === 'submit' && !subject && known(['on', 'file'])) {
    const result = yield* projectOnboard(journal, basis, yield* file(), runs.review).pipe(asActor)
    return commitWords(result)
  }
  if (command === 'onboard' && (act === 'accept' || act === 'remove' || act === 'send-back') &&
      known(act === 'send-back' ? ['on', 'why'] : ['on'])) {
    yield* requireOwnerTerminal()
    const key = yield* decode(ProposalKey, subject)
    const proposal = { read: basis, line: 'Proposal', key } as const
    const request: Submission = act === 'send-back'
      ? { ...proposal, _tag: 'sendBack', move: 'sendBack', input: { why: yield* decode(Rationale, parsed.one('why')) } }
      : act === 'accept'
        ? { ...proposal, _tag: 'accept', move: 'accept', input: {} }
        : { ...proposal, _tag: 'remove', move: 'remove', input: {} }
    return commitWords(yield* write(request))
  }
  if (act && !subject && (command === 'assess' || command === 'try-again' || command === 'take-as-is' || command === 'drop')) {
    const key = yield* decode(TaskKey, act)
    const head = { read: basis, line: 'Task', key } as const
    if (command === 'assess' && known(['on', 'file'])) {
      const input = yield* decode(Assessment, yield* yaml(yield* file(), parsed.one('file') ?? 'the input file'))
      return commitWords(yield* write({ ...head, _tag: 'assess', move: 'assess', input }))
    }
    if (command === 'try-again' && known(['on']))
      return commitWords(yield* write({ ...head, _tag: 'tryAgain', move: 'tryAgain', input: {} }))
    if (command === 'take-as-is' && known(['on', 'why'])) {
      yield* requireOwnerTerminal()
      const why = yield* decode(Rationale, parsed.one('why'))
      const committed = yield* write({ ...head, _tag: 'takeAsIs', move: 'takeAsIs', input: { why } })
      yield* Effect.result(runs.review)
      return commitWords(committed)
    }
    if (command === 'drop' && known(['on', 'why', 'file'])) {
      if (ownerShell() && !io.isTTY) return yield* Effect.fail(ownerProblem())
      const named = parsed.one('file')
      // A dropped task's drop is the settle move: the sender reports the missing finding.
      const settled = project.tasks.get(key)?.phase
      if (settled?._tag === 'Dropped') {
        if (named === undefined) return yield* Effect.fail(invalid())
        const found = yield* decode(Found, yield* yaml(yield* file(), named))
        return commitWords(yield* write({ ...head, _tag: 'drop', move: 'drop', input: { why: settled.why, found } }))
      }
      const why = yield* decode(Rationale, parsed.one('why'))
      // A started drop reads the whole finding, evidence included, from its checked file.
      const found = named === undefined ? { _tag: 'None' as const }
        : yield* decode(Found, yield* yaml(yield* file(), named))
      const committed = yield* write({ ...head, _tag: 'drop', move: 'drop', input: { why, found } })
      yield* Effect.result(runs.review)
      return commitWords(committed)
    }
    return yield* Effect.fail(invalid())
  }
  if (!known(['on', 'file'])) return yield* Effect.fail(invalid())
  if (act && !subject && (command === 'split' || command === 'join-parts' || command === 'redistribute' ||
      command === 'send-back')) {
    const key = yield* decode(TaskKey, act)
    const input = yield* yaml(yield* file(), parsed.one('file') ?? 'the input file')
    const move = command === 'join-parts' ? 'joinParts' : command === 'send-back' ? 'back' : command
    return commitWords(yield* submit(journal, { read: basis, line: 'Task', key, move, input }).pipe(asActor))
  }
  if (command === 'send' && !act && !subject)
    return commitWords(yield* projectSendCommand(journal, basis, yield* file()).pipe(asActor))
  if (command === 'report' && act && !subject)
    return [words((yield* projectReportCommand(journal, act, basis, yield* file(), projectCommands).pipe(asActor)).event)]
  if (command === 'track' && act && !subject)
    return commitWords(yield* projectTrackCommand(journal, act, basis, yield* file()).pipe(asActor))
  if (command === 'review' && act && !subject) {
    const name = parsed.one('file') ?? 'the input file'
    const content = yield* file()
    if (Schema.is(ProposalKey)(act)) {
      const input = yield* decode(Schema.Struct({ findings: ReviewFindings, risk: Risk }), yield* yaml(content, name))
      const result = yield* write({ read: basis, line: 'Proposal', key: act, _tag: 'review', move: 'review', input })
      yield* Effect.result(runs.review)
      return [words(result.event)]
    }
    const key = yield* decode(TaskKey, act)
    const members = yield* reviewMembers(key, yield* yaml(content, name))
    return [words((yield* submit(journal, { read: basis, line: 'Task', key, _tag: 'review', move: 'review', input: { members } }).pipe(asActor)).event)]
  }
  if ((command === 'question' || command === 'answer') && act && !subject)
    return [words((yield* projectQuestionCommand(journal, command, act, basis, yield* file()).pipe(asActor)).event)]
  return yield* Effect.fail(invalid())
})

// The process's own surface at the CLI boundary: the directory, the environment, and the writers.
// It is a parameter shape, not a ruled contract: every command decodes its input and refuses a
// bad one. `isTTY` distinguishes the owner's terminal from the host's shell; owner choices gate on it.
export const runProjectCli = async (argv: readonly string[], io: {
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly out: (line: string) => void
  readonly err: (line: string) => void
  readonly isTTY: boolean
}): Promise<0 | 1 | 3> => {
  const args = argv.filter((word) => word !== '--noguide' && !word.startsWith('--project'))
  const parsed = parseArgs(args)
  const parsedCommand = commandWords(parsed)
  if (parsedCommand[0] === 'help') {
    const target = parsed.positional.filter((word) => word !== 'help' && !word.startsWith('-'))
    io.out(commandHelp(argv.includes('--noguide'), target).join('\n'))
    return 0
  }
  // Checking an opening file and printing its rules read no project; the guidance store belongs
  // to the folder, so listing and showing it needs no project either. Every other command
  // resolves the one project it acts on.
  const readsNoJournal = (parsedCommand[0] === 'onboard' &&
    (parsedCommand[1] === 'check' || parsedCommand[1] === 'rules')) ||
    (parsedCommand[0] === 'skill' && parsedCommand[1] === 'install') ||
    (parsedCommand[0] === 'guidance' && (parsedCommand[1] === 'list' || parsedCommand[1] === 'show'))
  const result = await Effect.runPromiseExit(Effect.scoped(Effect.flatMap(
    readsNoJournal ? Effect.succeed(ProjectName.make('unused'))
      : resolveProjectFromArgv(io.cwd, io.env, argv),
    (name) => projectCommand(parsed, io, name),
  )).pipe(
    Effect.catch((failure) => Effect.sync(() => {
      const hint = refusalHint(failure.code)
      io.err(`${failure.code} · ${failure.why}${hint === undefined ? '' : `\n${hint}`}`)
      return null
    })),
  ))
  if (Exit.isFailure(result)) { io.err('The project command failed.'); return 3 }
  if (result.value === null) return 1
  // Every command prints its guide with its output; --noguide keeps the output alone.
  io.out((argv.includes('--noguide') ? result.value : [...result.value, ...guideLines(args, commandWords(parsed))]).join('\n'))
  return 0
}

// The one onboarding step the owner sees, derived from the owner's next step and the
// project's phase. The page is where the owner accepts, sends back, and activates.
const onboardingStep = (project: Project): string => {
  if (project.phase._tag === 'Activating') return 'waiting for the host to acknowledge activation'
  if (project.phase._tag === 'RollingBack') return 'restoring the approved files'
  return onboardingStepWords(project)
}

// Plain `work`: link the skill, then print the next step for this folder's state with the
// guide of the command that state needs. The page is started only before a project exists;
// onboarding and active projects already have their own state on the page and in the journal.
export const plainWorkCommand = async (
  io: Parameters<typeof runProjectCli>[1], noguide: boolean,
  startPage: (
    dir: string, name: ProjectName, env: Parameters<typeof runProjectCli>[1]['env'],
  ) => Promise<0 | 1 | 3>,
): Promise<0 | 1 | 3> => {
  try {
    io.out(installSkill(io.cwd))
  } catch {
    io.err(guideText('pointer/SkillInstall'))
  }
  const guide = (command: readonly string[]) => {
    if (!noguide) io.out(guideLines([], command).join('\n'))
  }
  const resolved = await Effect.runPromise(Effect.result(resolveProjectFromArgv(io.cwd, io.env, [])))
  if (resolved._tag === 'Failure') {
    io.err(`${resolved.failure.code} · ${resolved.failure.why}`)
    return 1
  }
  const name = resolved.success
  // The page server launches reviewers during work; plain `work` says when it is down.
  const pageServerDown = async () => {
    const { pageServerUrl } = await import('../live/project-page.ts')
    return (await pageServerUrl(io.cwd, name, io.env)) === null
  }
  const loaded = await Effect.runPromise(Effect.scoped(Effect.result(Effect.gen(function* () {
    const journal = yield* openProjectJournal(projectDirectoryAt(io.cwd), name, 'Read', io.env)
    const project = yield* readProject(journal)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    return { project, events }
  }))))
  if (loaded._tag === 'Failure') {
    // A current journal with no project row is the opening state; so is a missing journal. Any
    // other refusal (an old file at the default path, a newer journal, a foreign file) names
    // itself instead of sending the person to onboarding over a store that cannot open.
    const { code, why } = loaded.failure
    if (code !== 'WrongMove' && !projectJournalMissing(io.cwd, name)) {
      io.err(`${code} · ${why}`)
      return 1
    }
    // The host opens the project here, with its own staff card and the default Host and
    // Pipeline roles; the owner's first page is Set up -> Directions.
    const opened = await Effect.runPromise(Effect.scoped(Effect.result(openHostProject(io, name))))
    if (opened._tag === 'Failure') {
      io.err(`${opened.failure.code} · ${opened.failure.why}`)
      return 1
    }
    const started = await startPage(io.cwd, name, io.env)
    if (started === 0) {
      io.out('The host opened the project. The page shows Set up -> Directions; the owner accepts, sends back, and activates there.')
      guide(['onboard', 'status'])
    }
    return started
  }
  const { project } = loaded.success
  if (project.phase._tag === 'Started') {
    io.out(guideText('pointer/ActiveWait'))
    if (await pageServerDown()) io.out(pageServerDownWords())
    guide(['wait'])
    return 0
  }
  io.out(`Onboarding: ${onboardingStep(project)}.`)
  io.out('The owner accepts, sends back, and activates on the page; the host runs the setup commands.')
  if (await pageServerDown()) io.out(pageServerDownWords())
  guide(['onboard', 'status'])
  return 0
}
