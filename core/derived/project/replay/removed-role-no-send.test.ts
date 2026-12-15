// The removedRoleNoSend witnesses, replayed against the real journal engine.
// The model's existing work at a new role is finished or moved through review after the
// role is removed, and a new send to the removed role is refused. The mutant removes the
// send guard; the engine still refuses the send, which is the drift this bridge catches.
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { Authority } from '../../../actions/project.ts'
import { observeSession, readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { sendTask } from '../../../actions/task.ts'
import {
  acceptStaffing, cliProposal, direction, evidence, majorRisk, proposeStaffing, stagesAndRelations,
} from '../../../../src/store/proposal.probe.ts'
import {
  create, host, open, pipeline, session, staff, staffInput, startFixtureSession, subscription, withJournal,
} from '../../../../src/store/project.probe.ts'
import {
  acceptDirection, activateTasks, commandOutcomes, draftFor, reportReview, resultInput, send, taskKey, taskLine,
} from '../../../../src/store/task.probe.ts'
import type { Journal } from '../../../services/project.ts'
import {
  Direction, finishingTasks, projectStaff, ProposalKey, ProposalValue, Rationale, RoleKey, roleOf, rolesOf,
  Staff, StaffingPlan, TaskKey, taskReviewer, taskRole, type Of, type Project, type Refusal,
} from '../../../schema/project.ts'
import { readTrace } from './driver.ts'
import { picked, type Plain } from './itf.probe.ts'

const check = 'removedRoleNoSend'
const kinds = ['success', 'fault', 'mutant'] as const
type Kind = (typeof kinds)[number]
type ModelRole = 'Host' | 'Pipeline' | 'NewRole'
const modelRoles = ['Host', 'Pipeline', 'NewRole'] as const
const makerKey = RoleKey.make('role:maker')
const newRole = Schema.decodeUnknownSync(ProposalValue)({
  _tag: 'Role', change: {
    _tag: 'Added', name: 'Maker', icon: 'https://example.test/roles/maker.svg',
    summary: { lead: 'Make the result.', points: ['Makes the assigned result.'] },
    introduction: 'Read the brief and the direction.', duties: ['Make the assigned result.'],
  },
})
const removalValue = Schema.decodeUnknownSync(ProposalValue)({
  _tag: 'Role', change: { _tag: 'Removed', role: makerKey, why: 'The work no longer needs this role.' },
})
const workDirection = Schema.decodeUnknownSync(Direction)({ ...direction, standards: [] })
const traceOf = (kind: Kind) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

type ModelState = Readonly<{
  readonly roles: readonly ModelRole[]
  readonly removed: readonly ModelRole[]
  readonly covered: readonly ModelRole[]
  readonly work: boolean
  readonly finished: boolean
  readonly moved: boolean
  readonly refusedSend: boolean
  readonly sentRemoved: boolean
  readonly lastRole: ModelRole
}>

const parseRole = (value: unknown): ModelRole => {
  if (typeof value === 'string' && (modelRoles as readonly string[]).includes(value)) return value as ModelRole
  throw new Error('Unexpected modeled role: ' + JSON.stringify(value))
}
const parseRoles = (value: unknown): readonly ModelRole[] => {
  if (!Array.isArray(value)) throw new Error('Expected a modeled role set')
  return value.map(parseRole).sort()
}
const parseFlag = (value: unknown, field: string): boolean => {
  if (typeof value !== 'boolean') throw new Error('Expected boolean ' + field)
  return value
}
const modelState = (state: Readonly<Record<string, Plain>>): ModelState => ({
  roles: parseRoles(state.roles),
  removed: parseRoles(state.removed),
  covered: parseRoles(state.covered),
  work: parseFlag(state.work, 'work'),
  finished: parseFlag(state.finished, 'finished'),
  moved: parseFlag(state.moved, 'moved'),
  refusedSend: parseFlag(state.refusedSend, 'refusedSend'),
  sentRemoved: parseFlag(state.sentRemoved, 'sentRemoved'),
  lastRole: parseRole(state.lastRole),
})
const sameState = (left: ModelState, right: ModelState) => JSON.stringify(left) === JSON.stringify(right)

const roleKeyOf = (role: ModelRole): Of<typeof RoleKey> =>
  role === 'Host' ? host.key : role === 'Pipeline' ? pipeline.key : makerKey
const roleNameOf = (key: Of<typeof RoleKey>): ModelRole => {
  if (key === host.key) return 'Host'
  if (key === pipeline.key) return 'Pipeline'
  if (key === makerKey) return 'NewRole'
  throw new Error('Unexpected role key: ' + String(key))
}
const sendRoleOf = (picks: Readonly<Record<string, Plain>>): ModelRole => {
  const role = picked(picks.role)
  if (role === null) throw new Error('The send witness is missing its role pick')
  return parseRole(role)
}

const started = (journal: Journal) => Effect.gen(function* () {
  const created = yield* create(journal)
  const active = yield* activateTasks(journal, created.state)
  const live = yield* startFixtureSession(journal, active)
  return live.state
})

const addRole = (journal: Journal, project: Project) => Effect.gen(function* () {
  const key = ProposalKey.make('proposal:maker')
  const line = { line: 'Proposal', key } as const
  const opened = yield* cliProposal(journal, project, { ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: newRole,
  } })
  const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value: newRole } })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) throw new Error('Missing role proposal')
  const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
  const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
    input: { findings: evidence('Holds', 'Added'), risk: majorRisk('A role is added.') } },
  { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })
  const accepted = yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })
  expect(roleOf(accepted.state.roles, makerKey)).toMatchObject({ name: 'Maker' })
  const prior = [...accepted.state.proposals.values()].findLast(({ phase, subject }) =>
    phase._tag === 'Accepted' && subject.value._tag === 'Direction')
  const current = prior?.phase._tag === 'Accepted' && prior.subject.value._tag === 'Direction'
    ? { kind: 'Direction' as const, name: prior.subject.value.name, number: prior.phase.number }
    : undefined
  const selected = Schema.decodeUnknownSync(Direction)({
    ...workDirection,
    ...stagesAndRelations(workDirection, [
      { name: 'host', role: host.key },
      { name: 'pipeline', role: pipeline.key },
      { name: 'maker', role: makerKey },
    ]),
  })
  return yield* acceptDirection(journal, accepted.state, selected, current)
})

const removeRole = (journal: Journal, project: Project) => Effect.gen(function* () {
  const key = ProposalKey.make('proposal:remove-maker')
  const line = { line: 'Proposal', key } as const
  const opened = yield* cliProposal(journal, project, { ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: removalValue,
  } })
  const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value: removalValue } })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) throw new Error('Missing removal proposal')
  const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
  const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
    input: { findings: evidence('Holds', 'Removed'), risk: majorRisk('A role is removed.') } },
  { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })
  return yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })
})

const planWithRoles = (roles: readonly Of<typeof RoleKey>[], why = staff.why): Of<typeof StaffingPlan> => {
  const assigned = Schema.decodeUnknownSync(Staff)({
    ...staff, roles, why,
    subagents: { _tag: 'Present', count: 2, model: staff.model,
      roles: roles.filter((key) => key === host.key || key === pipeline.key) },
  })
  return { staff: new Map([[staff.key, assigned]]), subscriptions: new Map([[subscription.key, subscription]]) }
}
const coverAll = (project: Project) => planWithRoles(rolesOf(project).map(({ key }) => key))

type WitnessHooks = Readonly<{
  readonly onRemoved?: (journal: Journal, project: Project) => Effect.Effect<Project, Refusal>
  readonly onFinished?: (journal: Journal, project: Project) => Effect.Effect<void, Refusal>
}>

const replayWitness = (kind: Kind, hooks: WitnessHooks = {}) => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let state = yield* started(journal)
    const trace = traceOf(kind)
    const final = modelState(trace.states.at(-1)!.state)
    const branch = final.finished ? 'finish' : final.moved ? 'move'
      : (() => { throw new Error('The witness finishes or moves no existing work') })()
    let lastRole: ModelRole = 'Host'
    let refusedSend = false
    let sentRemoved = false
    let sentCount = 0
    let guardedFault = false

    const observe = (): ModelState => {
      const existing = state.tasks.get(taskKey)
      const done = existing?.phase._tag === 'Done'
      const finished = done && taskRole(existing) === makerKey
      const moved = done && taskReviewer(existing) === makerKey
      const work = existing !== undefined && existing.phase._tag !== 'Done' &&
        existing.phase._tag !== 'Dropped' && !finished && !moved
      const covered = [...new Set(projectStaff(state).flatMap((member) => member.roles.map(roleNameOf)))].sort()
      return {
        roles: rolesOf(state).map(({ key }) => roleNameOf(key)).sort(),
        removed: [...state.roles.removed.keys()].map(roleNameOf).sort(),
        covered,
        work, finished, moved, refusedSend, sentRemoved, lastRole,
      }
    }

    const sendTo = (role: ModelRole) => Effect.gen(function* () {
      const key = roleKeyOf(role)
      const resolved = roleOf(state.roles, key)
      if (!resolved) throw new Error('The witness sends to a missing role: ' + role)
      const task = TaskKey.make('task:witness-' + ++sentCount)
      const wasRemoved = state.roles.removed.has(key)
      const outcome = yield* Effect.result(send(journal, state.read, task, resolved))
      lastRole = role
      if (Result.isSuccess(outcome)) {
        state = outcome.success.state
        if (wasRemoved) sentRemoved = true
        return
      }
      if (!wasRemoved) throw new Error('An active staffed role refused a witness send: ' + outcome.failure.why)
      expect(outcome.failure.code).toBe('InvalidInput')
      expect(String(outcome.failure.why)).toContain('removed role')
      refusedSend = true
    })

    const sendExisting = () => Effect.gen(function* () {
      // Success finishes the work whose worker role is the removed role. Fault moves the work
      // whose reviewer role is the removed role through its review to Done.
      if (branch === 'finish') {
        const sent = yield* send(journal, state.read, taskKey,
          roleOf(state.roles, makerKey)!, roleOf(state.roles, pipeline.key)!)
        const working = yield* staffInput(journal, { read: sent.state.read, ...taskLine, move: 'next', input: {} })
        expect(working.state.tasks.get(taskKey)?.phase._tag).toBe('Working')
        state = working.state
      } else {
        const { key: _key, ...rest } = draftFor(state, taskKey, host, pipeline)
        const draft = { ...rest, reviewer: makerKey }
        const sent = yield* sendTask(journal, taskKey, state.read, draft).pipe(
          Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session } as const) }))
        const working = yield* staffInput(journal, { read: sent.state.read, ...taskLine, move: 'next', input: {} })
        expect(working.state.tasks.get(taskKey)?.phase._tag).toBe('Working')
        state = working.state
      }
      lastRole = 'NewRole'
    })

    const finishOrMove = (expected: ModelState) => Effect.gen(function* () {
      const existing = state.tasks.get(taskKey)
      if (!existing || existing.phase._tag !== 'Working')
        throw new Error('The witness finishes or moves work that is not Working')
      expect(state.roles.removed.has(makerKey)).toBe(true)
      expect(finishingTasks(state, makerKey).map(({ key }) => key)).toEqual([taskKey])
      if (expected.finished) {
        expect(taskRole(existing)).toBe(makerKey)
        expect(taskReviewer(existing)).toBe(pipeline.key)
      } else if (expected.moved) {
        expect(taskRole(existing)).toBe(host.key)
        expect(taskReviewer(existing)).toBe(makerKey)
      } else {
        throw new Error('The witness finishes or moves without a branch')
      }
      const reported = yield* staffInput(journal, resultInput(state.read))
      const observed = yield* commandOutcomes(journal, reported.state.read)
      const assigned = yield* startChild(journal, observed.state, taskKey, session, 'Review')
      if (expected.moved) {
        const reviewing = assigned.state.tasks.get(taskKey)
        if (reviewing?.phase._tag !== 'Reviewing' || reviewing.phase.assignment._tag !== 'Assigned')
          throw new Error('The moved work did not enter its assigned review')
        expect(reviewing.reviewer).toBe(makerKey)
      }
      const finished = yield* reportReview(journal, assigned.state, 'Holds')
      expect(finished.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
      state = finished.state
    })

    let previous = modelState(trace.states[0]!.state)
    if (!sameState(observe(), previous))
      throw new Error('The initial removed-role state differs: ' + JSON.stringify({ expected: previous, actual: observe() }))

    for (const [offset, step] of trace.states.slice(1).entries()) {
      const index = offset + 1
      const expected = modelState(step.state)
      const changed = !sameState(previous, expected)
      switch (step.action) {
        case '': break
        case 'finishOrMove': yield* finishOrMove(expected); break
        case 'acceptRole': state = yield* addRole(journal, state); break
        case 'staff':
          expect(rolesOf(state).map(({ key }) => key)).toEqual(expect.arrayContaining([makerKey]))
          state = yield* acceptStaffing(journal, state, coverAll(state))
          break
        case 'sendExisting': yield* sendExisting(); break
        case 'removeRole': {
          state = (yield* removeRole(journal, state)).state
          expect(state.roles.removed.has(makerKey)).toBe(true)
          expect(rolesOf(state).map(({ key }) => key)).not.toContain(makerKey)
          expect(roleOf(state.roles, makerKey)).toMatchObject({ name: 'Maker' })
          expect(state.tasks.get(taskKey)?.phase._tag).toBe('Working')
          break
        }
        case 'send': yield* sendTo(sendRoleOf(step.picks)); break
        default: throw new Error('Unexpected removedRoleNoSend witness action: ' + step.action)
      }
      if (step.action === '') {
        if (!changed) continue
        const branchState = expected.finished || expected.moved
          ? expected
          : (() => { throw new Error('An unlabeled witness transition changed state without finishing or moving') })()
        if (!previous.work || branchState.work)
          throw new Error('An unlabeled witness transition must finish or move the existing work')
        yield* finishOrMove(branchState)
      }
      const actual = observe()
      if (kind === 'mutant' && expected.sentRemoved && !expected.refusedSend) {
        const guarded = { ...expected, sentRemoved: false, refusedSend: true }
        if (!sameState(actual, guarded))
          throw new Error('The mutant send guard was not refused as expected at state ' + index +
            ': ' + JSON.stringify({ expected, actual, guarded }))
        guardedFault = true
      } else if (!sameState(actual, expected)) {
        throw new Error('Removed role witness differs at ' + check + '/' + kind + ' state ' + index +
          ' (' + JSON.stringify(step.action) + '): ' + JSON.stringify({ expected, actual }))
      }
      if (step.action === 'removeRole' && hooks.onRemoved) state = yield* hooks.onRemoved(journal, state)
      previous = expected
    }

    if (kind === 'mutant') expect(guardedFault).toBe(true)
    else expect(guardedFault).toBe(false)
    const project = yield* readOpenProject(journal)
    if (hooks.onFinished) yield* hooks.onFinished(journal, project)
    return { state: project, branch, guardedFault, refusedSend, sentRemoved }
  }))))

for (const kind of kinds) test('removed role no send witness — ' + kind, async () => {
  const result = await replayWitness(kind)
  const project = result.state
  expect(project.roles.removed.has(makerKey)).toBe(true)
  expect(rolesOf(project).map(({ key }) => key)).toEqual([host.key, pipeline.key])
  expect(result.refusedSend).toBe(true)
  expect(result.sentRemoved).toBe(false)
  const existing = project.tasks.get(taskKey)
  expect(existing?.phase._tag).toBe('Done')
  if (kind === 'success') {
    expect(result.branch).toBe('finish')
    expect(taskRole(existing!)).toBe(makerKey)
    expect(taskReviewer(existing!)).toBe(pipeline.key)
    expect(finishingTasks(project, makerKey)).toEqual([])
    // The removed worker's existing work is the only task that ever named the removed role.
    expect([...project.tasks.values()].filter((task) =>
      taskRole(task) === makerKey || taskReviewer(task) === makerKey).map(({ key }) => key)).toEqual([taskKey])
  }
  if (kind === 'fault') {
    expect(result.branch).toBe('move')
    expect(taskRole(existing!)).toBe(host.key)
    expect(taskReviewer(existing!)).toBe(makerKey)
    expect(finishingTasks(project, makerKey)).toEqual([])
    expect([...project.tasks.values()].filter((task) =>
      taskRole(task) === makerKey || taskReviewer(task) === makerKey).map(({ key }) => key)).toEqual([taskKey])
  }
  if (kind === 'mutant') {
    expect(result.guardedFault).toBe(true)
    expect([...project.tasks.values()].filter((task) =>
      taskRole(task) === makerKey || taskReviewer(task) === makerKey).map(({ key }) => key)).toEqual([taskKey])
  }
}, 30_000)

test('removed role no send success witness — staff serves the removed role until its work ends, then a staffing plan drops it', async () => {
  let droppedRole: Of<typeof RoleKey> | undefined
  const result = await replayWitness('success', {
    onRemoved: (journal, removed) => Effect.gen(function* () {
      expect(finishingTasks(removed, makerKey).map(({ key }) => key)).toEqual([taskKey])
      const serving = projectStaff(removed).find(({ key }) => key === staff.key)
      if (!serving) throw new Error('The removed role has no serving staff')
      expect(serving.roles).toContain(makerKey)
      const kept = yield* acceptStaffing(journal, removed,
        planWithRoles(serving.roles, Rationale.make('Keeps finishing the removed role.')))
      expect(projectStaff(kept).find(({ key }) => key === staff.key)?.roles).toContain(makerKey)
      const activeRoles = rolesOf(kept).map(({ key }) => key)
      const refused = yield* Effect.result(proposeStaffing(journal, kept,
        planWithRoles(activeRoles), ProposalKey.make('proposal:drop-while-finishing')))
      expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
      return kept
    }),
    onFinished: (journal, finished) => Effect.gen(function* () {
      expect(finishingTasks(finished, makerKey)).toEqual([])
      const serving = projectStaff(finished).find(({ key }) => key === staff.key)
      if (!serving) throw new Error('The removed role lost its serving staff before the plan dropped it')
      expect(serving.roles).toContain(makerKey)
      const activeRoles = rolesOf(finished).map(({ key }) => key)
      const dropPlan = planWithRoles(activeRoles, Rationale.make('The removed role has no remaining work.'))
      const dropKey = ProposalKey.make('proposal:drop-after-finishing')
      const dropLine = { line: 'Proposal', key: dropKey } as const
      const dropValue = { _tag: 'Staffing' as const, ...Schema.encodeSync(StaffingPlan)(dropPlan) }
      const dropOpened = yield* cliProposal(journal, finished, { ...dropLine, move: 'open', input: {
        subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: dropValue,
      } })
      const dropSubmitted = yield* cliProposal(journal, dropOpened.state, { ...dropLine, move: 'submit', input: { value: dropValue } })
      const dropProposal = dropSubmitted.state.proposals.get(dropKey)
      if (!dropProposal) throw new Error('Missing staffing drop proposal')
      const dropAssigned = yield* assignProposalReview(journal, dropProposal, session, dropSubmitted.state.read)
      const dropReviewed = yield* cliProposal(journal, dropAssigned.state, { ...dropLine, move: 'review',
        input: { findings: evidence('Holds', 'Staffing'), risk: majorRisk('The staffing plan changes.') } },
      { _tag: 'Review', session, ...dropLine, queuedIn: dropProposal.changedIn })
      const dropEnded = yield* observeSession(journal, dropReviewed.state, session.key, 'Ended')
      const dropped = yield* cliProposal(journal, dropEnded.state, { ...dropLine, move: 'accept', input: {} })
      expect(projectStaff(dropped.state).some((member) => member.roles.includes(makerKey))).toBe(false)
      expect(dropped.state.roles.removed.has(makerKey)).toBe(true)
      droppedRole = makerKey
    }),
  })
  expect(result.branch).toBe('finish')
  expect(droppedRole).toBe(makerKey)
  expect(result.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
}, 30_000)
