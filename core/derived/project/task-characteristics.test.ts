import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect, Schema } from 'effect'
import { projectBriefCommand } from '../../../adapters/cli/commands/project.ts'
import { runProjectCli, taskReviewWaitText } from '../../../adapters/cli/project.ts'
import { bootstrapSocket } from '../../../adapters/live/bootstrap.ts'
import { projectTaskWords } from '../../../adapters/words/project.ts'
import { Authority, type AuthenticatedActor } from '../../actions/project.ts'
import { readProjectWithHistory, startChild } from '../../actions/staff-session.ts'
import { recordTaskCommands, sendTask } from '../../actions/task.ts'
import {
  Address, ModelName, PartitionDraft, SessionCount, Staff, StaffKey, StaffSessionKey, SubagentCount, TaskKey, staffedIn,
  type Project, type StaffingPlan,
} from '../../schema/project.ts'
import { digest, type Journal } from '../../services/project.ts'
import { startWork } from '../../../src/store/project-activation.probe.ts'
import { acceptStaffing } from '../../../src/store/proposal.probe.ts'
import { create, open, role, session, startSession, staffInput, subscription, withJournal } from '../../../src/store/project.probe.ts'
import { ownerAuthority } from '../../../src/store/question.probe.ts'
import { activateTasks, draftFor } from '../../../src/store/task.probe.ts'

const hostRole = role('host')
const pipelineRole = role('pipeline')
const makerRole = role('maker')
const parentKey = TaskKey.make('task:parent')
const partKey = TaskKey.make('task:part')

type ModelPair = { readonly staff: string; readonly role: string }
type Models = { readonly host: ModelPair; readonly reviewer: ModelPair; readonly worker: ModelPair }

const differingModels: Models = {
  host: { staff: 'host-staff-model', role: 'host-role-model' },
  reviewer: { staff: 'reviewer-staff-model', role: 'reviewer-role-model' },
  worker: { staff: 'worker-staff-model', role: 'worker-role-model' },
}

const makeStaff = (
  key: string, name: string, roles: readonly string[], model: string,
  subagentModel: string, subagentRoles: readonly string[],
) => Schema.decodeUnknownSync(Staff)({
  _tag: 'Staff', key, name, roles, model, launch: 'agent', brief: { _tag: 'None' },
  subagents: { _tag: 'Present', count: SubagentCount.make(1), model: subagentModel, roles: subagentRoles },
  why: 'Checks one model.', subscription: subscription.key,
  checks: [{ _tag: 'Started' }],
})

const planFor = (models: Models): StaffingPlan => {
  const limited = { ...subscription, sessions: { _tag: 'Limited' as const, max: SessionCount.make(4) } }
  const members = [
    makeStaff('staff:host', 'Host staff', [hostRole.key], models.host.staff, models.host.role, [hostRole.key]),
    makeStaff('staff:pipeline', 'Pipeline staff', [pipelineRole.key], models.reviewer.staff, models.reviewer.role, [pipelineRole.key]),
    makeStaff('staff:worker', 'Worker staff', [makerRole.key], models.worker.staff, models.worker.role, [makerRole.key]),
  ] as const
  return {
    staff: new Map(members.map((member) => [member.key, member] as const)),
    subscriptions: new Map([[limited.key, limited]]),
  }
}

const withModels = (
  models: Models,
  run: (journal: Journal, project: Project) => Effect.Effect<void, unknown>,
) => withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(path)
  const hostStaff = makeStaff('staff:host', 'Host staff',
    [hostRole.key, pipelineRole.key], models.host.staff, models.host.role, [hostRole.key, pipelineRole.key])
  const opened = yield* create(journal, [makerRole], hostStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, planFor(models))
  const active = yield* activateTasks(journal, staffed)
  yield* startWork(journal, active)
  const project = yield* Effect.flatMap(readProjectWithHistory(journal), ({ project }) => Effect.succeed(project))
  yield* run(journal, project)
}))))

const auth = (actor: AuthenticatedActor) => Effect.provideService(Authority, { actor: Effect.succeed(actor) })
const folder = (own: string, other: string) => `.aristoteles/characteristics/${own}-to-${other}/`

const sendRoot = (
  journal: Journal, project: Project, key: typeof parentKey, worker: Pick<typeof hostRole, 'key'> = makerRole,
  reviewer: Pick<typeof pipelineRole, 'key'> = pipelineRole,
) => Effect.gen(function* () {
  const { key: draftKey, ...input } = draftFor(project, key, worker, reviewer)
  return yield* sendTask(journal, draftKey, project.read, input).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session } as const) }),
  )
})

test('working child brief uses the subagent model that works each role for sender and reviewer folders', () =>
  withModels(differingModels, (journal, project) => Effect.gen(function* () {
    const key = TaskKey.make('task:characteristics')
    const sent = yield* sendRoot(journal, project, key)
    const workerKey = StaffSessionKey.make('session:' + '2'.repeat(32))
    const started = yield* startSession(journal, sent.state, {
      key: workerKey, staff: StaffKey.make('staff:worker'),
      address: { _tag: 'Pane', id: Address.Pane.make('%3') }, staffedIn: staffedIn(sent.state),
    })
    const live = started.state.sessions.get(workerKey)
    if (live?._tag !== 'Live') throw new Error('Expected a live worker session')
    const brief = String(yield* projectBriefCommand(journal, key).pipe(auth({ _tag: 'Staff', session: live })))
    expect(brief).toContain('Characteristics:')
    expect(brief).toContain(folder('worker-role-model', 'host-role-model'))
    expect(brief).toContain(folder('worker-role-model', 'reviewer-role-model'))
    expect(brief).not.toContain('worker-role-model-to-worker-role-model')
    expect(brief).not.toContain('worker-staff-model-to-')
  })))

test('a part child names its parent role model as sender for working and reviewing briefs', () =>
  withModels(differingModels, (journal, project) => Effect.gen(function* () {
    const { key: draftKey, ...draft } = draftFor(project, parentKey, makerRole, pipelineRole)
    const partition = Schema.decodeUnknownSync(PartitionDraft)({
      why: 'Split the work into its part.', reviewFit: 'One review reads the part.',
      parts: [{
        task: partKey, name: 'The part',
        summary: { lead: 'Write the part.', points: ['It can be reviewed alone.'] },
        brief: 'Write the part.', stage: draftFor(project, partKey, hostRole, pipelineRole).stage,
        reviewer: pipelineRole.key, order: { _tag: 'Parallel' }, why: 'It can run alone.',
        labels: [], artifact: { _tag: 'None' },
      }],
    })
    const sent = yield* sendTask(journal, draftKey, project.read, { ...draft, partition }).pipe(auth(ownerAuthority))
    const part = sent.state.tasks.get(partKey)
    const liveHost = sent.state.sessions.get(session.key)
    if (!part || liveHost?._tag !== 'Live') throw new Error('Expected the part and the live host session')
    const working = String(yield* projectBriefCommand(journal, partKey).pipe(auth({ _tag: 'Staff', session: liveHost })))
    expect(working).toContain('Characteristics:')
    expect(working).toContain(folder('host-role-model', 'worker-role-model'))
    expect(working).toContain(folder('host-role-model', 'reviewer-role-model'))
    expect(working).not.toContain('host-role-model-to-host-role-model')
    const reviewing = String(projectTaskWords(
      sent.state, part, null, undefined, [], ModelName.make(differingModels.reviewer.role),
    ))
    expect(reviewing).toContain(folder('reviewer-role-model', 'worker-role-model'))
    expect(reviewing).toContain(folder('reviewer-role-model', 'host-role-model'))
    expect(reviewing).not.toContain('reviewer-role-model-to-reviewer-role-model')
  })))

test('owner and host sender briefs have no Characteristics section', () =>
  withModels(differingModels, (journal, project) => Effect.gen(function* () {
    const key = TaskKey.make('task:characteristics')
    const sent = yield* sendRoot(journal, project, key, hostRole, pipelineRole)
    const ownerWords = String(yield* projectBriefCommand(journal, key).pipe(auth(ownerAuthority)))
    expect(ownerWords).not.toContain('Characteristics')
    const hostWords = String(yield* projectBriefCommand(journal, key).pipe(auth({ _tag: 'Host', session })))
    expect(hostWords).not.toContain('Characteristics')
    const liveHost = sent.state.sessions.get(session.key)
    if (liveHost?._tag !== 'Live') throw new Error('Expected a live host session')
    const childWords = String(yield* projectBriefCommand(journal, key).pipe(auth({ _tag: 'Staff', session: liveHost })))
    expect(childWords).toContain(folder('host-role-model', 'reviewer-role-model'))
  })))

test('briefs omit Characteristics when every interacting role model is the same even across staff', () =>
  withModels({
    host: { staff: 'host-staff-model', role: 'same-model' },
    reviewer: { staff: 'reviewer-staff-model', role: 'same-model' },
    worker: { staff: 'worker-staff-model', role: 'same-model' },
  }, (journal, project) => Effect.gen(function* () {
    const key = TaskKey.make('task:characteristics')
    const sent = yield* sendRoot(journal, project, key)
    const workerKey = StaffSessionKey.make('session:' + '2'.repeat(32))
    const started = yield* startSession(journal, sent.state, {
      key: workerKey, staff: StaffKey.make('staff:worker'),
      address: { _tag: 'Pane', id: Address.Pane.make('%3') }, staffedIn: staffedIn(sent.state),
    })
    const live = started.state.sessions.get(workerKey)
    if (live?._tag !== 'Live') throw new Error('Expected a live worker session')
    const brief = String(yield* projectBriefCommand(journal, key).pipe(auth({ _tag: 'Staff', session: live })))
    expect(brief).not.toContain('Characteristics')
    const { history } = yield* readProjectWithHistory(journal)
    const task = started.state.tasks.get(key)
    if (!task) throw new Error('Expected the sent task')
    const wait = String(taskReviewWaitText(started.state, history, [], [task], key, started.state.read,
      () => ModelName.make('same-model')))
    expect(wait).not.toContain('Characteristics')
  })))

test('the CLI review wait prints the exact folders for the reviewing child', () =>
  withModels(differingModels, (journal, project) => Effect.gen(function* () {
    const key = TaskKey.make('task:characteristics')
    const sent = yield* sendRoot(journal, project, key)
    const workerKey = StaffSessionKey.make('session:' + '2'.repeat(32))
    const reviewerKey = StaffSessionKey.make('session:' + '3'.repeat(32))
    const workerStarted = yield* startSession(journal, sent.state, {
      key: workerKey, staff: StaffKey.make('staff:worker'),
      address: { _tag: 'Pane', id: Address.Pane.make('%3') }, staffedIn: staffedIn(sent.state),
    })
    const reviewerStarted = yield* startSession(journal, workerStarted.state, {
      key: reviewerKey, staff: StaffKey.make('staff:pipeline'),
      address: { _tag: 'Pane', id: Address.Pane.make('%4') }, staffedIn: staffedIn(workerStarted.state),
    })
    const liveWorker = reviewerStarted.state.sessions.get(workerKey)
    const liveReviewer = reviewerStarted.state.sessions.get(reviewerKey)
    if (liveWorker?._tag !== 'Live' || liveReviewer?._tag !== 'Live')
      throw new Error('Expected live worker and reviewer sessions')
    const working = yield* staffInput(journal, {
      read: reviewerStarted.state.read, line: 'Task', key, move: 'next', input: {},
    }, liveWorker)
    const reported = yield* staffInput(journal, {
      read: working.state.read, line: 'Task', key, move: 'next', input: {
        attempt: 1, answer: 'Result',
        files: [{ path: 'output', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
      },
    }, liveWorker)
    const entered = yield* recordTaskCommands(journal, key, reported.state.read, [])
    const child = yield* startChild(journal, entered.state, key, liveReviewer, 'Review')
    const phase = child.state.tasks.get(key)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned review')
    const runKey = reviewerKey.slice('session:'.length)
    const token = 'run.' + runKey + '.' + '5'.repeat(64)
    const dir = fileURLToPath(journal.directory)
    const area = join(dir, '.work', 'test', 'project-runs')
    mkdirSync(area, { recursive: true })
    writeFileSync(join(area, runKey + '.json'), JSON.stringify({
      _tag: 'Review', session: { _tag: 'Session', key: reviewerKey },
      verifier: digest(token), queuedIn: phase.assignment.queuedIn,
      line: { _tag: 'Task', key },
    }))
    const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
    expect(mux('new-session', '-d', '-s', 'boot-' + runKey, 'sleep 60').exitCode).toBe(0)
    try {
      const printed: string[] = []
      const status = yield* Effect.promise(() => runProjectCli(['wait', '--noguide'], {
        cwd: dir, isTTY: true,
        env: { ...process.env, ARISTOTELES_TOKEN: token },
        out: (text) => printed.push(text), err: (text) => printed.push(text),
      }))
      expect(status).toBe(0)
      const wait = printed.join('\n')
      expect(wait).toContain('Characteristics:')
      expect(wait).toContain(folder('reviewer-role-model', 'host-role-model'))
      expect(wait).toContain(folder('reviewer-role-model', 'worker-role-model'))
      expect(wait).not.toContain('reviewer-role-model-to-reviewer-role-model')
    } finally { mux('kill-server') }
  })))
