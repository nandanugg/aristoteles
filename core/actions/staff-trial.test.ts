import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { projectOnboard } from '../../adapters/cli/commands/project.ts'
import { startWork } from '../../src/store/project-activation.probe.ts'
import { acceptSettings, settingsValue } from '../../src/store/proposal.probe.ts'
import { ownerAuthority, staffAuthorityOf } from '../../src/store/question.probe.ts'
import { initialStaffing, maker, sharedStaffing } from '../../src/store/staff-session.probe.ts'
import { activateTasks, begin, commandOutcomes, promptDirection, reportReview, resultInput, send, taskKey, taskLine } from '../../src/store/task.probe.ts'
import {
  create, host, open, openingStaff, owner, pipeline, pretrialInput, session, staff, staffInput,
  startFixtureSession, subscription, withJournal,
} from '../../src/store/project.probe.ts'
import {
  EventNumber, LaunchText, ModelName, ProposalKey, Rationale, ReadPosition, Staff, StaffCheck, StaffingPlan,
  SubagentCount, Subscription, staffingVersion, refuse, type Of, type Project, type Refusal,
} from '../schema/project.ts'
import type { Journal } from '../services/project.ts'
import { Authority, submit, withStaffProbe, type AuthenticatedActor } from './project.ts'
import { recordStaffCheck, startChild } from './staff-session.ts'

type Check = Of<typeof StaffCheck>

const probeOf = (overrides: {
  readonly opening?: () => Effect.Effect<readonly Check[], Refusal>
  readonly trial?: (member: Omit<Staff, 'checks'>, project: Project) => Effect.Effect<readonly Check[], Refusal>
} = {}) => {
  const trialCalls: { readonly staff: Omit<Staff, 'checks'>; readonly project: Project }[] = []
  let openingCalls = 0
  const probe = {
    opening: (): Effect.Effect<readonly Check[], Refusal> => {
      openingCalls += 1
      return overrides.opening ? overrides.opening()
        : Effect.succeed([{ _tag: 'Started' as const }, { _tag: 'Watched' as const }])
    },
    trial: (member: Omit<Staff, 'checks'>, project: Project): Effect.Effect<readonly Check[], Refusal> => {
      trialCalls.push({ staff: member, project })
      return overrides.trial ? overrides.trial(member, project)
        : Effect.succeed([{ _tag: 'Started' as const }])
    },
  }
  return { probe, trialCalls, openingCalls: () => openingCalls }
}
type Probe = ReturnType<typeof probeOf>['probe']

const submitWith = (journal: Journal, probe: Probe, input: unknown) =>
  submit(journal, input).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(ownerAuthority) }),
    withStaffProbe(probe),
  )

const onboardWith = (
  journal: Journal, probe: Probe, read: Of<typeof ReadPosition>, input: unknown,
  actor: AuthenticatedActor = ownerAuthority,
) => projectOnboard(journal, read, Bun.YAML.stringify(input)).pipe(
  Effect.provideService(Authority, { actor: Effect.succeed(actor) }),
  withStaffProbe(probe),
)

const staffingValue = (plan: StaffingPlan) =>
  pretrialInput({ ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' as const })

const proposeOpen = (key: Of<typeof ProposalKey>, plan: StaffingPlan) => ({
  line: 'Proposal', key, move: 'open',
  input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: staffingValue(plan) },
})
const proposeDraftSubmit = (key: Of<typeof ProposalKey>, plan: StaffingPlan) => ({
  line: 'Proposal', key, move: 'submit',
  input: { value: staffingValue(plan), risk: { _tag: 'None' as const } },
})

test('project opening stores observed host checks and refuses an unobserved host', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const input = {
      read: 0, line: 'Project', move: 'open',
      input: {
        owner, roles: { host, pipeline, work: [] }, staff: openingStaff(staff), subscription,
      },
    }
    const failed = probeOf({ opening: () => Effect.fail(refuse('Unavailable', Rationale.make('No runner.'))) })
    expect(yield* Effect.result(submitWith(journal, failed.probe, input)))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
    expect(yield* journal.eventsAfter(ReadPosition.make(0))).toEqual([])

    const opened = probeOf({ opening: () => Effect.succeed([{ _tag: 'Started' }, { _tag: 'Watched' }] as const) })
    const committed = yield* submitWith(journal, opened.probe, input)
    expect(opened.openingCalls()).toBe(1)
    if (committed.event.line !== 'Project' || committed.event.from !== null || committed.event.move !== 'open')
      throw new Error('Expected the project opening event')
    expect(committed.event.input.staff.checks).toEqual([{ _tag: 'Started' }, { _tag: 'Watched' }])
    expect(committed.state.phase._tag).toBe('Onboarding')
  })))))

test('project opening accepts an observed host with only Started and stores the normalized passed checks', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const input = {
      read: 0, line: 'Project', move: 'open',
      input: {
        owner, roles: { host, pipeline, work: [] }, staff: openingStaff(staff), subscription,
      },
    }
    const partial = probeOf({ opening: () => Effect.succeed([{ _tag: 'Started' }] as const) })
    const committed = yield* submitWith(journal, partial.probe, input)
    expect(partial.openingCalls()).toBe(1)
    if (committed.event.line !== 'Project' || committed.event.from !== null || committed.event.move !== 'open')
      throw new Error('Expected the project opening event')
    expect(committed.event.input.staff.checks).toEqual([{ _tag: 'Started' }])
    expect(committed.state.phase._tag).toBe('Onboarding')
  })))))

test('a stale-read or unauthorized staffing submission does not run the trial', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const base = initialStaffing()
    const hostMember = base.staff.get(staff.key)!
    const newcomer = Schema.decodeUnknownSync(Staff)({
      _tag: 'Staff', key: 'staff:untried', name: 'Untried', roles: [maker.key],
      subagents: { _tag: 'None' }, model: 'untried-model', launch: 'agent --untried', brief: { _tag: 'None' },
      why: 'Must not be tried by a refused submission', subscription: subscription.key,
      checks: [{ _tag: 'Started' }],
    })
    const plan: StaffingPlan = {
      staff: new Map([[staff.key, hostMember], [newcomer.key, newcomer]]),
      subscriptions: base.subscriptions,
    }
    const before = yield* journal.eventsAfter(ReadPosition.make(0))

    const staleKey = ProposalKey.make('proposal:staffing-stale')
    const staleProbe = probeOf({
      trial: () => Effect.fail(refuse('Unavailable', Rationale.make('A stale read must not trial.'))),
    })
    const stale = yield* Effect.result(onboardWith(journal, staleProbe.probe,
      ReadPosition.make(Number(project.read) + 1), proposeOpen(staleKey, plan)))
    expect(stale).toMatchObject({ _tag: 'Failure', failure: { code: 'Stale' } })
    expect(staleProbe.trialCalls).toHaveLength(0)
    expect(yield* journal.eventsAfter(ReadPosition.make(0))).toHaveLength(before.length)

    const wrongKey = ProposalKey.make('proposal:staffing-wrong-actor')
    const wrongProbe = probeOf({
      trial: () => Effect.fail(refuse('Unavailable', Rationale.make('An unauthorized submission must not trial.'))),
    })
    const reviewer: AuthenticatedActor = {
      _tag: 'Review', session, queuedIn: EventNumber.make(1), line: 'Proposal', key: wrongKey,
    }
    const wrong = yield* Effect.result(onboardWith(journal, wrongProbe.probe, project.read,
      proposeOpen(wrongKey, plan), reviewer))
    expect(wrong).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongActor' } })
    expect(wrongProbe.trialCalls).toHaveLength(0)
    expect(yield* journal.eventsAfter(ReadPosition.make(0))).toHaveLength(before.length)
  })))))

test('a staffing draft trials new staff, stores the ordered passed checks and trials again on Drafting submit', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const base = initialStaffing()
    const hostMember = base.staff.get(staff.key)!
    const trialMember = Schema.decodeUnknownSync(Staff)({
      _tag: 'Staff', key: 'staff:trial', name: 'Trial', roles: [maker.key],
      subagents: { _tag: 'None' }, model: 'trial-model', launch: 'agent --trial', brief: { _tag: 'None' },
      why: 'Tries the new staff', subscription: subscription.key, checks: [{ _tag: 'Started' }],
    })
    const plan: StaffingPlan = {
      staff: new Map([[staff.key, hostMember], [trialMember.key, trialMember]]),
      subscriptions: base.subscriptions,
    }
    const key = ProposalKey.make('proposal:staffing-trial')
    const openedProbe = probeOf({
      trial: () => Effect.succeed([{ _tag: 'Watched' }, { _tag: 'Answered' }]),
    })
    const opened = yield* onboardWith(journal, openedProbe.probe, project.read, proposeOpen(key, plan))
    const draft = opened.state.proposals.get(key)
    expect(draft?.phase._tag).toBe('Drafting')
    if (draft?.subject.value._tag !== 'Staffing') throw new Error('Expected a staffing draft')
    expect(draft.subject.value.staff.get(trialMember.key)?.checks)
      .toEqual([{ _tag: 'Answered' }, { _tag: 'Watched' }])
    expect(draft.subject.value.staff.get(staff.key)?.checks).toEqual([{ _tag: 'Started' }, { _tag: 'Watched' }])
    expect(openedProbe.trialCalls).toHaveLength(1)
    const { checks: _memberChecks, ...memberInput } = trialMember
    expect(openedProbe.trialCalls[0]?.staff).toEqual(memberInput)
    expect(openedProbe.trialCalls[0]?.staff).not.toHaveProperty('checks')
    expect(openedProbe.trialCalls[0]?.project).toMatchObject({ read: project.read, phase: project.phase })

    const changedMember = Schema.decodeUnknownSync(Staff)({ ...trialMember, model: 'trial-model-2' })
    const changedPlan: StaffingPlan = {
      staff: new Map([[staff.key, hostMember], [trialMember.key, changedMember]]),
      subscriptions: base.subscriptions,
    }
    const submitProbe = probeOf({
      trial: () => Effect.succeed([{ _tag: 'Stopped' }, { _tag: 'Started' }]),
    })
    const submitted = yield* onboardWith(journal, submitProbe.probe, opened.state.read,
      proposeDraftSubmit(key, changedPlan))
    const waiting = submitted.state.proposals.get(key)
    expect(waiting?.phase._tag).toBe('WaitingForOwner')
    if (waiting?.subject.value._tag !== 'Staffing') throw new Error('Expected a staffing draft')
    expect(waiting.subject.value.staff.get(trialMember.key)?.checks)
      .toEqual([{ _tag: 'Started' }, { _tag: 'Stopped' }])
    expect(submitProbe.trialCalls).toHaveLength(1)
    expect(submitProbe.trialCalls[0]?.staff).toMatchObject({ key: trialMember.key, model: 'trial-model-2' })
    expect(submitProbe.trialCalls[0]?.staff).not.toHaveProperty('checks')
  })))))

test('a staffing trial that passes no check refuses the draft naming every failed check', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const base = initialStaffing()
    const hostMember = base.staff.get(staff.key)!
    const otherMember = [...base.staff.values()].find((member) => member.key !== staff.key)!
    const newcomer = Schema.decodeUnknownSync(Staff)({
      _tag: 'Staff', key: 'staff:none', name: 'None', roles: [maker.key],
      subagents: { _tag: 'None' }, model: 'none-model', launch: 'agent --none', brief: { _tag: 'None' },
      why: 'Tries the new staff', subscription: subscription.key, checks: [{ _tag: 'Started' }],
    })
    const plan: StaffingPlan = {
      staff: new Map([[staff.key, hostMember], [newcomer.key, newcomer]]),
      subscriptions: base.subscriptions,
    }
    const before = yield* journal.eventsAfter(ReadPosition.make(0))
    const empty = probeOf({ trial: () => Effect.succeed([]) })
    const refused = yield* Effect.result(onboardWith(journal, empty.probe, project.read,
      proposeOpen(ProposalKey.make('proposal:staffing-none'), plan)))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    if (refused._tag === 'Failure')
      expect(String(refused.failure.why)).toContain('failed: Started, Answered, Watched, Stopped, Metered')
    expect(empty.trialCalls).toHaveLength(1)
    expect(yield* journal.eventsAfter(ReadPosition.make(0))).toHaveLength(before.length)

    const changedOther = Schema.decodeUnknownSync(Staff)({ ...otherMember, launch: LaunchText.make('agent --changed') })
    const changedPlan: StaffingPlan = {
      staff: new Map([[staff.key, hostMember], [changedOther.key, changedOther]]),
      subscriptions: base.subscriptions,
    }
    const changed = probeOf({ trial: () => Effect.succeed([]) })
    const refusedChanged = yield* Effect.result(onboardWith(journal, changed.probe, project.read,
      proposeOpen(ProposalKey.make('proposal:staffing-changed-none'), changedPlan)))
    expect(refusedChanged).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    if (refusedChanged._tag === 'Failure')
      expect(String(refusedChanged.failure.why)).toContain('failed: Started, Answered, Watched, Stopped, Metered')
    expect(changed.trialCalls).toHaveLength(1)
    expect(yield* journal.eventsAfter(ReadPosition.make(0))).toHaveLength(before.length)
  })))))

test('a staff brief change trials, and a changed Present brief text trials again on draft submit', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const base = initialStaffing()
    const hostMember = base.staff.get(staff.key)!
    const otherMember = [...base.staff.values()].find((member) => member.key !== staff.key)!
    const planOf = (member: Staff): StaffingPlan => ({
      staff: new Map([[staff.key, hostMember], [member.key, member]]),
      subscriptions: base.subscriptions,
    })
    const briefed = Schema.decodeUnknownSync(Staff)({
      ...otherMember, brief: { _tag: 'Present', text: 'Use the house brief.' },
    })
    const key = ProposalKey.make('proposal:staffing-brief')
    const openedProbe = probeOf({ trial: () => Effect.succeed([{ _tag: 'Answered' }]) })
    const opened = yield* onboardWith(journal, openedProbe.probe, project.read, proposeOpen(key, planOf(briefed)))
    expect(openedProbe.trialCalls).toHaveLength(1)
    const changedBrief = Schema.decodeUnknownSync(Staff)({
      ...otherMember, brief: { _tag: 'Present', text: 'Use the changed brief.' },
    })
    const changedProbe = probeOf({ trial: () => Effect.succeed([{ _tag: 'Stopped' }]) })
    const changed = yield* onboardWith(journal, changedProbe.probe, opened.state.read,
      proposeDraftSubmit(key, planOf(changedBrief)))
    expect(changedProbe.trialCalls).toHaveLength(1)
    expect(changedProbe.trialCalls[0]?.staff).toMatchObject({
      key: otherMember.key, brief: { _tag: 'Present', text: 'Use the changed brief.' },
    })
    const value = changed.state.proposals.get(key)?.subject.value
    if (value?._tag !== 'Staffing') throw new Error('Expected a staffing draft')
    expect(value.staff.get(otherMember.key)?.checks).toEqual([{ _tag: 'Stopped' }])
  })))))

test('unchanged accepted staff keep checks without trial; launch, model, brief and subagents changes trial again', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const base = initialStaffing()
    const hostMember = base.staff.get(staff.key)!
    const otherMember = [...base.staff.values()].find((member) => member.key !== staff.key)!
    const planOf = (member: Staff): StaffingPlan => ({
      staff: new Map([[staff.key, hostMember], [member.key, member]]),
      subscriptions: base.subscriptions,
    })
    const unchangedProbe = probeOf()
    const unchanged = yield* onboardWith(journal, unchangedProbe.probe, project.read,
      proposeOpen(ProposalKey.make('proposal:staffing-unchanged'), planOf(otherMember)))
    expect(unchangedProbe.trialCalls).toHaveLength(0)
    const unchangedValue = unchanged.state.proposals.get(ProposalKey.make('proposal:staffing-unchanged'))?.subject.value
    if (unchangedValue?._tag !== 'Staffing') throw new Error('Expected a staffing draft')
    expect(unchangedValue.staff.get(staff.key)?.checks).toEqual([{ _tag: 'Started' }, { _tag: 'Watched' }])
    expect(unchangedValue.staff.get(otherMember.key)?.checks).toEqual([{ _tag: 'Started' }])

    let state = unchanged.state
    const changes: readonly (readonly [string, Staff])[] = [
      ['launch', Schema.decodeUnknownSync(Staff)({ ...otherMember, launch: LaunchText.make('agent --changed') })],
      ['model', Schema.decodeUnknownSync(Staff)({ ...otherMember, model: ModelName.make('changed-model') })],
      ['brief', Schema.decodeUnknownSync(Staff)({ ...otherMember,
        brief: { _tag: 'Present', text: 'Use the changed brief.' } })],
      ['subagents', Schema.decodeUnknownSync(Staff)({ ...otherMember,
        subagents: { _tag: 'Present', count: SubagentCount.make(2), model: otherMember.model, roles: otherMember.roles } })],
    ]
    for (const [field, changed] of changes) {
      const key = ProposalKey.make('proposal:staffing-change-' + field)
      const run = probeOf({ trial: () => Effect.succeed([{ _tag: 'Answered' }]) })
      const committed = yield* onboardWith(journal, run.probe, state.read, proposeOpen(key, planOf(changed)))
      expect(run.trialCalls).toHaveLength(1)
      expect(run.trialCalls[0]?.staff).not.toHaveProperty('checks')
      const value = committed.state.proposals.get(key)?.subject.value
      if (value?._tag !== 'Staffing') throw new Error('Expected a staffing draft')
      expect(value.staff.get(changed.key)?.checks).toEqual([{ _tag: 'Answered' }])
      expect(value.staff.get(staff.key)?.checks).toEqual([{ _tag: 'Started' }, { _tag: 'Watched' }])
      state = committed.state
    }

    const alt = Schema.decodeUnknownSync(Subscription)({ ...subscription, key: 'subscription:alt', account: 'other' })
    const subscriptionPlan: StaffingPlan = {
      staff: new Map([[staff.key, hostMember], [otherMember.key, { ...otherMember, subscription: alt.key }]]),
      subscriptions: new Map([...base.subscriptions, [alt.key, alt]]),
    }
    const subscriptionProbe = probeOf()
    const key = ProposalKey.make('proposal:staffing-subscription')
    const changed = yield* onboardWith(journal, subscriptionProbe.probe, state.read,
      proposeOpen(key, subscriptionPlan))
    expect(subscriptionProbe.trialCalls).toHaveLength(0)
    const value = changed.state.proposals.get(key)?.subject.value
    if (value?._tag !== 'Staffing') throw new Error('Expected a staffing draft')
    expect(value.staff.get(otherMember.key)?.subscription).toBe(alt.key)
    expect(value.staff.get(otherMember.key)?.checks).toEqual([{ _tag: 'Started' }])
    expect(value.staff.get(staff.key)?.checks).toEqual([{ _tag: 'Started' }, { _tag: 'Watched' }])
  })))))

test('host staff use bound-session facts and a host with no bound-session checks is refused', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startFixtureSession(journal, opened.state)
    const answered = yield* recordStaffCheck(journal, live.state, session.key, { _tag: 'Answered' })
    if (!answered) throw new Error('Expected the host Answered check to record')
    const hostState = answered.state
    const plan: StaffingPlan = {
      staff: new Map([[staff.key, staff]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    }
    const key = ProposalKey.make('proposal:host-staffing')
    const hostProbe = probeOf({
      trial: () => Effect.fail(refuse('Unavailable', Rationale.make('The host must not be trialed.'))),
    })
    const committed = yield* onboardWith(journal, hostProbe.probe, hostState.read, proposeOpen(key, plan))
    expect(hostProbe.trialCalls).toHaveLength(0)
    const value = committed.state.proposals.get(key)?.subject.value
    if (value?._tag !== 'Staffing') throw new Error('Expected a staffing draft')
    expect(value.staff.get(staff.key)?.checks)
      .toEqual([{ _tag: 'Started' }, { _tag: 'Answered' }, { _tag: 'Watched' }])

    const unbound = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:unbound', name: 'Unbound' })
    const unboundPlan: StaffingPlan = {
      staff: new Map([[unbound.key, unbound]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    }
    const before = yield* journal.eventsAfter(ReadPosition.make(0))
    const unboundProbe = probeOf()
    const refused = yield* Effect.result(onboardWith(journal, unboundProbe.probe, committed.state.read,
      proposeOpen(ProposalKey.make('proposal:unbound-host'), unboundPlan)))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    if (refused._tag === 'Failure')
      expect(String(refused.failure.why)).toContain('no bound-session staff checks')
    expect(unboundProbe.trialCalls).toHaveLength(0)
    expect(yield* journal.eventsAfter(ReadPosition.make(0))).toHaveLength(before.length)
  })))))

test('a Fix staffing submit trials changed non-host staff and stores the passed checks', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const staffed = yield* sharedStaffing(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, staffed, promptDirection))).state
    const live = yield* startFixtureSession(journal, active)
    const configured = yield* acceptSettings(journal, live.state, settingsValue(0))
    const sent = yield* send(journal, configured.read)
    const working = (yield* begin(journal, sent.state.read)).state
    const raiseAfterReview = (project: Project) => Effect.gen(function* () {
      const task = project.tasks.get(taskKey)
      if (task?.phase._tag !== 'Working') throw new Error('Expected an active attempt')
      const reported = yield* staffInput(journal, resultInput(project.read, 7, task.phase.attempt.number))
      const { state: queued } = yield* commandOutcomes(journal, reported.state.read)
      const { state: assigned } = yield* startChild(journal, queued, taskKey, session, 'Review')
      return (yield* reportReview(journal, assigned, 'Breaks')).state
    })
    const assess = (read: Of<typeof ReadPosition>) => staffInput(journal, {
      ...taskLine, move: 'assess', read, input: { missed: 'Staff', why: Rationale.make('The staff overlooked the rule.') },
    })
    const firstRaised = yield* raiseAfterReview(working)
    const firstAssessed = (yield* assess(firstRaised.read)).state
    const retried = (yield* staffInput(journal, { ...taskLine, move: 'tryAgain', read: firstAssessed.read, input: {} })).state
    const nextWorking = (yield* begin(journal, retried.read)).state
    const raised = yield* raiseAfterReview(nextWorking)
    const assessed = (yield* assess(raised.read)).state
    expect(assessed.tasks.get(taskKey)).toMatchObject({ automaticRetry: { _tag: 'Used' } })

    const version = staffingVersion(assessed)
    if (version?.value._tag !== 'Staffing') throw new Error('Expected accepted staffing')
    const prior = version.value
    const changedPlan: StaffingPlan = {
      staff: new Map([...prior.staff].map(([key, member]) => [
        key,
        key === staff.key
          ? Schema.decodeUnknownSync(Staff)({ ...member, model: ModelName.make('stronger-model') })
          : Schema.decodeUnknownSync(Staff)({ ...member, launch: LaunchText.make('agent --changed') }),
      ])),
      subscriptions: prior.subscriptions,
    }
    const probe = probeOf({ trial: () => Effect.succeed([{ _tag: 'Stopped' }, { _tag: 'Answered' }]) })
    const key = ProposalKey.make('proposal:staffing-fix')
    const committed = yield* onboardWith(journal, probe.probe, assessed.read, {
      line: 'Proposal', key, move: 'submit', input: {
        subject: { _tag: 'Fix', task: taskKey },
        risk: { _tag: 'Risky', why: Rationale.make('The stronger model fixes the staff miss.') },
        value: staffingValue(changedPlan),
      },
    }, staffAuthorityOf(session))
    expect(probe.trialCalls).toHaveLength(1)
    expect(probe.trialCalls[0]?.staff).toMatchObject({ key: 'staff:other', launch: 'agent --changed' })
    expect(probe.trialCalls[0]?.staff).not.toHaveProperty('checks')
    const proposal = committed.state.proposals.get(key)
    if (proposal?.subject.value._tag !== 'Staffing') throw new Error('Expected a staffing fix proposal')
    const otherKey = [...prior.staff.keys()].find((candidate) => candidate !== staff.key)!
    expect(proposal.subject.value.staff.get(otherKey)?.checks).toEqual([{ _tag: 'Answered' }, { _tag: 'Stopped' }])
    expect(proposal.subject.value.staff.get(staff.key)?.checks).toEqual([{ _tag: 'Started' }, { _tag: 'Watched' }])
  })))))

test('the staff check schema names only the five ruled checks', () => {
  for (const tag of ['Started', 'Answered', 'Watched', 'Stopped', 'Metered'])
    expect(Schema.is(StaffCheck)({ _tag: tag })).toBe(true)
  for (const tag of ['Counted', 'Ready', 'Passed'])
    expect(Schema.is(StaffCheck)({ _tag: tag })).toBe(false)
})
