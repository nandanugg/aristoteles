import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { projectBriefCommand } from '../../../adapters/cli/commands/project.ts'
import { taskReviewWaitText } from '../../../adapters/cli/project.ts'
import { projectTaskWords } from '../../../adapters/words/project.ts'
import { Authority } from '../../actions/project.ts'
import { readProjectWithHistory, readOpenProject } from '../../actions/staff-session.ts'
import { sendTask } from '../../actions/task.ts'
import {
  Address, ModelName, SessionCount, Staff, StaffKey, StaffSessionKey, SubagentCount, TaskKey,
  staffedIn, type Of, type Project, type StaffingPlan,
} from '../../schema/project.ts'
import type { Journal } from '../../services/project.ts'
import { startWork } from '../../../src/store/project-activation.probe.ts'
import { acceptStaffing } from '../../../src/store/proposal.probe.ts'
import { create, open, role, session, startSession, subscription, withJournal } from '../../../src/store/project.probe.ts'
import { activateTasks, draftFor } from '../../../src/store/task.probe.ts'

const hostRole = role('host')
const pipelineRole = role('pipeline')
const makerRole = role('maker')

const makeStaff = (
  key: string, name: string, roles: readonly string[], model: string,
  subagentModel: string, subagentRoles: readonly string[],
) => Schema.decodeUnknownSync(Staff)({
  _tag: 'Staff', key, name, roles, model, launch: 'agent',
  subagents: { _tag: 'Present', count: SubagentCount.make(1), model: subagentModel, roles: subagentRoles },
  why: 'Checks one model.', subscription: subscription.key,
})

const planFor = (hostModel: string, reviewerModel: string, workerModel: string, same: boolean): StaffingPlan => {
  const h = same ? 'same-model' : hostModel
  const r = same ? 'same-model' : reviewerModel
  const w = same ? 'same-model' : workerModel
  const limited = { ...subscription, sessions: { _tag: 'Limited' as const, max: SessionCount.make(4) } }
  const members = [
    makeStaff('staff:host', 'Host staff', [hostRole.key], h, h, [hostRole.key]),
    makeStaff('staff:pipeline', 'Pipeline staff', [pipelineRole.key], r, r, [pipelineRole.key]),
    makeStaff('staff:worker', 'Worker staff', [makerRole.key], same ? w : 'worker-session-model', w, [makerRole.key]),
  ] as const
  return {
    staff: new Map(members.map((member) => [member.key, member] as const)),
    subscriptions: new Map([[limited.key, limited]]),
  }
}

const runWithModels = (
  hostModel: string, reviewerModel: string, workerModel: string, same: boolean,
  run: (journal: Journal, project: Project, key: Of<typeof TaskKey>) => Effect.Effect<void, unknown>,
) => withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(path)
  const hostStaff = makeStaff('staff:host', 'Host staff',
    [hostRole.key, pipelineRole.key], same ? 'same-model' : hostModel,
    same ? 'same-model' : hostModel, [hostRole.key, pipelineRole.key])
  const opened = yield* create(journal, [makerRole], hostStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, planFor(hostModel, reviewerModel, workerModel, same))
  const active = yield* activateTasks(journal, staffed)
  const started = yield* startWork(journal, active)
  const project = started.state
  const key = TaskKey.make('task:characteristics')
  const { key: draftKey, ...input } = draftFor(project, key, makerRole, pipelineRole)
  const sent = yield* sendTask(journal, draftKey, project.read, input).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session } as const) }),
  )
  yield* run(journal, sent.state, key)
}))))

test('working child brief carries the exact folders for differing sender and reviewer models', () =>
  runWithModels('host-model', 'reviewer-model', 'worker-model', false, (journal, _project, key) =>
    Effect.gen(function* () {
      const writerKey = StaffSessionKey.make('session:' + '2'.repeat(32))
      const current = yield* readOpenProject(journal)
      const started = yield* startSession(journal, current, {
        key: writerKey, staff: StaffKey.make('staff:worker'),
        address: { _tag: 'Pane', id: Address.Pane.make('%2') }, staffedIn: staffedIn(current),
      })
      const live = started.state.sessions.get(writerKey)
      if (live?._tag !== 'Live') throw new Error('Expected a live worker session')
      const brief = String(yield* projectBriefCommand(journal, key).pipe(
        Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Staff', session: live } as const) }),
      ))
      expect(brief).toContain('Characteristics:')
      expect(brief).toContain('.aristoteles/characteristics/worker-model-to-host-model/')
      expect(brief).toContain('.aristoteles/characteristics/worker-model-to-reviewer-model/')
      expect(brief).not.toContain('worker-model-to-worker-model')
    })))

test('a reviewing child brief carries the sender and worker folders and omits its own model', () =>
  runWithModels('host-model', 'reviewer-model', 'worker-model', false, (journal, project, key) =>
    Effect.gen(function* () {
      const task = project.tasks.get(key)!
      const reviewer = ModelName.make('reviewer-model')
      const brief = String(projectTaskWords(project, task, null, undefined, [], reviewer))
      expect(brief).toContain('Characteristics:')
      expect(brief).toContain('.aristoteles/characteristics/reviewer-model-to-host-model/')
      expect(brief).toContain('.aristoteles/characteristics/reviewer-model-to-worker-model/')
      expect(brief).not.toContain('reviewer-model-to-reviewer-model')
      const { history } = yield* readProjectWithHistory(journal)
      const wait = String(taskReviewWaitText(project, history, [], [task], key, project.read, () => reviewer))
      expect(wait).toContain('Characteristics:')
      expect(wait).toContain('.aristoteles/characteristics/reviewer-model-to-host-model/')
      expect(wait).toContain('.aristoteles/characteristics/reviewer-model-to-worker-model/')
    })))

test('briefs omit Characteristics when every interacting model is the same', () =>
  runWithModels('same-model', 'same-model', 'same-model', true, (_journal, project, key) =>
    Effect.gen(function* () {
      const task = project.tasks.get(key)!
      const brief = String(projectTaskWords(project, task, null, undefined, [], ModelName.make('same-model')))
      expect(brief).not.toContain('Characteristics')
    })))
