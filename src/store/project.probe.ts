import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Effect, Schema } from 'effect'
import { acknowledgeSession, reserveSession } from '../../core/actions/staff-session.ts'
import { Authority, StaffProbe, submit } from '../../core/actions/project.ts'
import { boundHostSession, staffedIn,
  LiveSession, Owner, OpeningRole, ReadPosition, Subscription, Rationale, refuse,
  type EventNumber, type Runner, type Refusal, type Project, type StaffKey, type StaffSessionKey,
  staffByKey, type Of, type Projection, type StoredActor,
  Staff, ProjectName, type StaffCheck } from '../../core/schema/project.ts'
import type { Committed, Journal } from '../services/project.ts'
import { openProjectJournal } from './project.ts'
import { startProjectServer } from '../../adapters/web/project-server.ts'

export const role = (name: 'host' | 'pipeline' | 'maker') => Schema.decodeUnknownSync(OpeningRole)({
  key: 'role:' + name,
  name,
  icon: `https://example.test/roles/${name}.svg`,
  responsibility: {
    number: 1, acceptedIn: 1,
    value: {
      summary: { lead: 'Review work', points: ['Check the output against the direction.'] },
      introduction: 'Start with the evidence', duties: ['Check output'],
    },
  },
})
export const owner = Schema.decodeUnknownSync(Owner)({ _tag: 'Human' })
export const human: StoredActor = { _tag: 'Human' }
export const host = role('host')
export const pipeline = role('pipeline')
export const subscription = Schema.decodeUnknownSync(Subscription)({
  key: 'subscription:local', account: 'test', plan: 'fixed', usageWindow: 300,
  sessions: { _tag: 'Unlimited' }, estimate: { _tag: 'NoEstimate' },
})
export const staff = Schema.decodeUnknownSync(Staff)({
  _tag: 'Staff', key: 'staff:worker', name: 'Worker', roles: [host.key, pipeline.key],
  subagents: { _tag: 'Present', count: 2, model: 'test-model', roles: [host.key, pipeline.key] },
  model: 'test-model', launch: 'agent', why: 'Read the evidence', subscription: subscription.key,
  checks: [{ _tag: 'Started' }, { _tag: 'Watched' }],
})
// An opening fixture encodes staff without the trial checks the engine records at open.
export const openingStaff = (member: Staff) => {
  const { checks: _checks, ...input } = Schema.encodeSync(Staff)(member)
  return input
}
export const staffProbe = {
  opening: (): Effect.Effect<readonly StaffCheck[], Refusal> =>
    Effect.succeed([{ _tag: 'Started' }, { _tag: 'Watched' }] as const),
  trial: (): Effect.Effect<readonly StaffCheck[], Refusal> =>
    Effect.succeed([{ _tag: 'Started' }] as const),
}
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
// Submission inputs are pretrial: strip the stored staff checks from every nested Staff value.
export const pretrialInput = (input: unknown): unknown => {
  if (Array.isArray(input)) return input.map(pretrialInput)
  if (input instanceof Map) {
    const next = new Map<unknown, unknown>()
    for (const [key, value] of input) next.set(key, pretrialInput(value))
    return next
  }
  if (!isPlainObject(input)) return input
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (input._tag === 'Staff' && key === 'checks') continue
    next[key] = pretrialInput(value)
  }
  return next
}
export const session = Schema.decodeUnknownSync(LiveSession)({
  _tag: 'Live', key: 'session:' + '1'.repeat(32), staff: staff.key, staffedIn: 1, startedIn: 1, changedIn: 1, address: { _tag: 'Pane', id: '%2' },
})
export const ownerInput = (journal: Journal, input: unknown) =>
  submit(journal, pretrialInput(input)).pipe(
    Effect.provideService(Authority, {
      actor: Effect.succeed({ _tag: 'Human', actor: human } as const),
    }),
    Effect.provideService(StaffProbe, staffProbe),
  )
export const staffInput = (journal: Journal, input: unknown, live = session) =>
  submit(journal, pretrialInput(input)).pipe(
    Effect.provideService(Authority, {
      actor: Effect.succeed({ _tag: 'Staff', session: live } as const),
    }),
    Effect.provideService(StaffProbe, staffProbe),
  )
export const create = (journal: Journal, roles: readonly Of<typeof OpeningRole>[] = [], initialStaff = staff) => ownerInput(journal, { read: 0, line: 'Project', move: 'open', input: { owner, roles: { host, pipeline, work: roles }, staff: openingStaff(initialStaff), subscription } })
export const startFixtureSession = (journal: Journal, state: Projection, live = session) => {
  if (!state) throw new Error('Open the test project first')
  const bound = boundHostSession(state)
  if (bound?.key === live.key) return Effect.map(journal.eventsAfter(ReadPosition.make(0)), (events) => ({
    state, event: events.findLast((event) => event.line === 'Session' &&
      event.key === live.key && event.from === 'Starting' && event.move === 'next')!,
  }))
  return startSession(journal, state, {
    key: live.key, staff: live.staff, address: live.address, staffedIn: staffedIn(state),
  })
}

// Each test gets its own folder with one named project area, exactly as a real folder does.
// The callback receives the work area, so `dirname(area)` is the project folder every test
// already treats as the workspace.
export const withJournal = async <A>(run: (area: string) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'project-journal-'))
  try {
    return await run(join(directory, '.work', 'test'))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
export const open = (area: string, mode: 'Read' | 'Create' = 'Create', directory = pathToFileURL(dirname(dirname(area)))) =>
  openProjectJournal(directory, ProjectName.make(basename(area)), mode)

export const TEST_PROJECT = ProjectName.make('test')

// A page for the project area a test received from `withJournal`.
export const startTestServer = (area: string, vars: Readonly<Record<string, string | undefined>> = {}, port = 0) =>
  startProjectServer(dirname(dirname(area)), ProjectName.make(basename(area)), { TMUX_PANE: '%1', ...vars }, port)

export const startSession = (
  journal: Journal, project: Project, session: {
    readonly key: Of<typeof StaffSessionKey>; readonly staff: Of<typeof StaffKey>
    readonly address: Of<typeof Runner>; readonly staffedIn: Of<typeof EventNumber>
  },
): Effect.Effect<Committed, Refusal> => Effect.gen(function* () {
  const staff = staffByKey(project, session.staff)
  if (!staff) return yield* Effect.fail(refuse('WrongActor', Rationale.make('Staffing does not include that staff.')))
  const address = session.key
  const reserved = yield* reserveSession(journal, project, address, staff, session.staffedIn)
  return yield* acknowledgeSession(journal, reserved.state, address, session.address)
})
