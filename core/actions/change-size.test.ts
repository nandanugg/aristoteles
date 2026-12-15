import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from './project.ts'
import { assignProposalReview } from './proposal.ts'
import { readOpenProject } from './staff-session.ts'
import { create, open, role, session, staff, startFixtureSession, withJournal } from '../../src/store/project.probe.ts'
import { activateTasks } from '../../src/store/task.probe.ts'
import { acceptStaffing, cliProposal, direction, evidence, minorRisk } from '../../src/store/proposal.probe.ts'
import type { Journal } from '../services/project.ts'
import {
  Direction, HostWait, Markdown, ProposalKey, ProposalSubject, Rationale, RelayedActKey, RetryLimit, Staff,
  StaffingPlan, Subscription, type Of, type Project, proposalChangeMajor,
} from '../schema/project.ts'

const started = (journal: Journal, value: Direction = direction) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const active = yield* activateTasks(journal, opened.state, value)
  const state = yield* startFixtureSession(journal, active)
  const live = state.state.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Expected the live host session')
  return { state: state.state, live }
})

const planValue = (plan: StaffingPlan) =>
  ({ ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' as const })

const proposalKey = (name: string) => ProposalKey.make('proposal:coverage-' + name)

const openReviewed = (
  journal: Journal, state: Project, live: any, key: Of<typeof ProposalKey>, value: unknown,
) => Effect.gen(function* () {
  const line = { line: 'Proposal' as const, key }
  const drafted = yield* cliProposal(journal, state, { ...line, move: 'open',
    input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value } })
  const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value } })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) throw new Error('Missing proposal ' + key)
  const assigned = yield* assignProposalReview(journal, proposal, live, submitted.state.read)
  return { line, proposal, assigned: assigned.state }
})

const refuseMinor = (
  journal: Journal, assigned: Project, live: any, key: Of<typeof ProposalKey>,
  queuedIn: any, kind: 'Direction' | 'Staffing',
) => Effect.gen(function* () {
  const refused = yield* Effect.result(cliProposal(journal, assigned, {
    line: 'Proposal', key, move: 'review',
    input: { findings: evidence('Holds', kind), risk: minorRisk },
  }, { _tag: 'Review', session: live, line: 'Proposal', key, queuedIn }))
  expect(Result.isFailure(refused)).toBe(true)
  if (Result.isFailure(refused)) {
    expect(refused.failure.code).toBe('InvalidInput')
    expect(String(refused.failure.why)).toContain('Judge this change Major')
  }
  expect(yield* journal.eventsAfter(assigned.read)).toEqual([])
})

const directionBase = Schema.decodeUnknownSync(Direction)({
  ...direction,
  artifacts: [{ name: 'Report', brief: 'The report.', access: 'Write', count: 'One' }],
})

const relation = (name: string, from: string, to: string, kind: 'Delegation' | 'Completion') => ({
  name, from, to, kind,
  summary: { lead: 'Hand work along.', points: ['The relation names what crosses the gap.'] },
  handsOver: 'Hand over the result.', expectsBack: 'Say whether the result holds.',
})

// Each mutation is structurally Major under the R15 table, so a review judging it Minor is
// refused InvalidInput and appends no review event.
const directionMutations: readonly { readonly name: string; readonly change: (base: Direction) => Direction }[] = [
  { name: 'lead-changed', change: (base) => Schema.decodeUnknownSync(Direction)({
    ...base, summary: { lead: 'A different purpose.', points: base.summary.points },
  }) },
  { name: 'stage-removed', change: (base) => Schema.decodeUnknownSync(Direction)({
    ...base, stages: base.stages.slice(0, 1),
    relations: base.relations.filter((item) => item.from === base.stages[0]!.name && item.to === base.stages[0]!.name),
  }) },
  { name: 'stage-added', change: (base) => Schema.decodeUnknownSync(Direction)({
    ...base,
    stages: [...base.stages, { ...base.stages[0]!, name: 'Check', brief: 'Check the result.' }],
  }) },
  { name: 'stage-role-swapped', change: (base) => Schema.decodeUnknownSync(Direction)({
    ...base,
    stages: base.stages.map((stage, index) => ({ ...stage, role: base.stages[index === 0 ? 1 : 0]!.role })),
  }) },
  { name: 'stage-renamed', change: (base) => Schema.decodeUnknownSync(Direction)({
    ...base,
    stages: base.stages.map((stage) => stage.name === 'Review' ? { ...stage, name: 'Check' } : stage),
    relations: base.relations.map((item) => ({
      ...item,
      from: item.from === 'Review' ? 'Check' : item.from,
      to: item.to === 'Review' ? 'Check' : item.to,
    })),
  }) },
  { name: 'relation-removed', change: (base) => Schema.decodeUnknownSync(Direction)({
    ...base, relations: base.relations.slice(1),
  }) },
  { name: 'relation-added', change: (base) => Schema.decodeUnknownSync(Direction)({
    ...base, relations: [...base.relations, relation('Extra handoff', 'Write', 'Review', 'Delegation')],
  }) },
  { name: 'role-removed', change: (base) => Schema.decodeUnknownSync(Direction)({
    ...base, stages: base.stages.map((stage) => stage.name === 'Write' ? { ...stage, role: base.stages[1]!.role } : stage),
  }) },
  { name: 'artifact-removed', change: (base) => Schema.decodeUnknownSync(Direction)({
    ...base, artifacts: [],
  }) },
]

test('R15 table: every structurally Major direction change refuses a Minor judgement and appends nothing', async () => {
  for (const mutation of directionMutations) {
    await withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const begin = yield* started(journal, directionBase)
      const key = proposalKey(mutation.name)
      const value = mutation.change(directionBase)
      const opened = yield* openReviewed(journal, begin.state, begin.live, key, value)
      yield* refuseMinor(journal, opened.assigned, begin.live, key, opened.proposal.changedIn, 'Direction')
      const after = yield* readOpenProject(journal)
      expect(after.proposals.get(key)?.phase._tag).toBe('Reviewing')
      expect(after.read).toBe(opened.assigned.read)
    }))))
  }
}, 30_000)

test('R15 table: a role added to a direction forces Major', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const hostOnly = Schema.decodeUnknownSync(Direction)({
      ...directionBase,
      stages: directionBase.stages.map((stage) => ({ ...stage, role: directionBase.stages[0]!.role })),
    })
    const begin = yield* started(journal, hostOnly)
    const key = proposalKey('role-added')
    const value = Schema.decodeUnknownSync(Direction)({
      ...hostOnly,
      stages: hostOnly.stages.map((stage, index) => index === 1 ? { ...stage, role: directionBase.stages[1]!.role } : stage),
    })
    const opened = yield* openReviewed(journal, begin.state, begin.live, key, value)
    yield* refuseMinor(journal, opened.assigned, begin.live, key, opened.proposal.changedIn, 'Direction')
    expect((yield* readOpenProject(journal)).proposals.get(key)?.phase._tag).toBe('Reviewing')
  })))), 30_000)

const maker = role('maker')
const subscription = Schema.decodeUnknownSync(Subscription)({
  key: 'subscription:local', account: 'test', plan: 'fixed', usageWindow: 300,
  sessions: { _tag: 'Unlimited' }, estimate: { _tag: 'NoEstimate' },
})
const allRoles = [direction.stages[0]!.role, direction.stages[1]!.role, maker.key]
const oneMember = Schema.decodeUnknownSync(Staff)({
  ...staff, roles: allRoles,
  subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [direction.stages[0]!.role, direction.stages[1]!.role] },
})
const otherMember = Schema.decodeUnknownSync(Staff)({
  ...staff, key: 'staff:other', name: 'Other', roles: [maker.key],
  subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [maker.key] },
})
const workerMember = Schema.decodeUnknownSync(Staff)({
  ...staff, roles: [direction.stages[0]!.role, direction.stages[1]!.role],
})
const subscriptions = new Map([[subscription.key, subscription]])
const planOne: StaffingPlan = { staff: new Map([[oneMember.key, oneMember]]), subscriptions }
const planTwo: StaffingPlan = {
  staff: new Map([[workerMember.key, workerMember], [otherMember.key, otherMember]]),
  subscriptions,
}

const staffingProject = (journal: Journal, before: StaffingPlan | undefined) => Effect.gen(function* () {
  const created = yield* create(journal, [maker], oneMember)
  const staffing = before ? yield* acceptStaffing(journal, created.state, before) : created.state
  const active = yield* activateTasks(journal, staffing, direction)
  const state = yield* startFixtureSession(journal, active)
  const live = state.state.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Expected live host')
  return { state: state.state, live }
})

test('R15 table: staff addition and model change force Major', async () => {
  const changed = Schema.decodeUnknownSync(Staff)({ ...oneMember, model: 'another-model' })
  const modelPlan: StaffingPlan = { staff: new Map([[changed.key, changed]]), subscriptions }
  for (const [name, plan] of [['staff-added', planTwo], ['staff-model', modelPlan]] as const) {
    await withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const begin = yield* staffingProject(journal, planOne)
      const key = proposalKey(name)
      const opened = yield* openReviewed(journal, begin.state, begin.live, key, planValue(plan))
      yield* refuseMinor(journal, opened.assigned, begin.live, key, opened.proposal.changedIn, 'Staffing')
      expect((yield* readOpenProject(journal)).proposals.get(key)?.phase._tag).toBe('Reviewing')
    }))))
  }
}, 30_000)

test('R15 table: removing a staff member forces Major', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const begin = yield* staffingProject(journal, planTwo)
    const key = proposalKey('staff-removed')
    const opened = yield* openReviewed(journal, begin.state, begin.live, key, planValue(planOne))
    yield* refuseMinor(journal, opened.assigned, begin.live, key, opened.proposal.changedIn, 'Staffing')
    expect((yield* readOpenProject(journal)).proposals.get(key)?.phase._tag).toBe('Reviewing')
  })))), 30_000)

test('R15 table: a Staffing proposal with no basis compares against empty staffing and forces Major', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const subject = Schema.decodeUnknownSync(ProposalSubject)({
      _tag: 'Onboarding', value: planValue(planOne),
    })
    // A project outside the fold's guidance context has no plan in force to compare against.
    const reason = proposalChangeMajor({ ...opened.state }, new Map(), {
      subject, basis: { _tag: 'None' },
    })
    expect(String(reason)).toContain('A staff member (staff:worker) is added.')
  })))), 30_000)

test('R19: a relayed act applies once; a repeated key is refused Stale and no act stays Asked', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const begin = yield* started(journal)
    const live = begin.live
    const relayInput = (key: string, move: unknown, read: any) => submit(journal, {
      read, line: 'Act', key: RelayedActKey.make(key), move: 'relay',
      input: { words: Markdown.make('The owner said so.'), move },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session: live } as const) }))
    const committed = yield* relayInput('act:once',
      { _tag: 'Settings', retryLimit: RetryLimit.make(2), hostWait: HostWait.make(5), why: Rationale.make('Shorter wait.') },
      begin.state.read)
    expect(committed.state.acts.get(RelayedActKey.make('act:once'))?.phase._tag).toBe('Applied')
    expect([...committed.state.acts.values()].every((act) => act.phase._tag === 'Applied')).toBe(true)
    const before = yield* readOpenProject(journal)
    const repeated = yield* Effect.result(relayInput('act:once',
      { _tag: 'Settings', retryLimit: RetryLimit.make(3), hostWait: HostWait.make(4), why: Rationale.make('Another change.') },
      before.read))
    expect(Result.isFailure(repeated)).toBe(true)
    if (Result.isFailure(repeated)) expect(repeated.failure.code).toBe('Stale')
    expect(yield* journal.eventsAfter(before.read)).toEqual([])
  })))), 30_000)
