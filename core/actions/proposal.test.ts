import { expect, test } from 'bun:test'
import { chromium } from 'playwright'
import { dirname, join, resolve } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { projectActivationOperations } from '../../adapters/live/activation.ts'
import { approvedText, fakeBootstrap, hostKey } from '../../src/store/project-activation.probe.ts'
import { Deferred, Effect, Result, Schedule, Schema } from 'effect'
import { launchNextReview, type Reviews } from '../../adapters/live/proposal.ts'
import { projectActivationApproval, projectEvents, projectSnapshot, projectSubmission } from '../../adapters/web/project.ts'
import { openPageProject, receiveProjectPayload } from '../../adapters/web/app/project-state.ts'
import { ownerProposals } from '../derived/project/review.ts'
import { startSession, create, open, session, staff, startFixtureSession, withJournal } from '../../src/store/project.probe.ts'
import { activateTasks } from '../../src/store/task.probe.ts'
import { initialStaffing, maker, sharedStaffing } from '../../src/store/staff-session.probe.ts'
import { cliProposal, direction, evidence, majorRisk, proposeStaffing, settingsValue } from '../../src/store/proposal.probe.ts'
import { ownerAuthority, staffAuthorityOf } from '../../src/store/question.probe.ts'
import { applyProposalMove } from '../state/proposal.ts'
import { hostRole, boundHostSession, ContractValue, FileContents, Name, ProposalEvent, ProposalSubject, ProposalSubmission, ProposalValue, TaskKey, Rule, changeSizeReviewRule, proposalReviewDirection, proposalReviewRules, proposalReviewText, quoteIn, responsibilityOf, settingsOf, settingsVersion, staffingVersion, staffByKey, staffOfSession, staffedIn, Projection, ProposalKey, ReadPosition, StaffingPlan, StaffSessionKey, SubagentCount, Summary, Words, type Of, type Project, type Submission, type Version } from '../schema/project.ts'
import { applyEvent, readPosition } from '../state/project.ts'
import { Authority, type AuthenticatedActor } from './project.ts'
import { journalGuidance } from '../services/project.ts'
import { assignProposalReview } from './proposal.ts'
import { observeSession, readOpenProject, readProjectWithHistory, recordStaffCheck } from './staff-session.ts'

const first = { line: 'Proposal', key: ProposalKey.make('proposal:first') } as const
const auth = (actor: AuthenticatedActor) => Effect.provideService(Authority, { actor: Effect.succeed(actor) })
const choose = (line = first, choice: 'accept' | 'remove' = 'accept') =>
  ({ ...line, move: choice, input: {} })
const missing = (code: string) => ({ _tag: 'Failure', failure: { code } })
const ask = (key = first.key) => ({ line: 'Proposal', key, move: 'open', input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: direction } })
const send = (line = first) => ({ ...line, move: 'submit', input: { value: direction } })

test('a proposal pairs a contract value only with a contract subject', () => {
  const contract = Schema.decodeUnknownSync(ContractValue)({
    _tag: 'Contract', promises: ['One promise'], basis: { _tag: 'None' },
  })
  // @ts-expect-error a contract value cannot sit under an Onboarding subject.
  const impossible: Of<typeof ProposalSubject> = { _tag: 'Onboarding', value: contract }
  void impossible
  const read = Schema.decodeUnknownSync(ProposalSubmission, { onExcessProperty: 'error' })
  const line = { line: 'Proposal' as const, key: ProposalKey.make('proposal:pair'), read: ReadPosition.make(1) }
  expect(() => read({ ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: contract,
  } })).toThrow()
  expect(read({ ...line, move: 'open', input: {
    subject: { _tag: 'Contract', parent: TaskKey.make('task:parent') }, previous: { _tag: 'None' }, value: contract,
  } })).toMatchObject({ move: 'open', input: { subject: { _tag: 'Contract' } } })
})

test('the shipped proposal path refuses a mismatched subject and appends no event', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startFixtureSession(journal, opened.state)
    const contract = Schema.decodeUnknownSync(ContractValue)({
      _tag: 'Contract', promises: ['One promise'], basis: { _tag: 'None' },
    })
    const before = yield* journal.eventsAfter(ReadPosition.make(0))
    const cases = [
      ['proposal:mismatch-onboarding', { _tag: 'Onboarding' }, contract],
      ['proposal:mismatch-contract', { _tag: 'Contract', parent: TaskKey.make('task:parent') }, direction],
    ] as const
    for (const [key, subject, value] of cases) {
      const refused = yield* Effect.result(cliProposal(journal, live.state, {
        line: 'Proposal', key: ProposalKey.make(key), move: 'open',
        input: { subject, previous: { _tag: 'None' }, value },
      }, staffAuthorityOf()))
      expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    }
    expect(yield* journal.eventsAfter(ReadPosition.make(0))).toHaveLength(before.length)
    expect(live.state.proposals.size).toBe(0)
  })))), 30_000)

test('every built-in proposal rule quotes its shipped skill and requires both example outcomes', () => {
  const { rules } = proposalReviewDirection
  expect([rules.Direction.length, rules.Responsibility.length, rules.Role.length, rules.Staffing.length,
    rules.Contract.length]).toEqual([10, 3, 3, 2, 3])
  expect(Schema.is(ProposalValue)(proposalReviewDirection)).toBe(false)
  for (const rule of Object.values(rules).flat()) {
    if (rule.verification._tag !== 'Prompt') throw new Error('Expected a built-in prompt rule')
    const { source } = rule.verification
    const contents = FileContents.make(readFileSync(resolve(import.meta.dir, '../..', source.file), 'utf8'))
    expect(quoteIn(source, contents)).toBe('Found')
    expect(Schema.is(Rule)({ ...rule, examples: { ...rule.examples, holds: [] } })).toBe(false)
    expect(Schema.is(Rule)({ ...rule, examples: { ...rule.examples, breaks: [] } })).toBe(false)
  }
})

test('every reviewed proposal kind carries F1 change size and Settings has no review rules', () => {
  const base = { _tag: 'Fix' as const, task: TaskKey.make('task:fix'), value: direction }
  expect(proposalReviewText(base)).toBe(proposalReviewText(base))
  expect(proposalReviewText(base)).not.toContain('Judgement:')
  expect(changeSizeReviewRule.name).toBe(Name.make('F1 Change size'))
  expect(changeSizeReviewRule.verification._tag).toBe('Prompt')
  for (const kind of ['Direction', 'Responsibility', 'Role', 'Staffing', 'Contract'] as const)
    expect(proposalReviewRules(kind)).toContain(changeSizeReviewRule)
  expect(proposalReviewRules('Settings')).toEqual([])
})

test('proposal queue launches the host’s fresh child and retains the reviewed version at acceptance', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal, [], { ...staff,
      subagents: { _tag: 'Present', count: SubagentCount.make(1), model: staff.model, roles: staff.roles } })
    // A proposal review is the post-activation path; onboarding drafts go straight to the owner.
    const live = yield* startFixtureSession(journal, yield* activateTasks(journal, opened.state))
    const drafted = yield* cliProposal(journal, live.state, ask(), staffAuthorityOf())
    const submitted = yield* cliProposal(journal, drafted.state, send(), staffAuthorityOf())
    const other = { line: 'Proposal', key: ProposalKey.make('proposal:other') } as const
    const otherDraft = yield* cliProposal(journal, submitted.state, ask(other.key), staffAuthorityOf())
    const queued = yield* cliProposal(journal, otherDraft.state, send(other), staffAuthorityOf())
    expect(ownerProposals(queued.state)).toEqual([])
    expect(yield* Effect.result(cliProposal(journal, queued.state, choose()))).toMatchObject(missing('WrongMove'))
    const launched: Extract<AuthenticatedActor, { _tag: 'Review' }>[] = []
    const provider: Reviews = {
      reconcile: () => Effect.void,
      open: (proposal, session, _staff, review) => Effect.sync(() => { launched.push({ _tag: 'Review', session, line: 'Proposal', key: proposal.key, queuedIn: review }) }),
    }
    const launch = launchNextReview(dirname(dirname(path)), journal, provider)
    const assignment = yield* launch
    if (!assignment) throw new Error('Review was not started')
    expect(assignment.event).toMatchObject(first)
    expect(launched[0]?.session.staff).toBe(staff.key)
    expect(launched).toHaveLength(1)
    const run = launched[0]!
    const report = { ...first, move: 'review', input: { facts: evidence('Holds'), risk: majorRisk() } }
    expect(yield* Effect.result(cliProposal(journal, assignment.state, report, staffAuthorityOf()))).toMatchObject(missing('WrongActor'))
    const reviewed = yield* cliProposal(journal, assignment.state, report, run)
    expect(ownerProposals(reviewed.state).map(({ key }) => key)).toEqual([first.key])
    expect(yield* Effect.result(cliProposal(journal, submitted.state, choose()))).toMatchObject(missing('Stale'))
    const committed = yield* cliProposal(journal, reviewed.state, choose())
    const acceptedProposal = committed.state.proposals.get(first.key)
    expect(acceptedProposal?.phase).toMatchObject({ _tag: 'Accepted', number: 2 })
    expect(acceptedProposal?.phase).not.toHaveProperty('version')
    expect(acceptedProposal?.subject.value).toEqual(direction)
    const reopened = yield* open(path, 'Read')
    expect((yield* readOpenProject(reopened)).proposals.get(first.key)).toEqual(committed.state.proposals.get(first.key))
    expect((yield* launch)?.event).toMatchObject(other)
  }))),
))

test('proposal findings have evidence from the pending draft', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startFixtureSession(journal, yield* activateTasks(journal, opened.state))
    const drafted = yield* cliProposal(journal, live.state, ask())
    const submitted = yield* cliProposal(journal, drafted.state, send())
    const child = yield* launchNextReview(dirname(dirname(path)), journal, { reconcile: () => Effect.void, open: () => Effect.void })
    if (!child) throw new Error('Missing assignment')
    const phase = child.state.proposals.get(first.key)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing fresh child')
    const actor = { _tag: 'Review', session, ...first, queuedIn: phase.assignment.queuedIn } as const
    const report = (evidence: unknown) => cliProposal(journal, child.state, {
      ...first, move: 'review', input: { facts: {
        ...evidenceForDraft, findings: [{ text: 'Explain this direction.', evidence }],
      }, risk: majorRisk() },
    }, actor)
    const evidenceForDraft = evidence('Holds')
    expect(yield* Effect.result(report(undefined))).toMatchObject(missing('InvalidInput'))
    const quote = { _tag: 'Quote', file: 'proposal.json', lines: { first: 2, last: 2 }, text: '"_tag": "Direction"' }
    expect(yield* Effect.result(report({ ...quote, text: 'missing' }))).toMatchObject(missing('InvalidEvidence'))
    const [firstOutcome, ...otherOutcomes] = evidenceForDraft.outcomes
    if (!firstOutcome) throw new Error('Direction has built-in rules')
    const reportOutcomes = (outcomes: readonly object[]) => cliProposal(journal, child.state, {
      ...first, move: 'review', input: { facts: { outcomes, findings: [] }, risk: majorRisk() },
    }, actor)
    expect(yield* Effect.result(reportOutcomes(otherOutcomes))).toMatchObject(missing('InvalidEvidence'))
    const withoutPlacement = evidenceForDraft.outcomes.filter(({ criterion }) => criterion.name !== 'D10 Guidance placement')
    expect(withoutPlacement).toHaveLength(evidenceForDraft.outcomes.length - 1)
    expect(yield* Effect.result(reportOutcomes(withoutPlacement))).toMatchObject(missing('InvalidEvidence'))
    expect(yield* Effect.result(reportOutcomes([otherOutcomes[0]!, ...otherOutcomes]))).toMatchObject(missing('InvalidEvidence'))
    expect(yield* Effect.result(reportOutcomes(evidence('Holds', 'Staffing').outcomes))).toMatchObject(missing('InvalidEvidence'))
    expect(yield* Effect.result(reportOutcomes([
      { ...firstOutcome, evidence: { ...quote, text: 'not in draft' } }, ...otherOutcomes,
    ]))).toMatchObject(missing('InvalidEvidence'))
    expect(yield* journal.eventsAfter(child.state.read)).toEqual([])
    const returned = yield* report(quote)
    expect(returned.state.proposals.get(first.key)?.phase).toMatchObject({ _tag: 'Drafting', feedback: {
      _tag: 'Review', facts: { findings: [{ evidence: quote }] },
    } })
    expect(submitted.event.move).toBe('submit')
  }))),
))

test('departure retires the old child and releases the first proposal back into journal order', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startFixtureSession(journal, yield* activateTasks(journal, opened.state))
    const drafted = yield* cliProposal(journal, live.state, ask())
    yield* cliProposal(journal, drafted.state, send())
    let child: Extract<AuthenticatedActor, { _tag: 'Review' }> | null = null
    const provider: Reviews = { reconcile: () => Effect.void, open: (proposal, session, _staff, review) => Effect.sync(() => { child = { _tag: 'Review', session, line: 'Proposal', key: proposal.key, queuedIn: review } }) }
    const launch = launchNextReview(dirname(dirname(path)), journal, provider)
    const old = yield* launch
    const oldRun = child as Extract<AuthenticatedActor, { _tag: 'Review' }> | null
    if (!old || !oldRun) throw new Error('Missing first review')
    const ended = yield* observeSession(journal, old.state, session.key, 'Ended')
    expect(Result.getOrThrow(applyEvent(old.state, ended.event)).proposals).toEqual(old.state.proposals)
    expect(ended.following).toMatchObject([
      { ...first, from: 'Reviewing', move: 'release', input: { session: session.key } },
    ])
    expect(ended.state.proposals.get(first.key)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Waiting' } })
    const nextKey = StaffSessionKey.make('session:replacement')
    yield* startSession(journal, ended.state, { key: nextKey, staff: staff.key, address: session.address, staffedIn: staffedIn(ended.state) })
    const replacement = yield* launch
    const run = child as Extract<AuthenticatedActor, { _tag: 'Review' }> | null
    if (!replacement || !run) throw new Error('Missing replacement review')
    // The released review keeps its original queue entry; the new session is a different actor.
    expect(run.queuedIn).toBe(oldRun.queuedIn)
    expect(run.session.key).not.toBe(oldRun.session.key)
    const facts = { ...first, move: 'review', input: { facts: evidence('Holds'), risk: majorRisk() } }
    expect(yield* Effect.result(cliProposal(journal, replacement.state, facts, oldRun)))
      .toMatchObject(missing('RetiredSession'))
    const returned = yield* cliProposal(journal, replacement.state, { ...facts, input: { facts: evidence('Breaks'), risk: majorRisk() } },
      run)
    expect(returned.state.proposals.get(first.key)?.phase._tag).toBe('Drafting')
    const revised = { ...direction, summary: Summary.make({ lead: Words.make('Show the revised evidence'), points: [Words.make('Each result cites its evidence.')] }) }
    const resubmitted = yield* cliProposal(journal, returned.state, { ...send(), input: { value: revised } })
    expect(resubmitted.state.proposals.get(first.key)?.subject.value).toEqual(revised)
    expect(ownerProposals(resubmitted.state)).toEqual([])
  }))),
))

test('only the owner changes a responsibility, which takes effect after review and acceptance', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const staffed = yield* activateTasks(journal, (yield* create(journal)).state)
    const live = yield* startFixtureSession(journal, staffed)
    const previous = responsibilityOf(live.state, hostRole(live.state).key)!
    const value = { _tag: 'Responsibility', ...previous.value, role: hostRole(live.state).key, icon: hostRole(live.state).icon, summary: Summary.make({ lead: Words.make('New owner wording'), points: [Words.make('The role names its owner-facing work.')] }) }
    expect(yield* Effect.result(cliProposal(journal, live.state, { ...ask(), input: { subject: { _tag: 'Onboarding' }, value, previous: { _tag: 'None' } } }, staffAuthorityOf())))
      .toMatchObject(missing('WrongActor'))
    const draft = yield* cliProposal(journal, live.state, { ...ask(), input: { subject: { _tag: 'Onboarding' }, value, previous: { _tag: 'None' } } })
    yield* cliProposal(journal, draft.state, { ...send(), input: { value } })
    const child = yield* launchNextReview(dirname(dirname(path)), journal, { reconcile: () => Effect.void, open: () => Effect.void })
    if (!child) throw new Error('Missing review')
    const proposal = child.state.proposals.get(first.key)
    if (proposal?.phase._tag !== 'Reviewing' || proposal.phase.assignment._tag !== 'Assigned') throw new Error('No assigned child')
    const reviewed = yield* cliProposal(journal, child.state, { ...first, move: 'review', input: { facts: evidence('Holds', 'Responsibility'), risk: majorRisk() } },
      { _tag: 'Review', session, ...first, queuedIn: proposal.phase.assignment.queuedIn })
    expect(responsibilityOf(reviewed.state, hostRole(reviewed.state).key)).toEqual(previous)
    const accepted = yield* cliProposal(journal, reviewed.state, choose())
    const { history } = yield* readProjectWithHistory(journal)
    const acceptedOnly = [accepted.event, ...accepted.following].reduce(
      (state, event) => Result.getOrThrow(applyEvent(state, event, history)), reviewed.state)
    expect(String(responsibilityOf(acceptedOnly, hostRole(acceptedOnly).key)?.value.summary.lead)).toBe('New owner wording')
    expect(accepted.following).toMatchObject([
      { line: 'Project', from: 'Started', move: 'apply', input: { proposal: first.key } },
    ])
    expect(acceptedOnly).toEqual(accepted.state)
    const host = responsibilityOf(accepted.state, hostRole(accepted.state).key)!
    expect(host.value.summary).toEqual(value.summary)
    // One item per role: the edit is the role item's next version.
    expect(Number(host.number)).toBe(2)
    expect(staffingVersion(accepted.state)?.value).toEqual(staffingVersion(staffed)?.value)
    expect(staffByKey(accepted.state, staff.key)?.roles).toContain(hostRole(accepted.state).key)
    const acceptedSession = accepted.state.sessions.get(session.key)
    expect(acceptedSession && staffOfSession(accepted.state, acceptedSession)?.roles).toContain(hostRole(live.state).key)
    const projected = Schema.encodeSync(Projection)(accepted.state)
    expect(projected).not.toHaveProperty('staff')
    expect(projected).not.toHaveProperty('subscriptions')
  }))),
))

test('the page receives the committed review assignment dispatched by a submission', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))
    const timings: number[] = []
    let launching = 0
    let ready = 0
    let submitted = 0
    let committed = 0
    const childReady = yield* Deferred.make<void>()
    const token = 'provider-private-token'
    const provider: Reviews = { reconcile: () => Effect.void, open: () => Effect.gen(function* () {
      launching = performance.now()
      yield* Effect.sleep('25 millis')
      void token
      ready = performance.now()
      yield* Deferred.succeed(childReady, undefined)
    }) }
    const launch = launchNextReview(dirname(dirname(path)), journal, provider)
    const catchUp = () => Effect.gen(function* () {
      const response = yield* projectEvents(journal, readPosition(page.current()))
      const text = yield* Effect.promise(() => response.text())
      expect(text.includes(token)).toBe(false)
      return Result.getOrThrow(receiveProjectPayload(page, JSON.parse(text)))
    })
    const seen = (start: number) => Effect.gen(function* () {
      const state = yield* catchUp()
      timings.push(performance.now() - start)
      return state
    })
    const openStart = performance.now()
    const opened = yield* create(journal)
    yield* seen(openStart)
    const liveStart = performance.now()
    const live = yield* startFixtureSession(journal, yield* activateTasks(journal, opened.state))
    yield* seen(liveStart)
    const draftStart = performance.now()
    const drafted = yield* cliProposal(journal, live.state, ask())
    yield* seen(draftStart)
    const body: Submission = { read: drafted.state.read, ...first, _tag: 'submit', move: 'submit', input: { value: direction } }
    submitted = performance.now()
    const response = yield* projectSubmission(journal, new Request('http://localhost/project', {
      method: 'POST', body: JSON.stringify(body),
    }), Effect.andThen(Effect.sync(() => { committed = performance.now() }), launch)).pipe(auth(ownerAuthority))
    expect(response.status).toBe(200)
    Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => response.json())))
    timings.push(performance.now() - submitted)
    yield* Deferred.await(childReady).pipe(Effect.timeout('1 second'))
    const assigned = yield* Effect.gen(function* () {
      const current = yield* catchUp()
      const phase = current?.proposals.get(first.key)?.phase
      return phase?._tag === 'Reviewing' && phase.assignment._tag === 'Assigned'
        ? current : yield* Effect.fail('AssignmentPending' as const)
    }).pipe(Effect.retry({ times: 50, schedule: Schedule.spaced('10 millis') }))
    timings.push(performance.now() - ready)
    const proposal = assigned?.proposals.get(first.key)
    if (!assigned || proposal?.phase._tag !== 'Reviewing' || proposal.phase.assignment._tag !== 'Assigned') throw new Error('Missing assignment')
    const reportStart = performance.now()
    const reviewed = yield* cliProposal(journal, assigned, { ...first, move: 'review', input: { facts: evidence('Holds'), risk: majorRisk() } },
      { _tag: 'Review', session, ...first, queuedIn: proposal.phase.assignment.queuedIn })
    yield* seen(reportStart)
    const acceptStart = performance.now()
    yield* cliProposal(journal, reviewed.state, choose())
    yield* seen(acceptStart)
    const max = Math.max(...timings)
    const dispatch = launching - committed
    const startup = ready - launching
    expect(max).toBeLessThan(1000)
    expect(dispatch).toBeGreaterThanOrEqual(0)
    expect(dispatch).toBeLessThan(100)
    expect(startup).toBeGreaterThanOrEqual(20)
    console.log(`Proposal feedback: max page ${max.toFixed(1)} ms, submit-to-launch ${(launching - submitted).toFixed(1)} ms, commit-to-launch ${dispatch.toFixed(1)} ms, test child startup ${startup.toFixed(1)} ms`)
  }))),
))

test('the browser moves from the owner-ready direction to work under its bound host', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'AGENTS.md'), approvedText)
    const created = (yield* create(journal, [maker])).state
    const plan = initialStaffing()
    const staffingKey = ProposalKey.make('proposal:browser-staffing')
    const draftedStaffing = yield* proposeStaffing(journal, created, plan, staffingKey)
    const staffed = (yield* cliProposal(journal, draftedStaffing.state, {
      line: 'Proposal', key: staffingKey, move: 'submit',
      input: { value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } },
    })).state
    const live = yield* startFixtureSession(journal, staffed)
    let checked = live.state
    for (const check of [{ _tag: 'Answered' }, { _tag: 'Stopped' }, { _tag: 'Metered' }] as const) {
      const recorded = yield* recordStaffCheck(journal, checked, session.key, check)
      if (!recorded) throw new Error(`Expected the host ${check._tag} check to record`)
      checked = recorded.state
    }
    const bootstrap = fakeBootstrap()
    const activate = projectActivationOperations(directory, journal, bootstrap.provider)
    const host = hostKey(1)
    const runActivation = Effect.gen(function* () {
      yield* activate.mark
      yield* activate.reserve(host)
      yield* activate.spawn
      yield* activate.acknowledge(host, bootstrap.nonces.get(host)!)
      })
    // An onboarding direction goes straight to the owner; there is no fresh review.
    const drafted = yield* cliProposal(journal, checked, ask(), staffAuthorityOf())
    const submitted = yield* cliProposal(journal, drafted.state, send(), staffAuthorityOf())
    const proposal = submitted.state.proposals.get(first.key)
    if (proposal?.phase._tag !== 'WaitingForOwner') throw new Error('Missing owner-ready direction')
    const launch = launchNextReview(dirname(dirname(path)), journal, { reconcile: () => Effect.void, open: () => Effect.void })
    const built = yield* Effect.promise(() => Bun.build({
      entrypoints: [resolve(import.meta.dir, '../../adapters/web/app/project-main.ts')], target: 'browser',
    }))
    if (!built.success || !built.outputs[0]) throw new Error('Could not bundle the project page')
    const script = built.outputs[0]
    const server = yield* Effect.acquireRelease(Effect.sync(() => Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: (request) => {
        const url = new URL(request.url)
        switch (url.pathname) {
          case '/': return new Response('<!doctype html><div id="app"></div><script type="module" src="/app.js"></script>',
            { headers: { 'content-type': 'text/html' } })
          case '/health': return Response.json({ name: 'test', status: 'ok' })
          case '/app.js': return new Response(script, { headers: { 'content-type': 'text/javascript' } })
          case '/api/project/snapshot': return Effect.runPromise(projectSnapshot(journal))
          case '/api/project/events': return Effect.runPromise(projectEvents(journal, ReadPosition.make(Number(url.searchParams.get('after')))))
          case '/api/project/submissions': return Effect.runPromise(projectSubmission(journal, request, launch, runActivation).pipe(auth(ownerAuthority)))
          case '/api/project/activation-files': return Effect.runPromise(projectActivationApproval(journal, directory).pipe(auth(ownerAuthority)))
          default: return new Response(null, { status: 404 })
        }
      },
    })), (server) => Effect.sync(() => { server.stop(true) }))
    const browser = yield* Effect.acquireRelease(Effect.promise(() => chromium.launch()), (browser) => Effect.promise(() => browser.close()))
    const page = yield* Effect.promise(() => browser.newPage())
    yield* Effect.promise(() => page.goto(server.url.href))
    yield* Effect.promise(() => page.getByRole('region', { name: 'Directions', exact: true }).waitFor())
    for (const [name, heading] of [
      ['Draft roles', '2. Roles'],
      ['Draft staff', '3. Staff'],
      ['Draft the workflow', '4. Workflow'],
      ['Review everything', '5. Activate'],
    ] as const) {
      yield* Effect.promise(() => page.getByRole('button', { name, exact: true }).click())
      yield* Effect.promise(() => page.getByRole('heading', { name: heading, exact: true }).waitFor())
      if (name === 'Draft staff') {
        const ready = page.locator('.staff-step .staff-check-state', { hasText: 'Ready' })
        yield* Effect.promise(() => ready.waitFor())
        expect((yield* Effect.promise(() => ready.textContent()))?.trim()).toBe('Ready')
      }
    }
    yield* Effect.promise(() => page.getByText('Activating starts the work.', { exact: true }).waitFor())
    const acceptStart = performance.now()
    yield* Effect.promise(() => page.getByRole('button', { name: 'Accept and activate', exact: true }).click())
    yield* Effect.promise(() => page.locator('section[aria-label="Your turn"]')
      .getByText('Nothing waits on you.', { exact: true }).waitFor())
    const timeToAccept = performance.now() - acceptStart
    expect(timeToAccept).toBeLessThan(1000)
    console.log(`Project browser: click-to-accepted ${timeToAccept.toFixed(1)} ms`)
    // Accept and activate starts work: the project is Started with its bound host, with no
    // separate Start work owner control.
    let afterWork = yield* readOpenProject(journal)
    const deadline = Date.now() + 5000
    while (afterWork.phase._tag !== 'Started' && Date.now() < deadline) {
      yield* Effect.promise(() => Bun.sleep(25))
      afterWork = yield* readOpenProject(journal)
    }
    expect(afterWork.phase).toMatchObject({ _tag: 'Started', startedIn: expect.any(Number) })
    expect(boundHostSession(afterWork)?.key).toBe(host)
  }))),
), 30_000)

test('staffing stays effective while a replacement is reviewed, sent back, or removed', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const live = yield* startFixtureSession(journal, yield* activateTasks(journal, project))
    const prior = staffingVersion(live.state)
    if (prior?.value._tag !== 'Staffing') throw new Error('No effective staffing')
    const value = { ...Schema.encodeSync(StaffingPlan)(initialStaffing(1)), _tag: 'Staffing' }
    const draft = yield* cliProposal(journal, live.state, { ...ask(), input: { subject: { _tag: 'Onboarding' }, value, previous: { _tag: 'None' } } })
    expect(staffingVersion(draft.state)?.value).toEqual(prior.value)
    const launch = launchNextReview(dirname(dirname(path)), journal, { reconcile: () => Effect.void, open: () => Effect.void })
    const review = (draft: Project) => Effect.gen(function* () {
      yield* cliProposal(journal, draft, { ...send(), input: { value } })
      const assigned = yield* launch
      const phase = assigned?.state.proposals.get(first.key)?.phase
      if (!assigned || phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing review')
      return yield* cliProposal(journal, assigned.state, { ...first, move: 'review', input: { facts: evidence('Holds', 'Staffing'), risk: majorRisk() } },
        { _tag: 'Review', session, ...first, queuedIn: phase.assignment.queuedIn })
    })
    const reviewed = yield* review(draft.state)
    expect(staffingVersion(reviewed.state)?.value).toEqual(prior.value)
    const back = yield* cliProposal(journal, reviewed.state, { ...first, move: 'sendBack', input: { why: 'Explain the lower provider limit.' } })
    expect(back.state.proposals.get(first.key)?.phase._tag).toBe('Drafting')
    const again = yield* review(back.state)
    expect(yield* Effect.result(cliProposal(journal, reviewed.state, choose()))).toMatchObject(missing('Stale'))
    const removed = yield* cliProposal(journal, again.state, choose(first, 'remove'))
    expect(removed.state.proposals.get(first.key)?.phase._tag).toBe('Removed')
    expect(staffingVersion(removed.state)?.value).toEqual(prior.value)
  }))),
))


test('the owner accepts a Settings draft directly after activation and the version advances', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startFixtureSession(journal, yield* activateTasks(journal, opened.state))
    const value = settingsValue(2, 5)
    const key = ProposalKey.make('proposal:settings')
    const line = { line: 'Proposal', key } as const
    const draft = yield* cliProposal(journal, live.state, { ...line, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value,
    } })
    // A draft changes nothing, and a Settings draft does not submit for review.
    expect(settingsOf(draft.state, journalGuidance(journal).snapshot())).toMatchObject({ retryLimit: 1, hostWait: 10 })
    expect(settingsVersion(draft.state, journalGuidance(journal).snapshot())).toBeUndefined()
    expect(yield* Effect.result(cliProposal(journal, draft.state, { ...line, move: 'submit', input: { value } })))
      .toMatchObject(missing('WrongMove'))
    // The built-in defaults are not a change.
    const noop = { line: 'Proposal', key: ProposalKey.make('proposal:settings-noop') } as const
    expect(yield* Effect.result(cliProposal(journal, draft.state, { ...noop, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: settingsValue(1, 10),
    } }))).toMatchObject(missing('InvalidInput'))
    const accepted = yield* cliProposal(journal, draft.state, { ...line, move: 'accept', input: {} })
    expect(settingsVersion(accepted.state, journalGuidance(journal).snapshot())).toMatchObject({
      number: 1, acceptedIn: expect.any(Number), value: { _tag: 'Settings', retryLimit: 2, hostWait: 5 },
    })
    expect(accepted.following.map(({ line: moved, move }) => [moved, move])).toEqual([
      ['Project', 'apply'],
    ])
    // A later acceptance counts one version forward from the accepted one.
    const secondValue = settingsValue(3, 4)
    const second = { line: 'Proposal', key: ProposalKey.make('proposal:settings-2') } as const
    const secondDraft = yield* cliProposal(journal, accepted.state, { ...second, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: secondValue,
    } })
    const secondAccepted = yield* cliProposal(journal, secondDraft.state, { ...second, move: 'accept', input: {} })
    expect(settingsVersion(secondAccepted.state, journalGuidance(journal).snapshot())).toMatchObject({
      number: 2, value: { retryLimit: 3, hostWait: 4 },
    })
  }))),
))

test('Drafting.accept is refused for a Settings draft during onboarding', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startFixtureSession(journal, opened.state)
    const settingsKey = ProposalKey.make('proposal:settings-onboarding')
    const settingsLine = { line: 'Proposal', key: settingsKey } as const
    const settingsDraft = yield* cliProposal(journal, live.state, { ...settingsLine, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: settingsValue(2, 5),
    } })
    expect(yield* Effect.result(cliProposal(journal, settingsDraft.state,
      { ...settingsLine, move: 'accept', input: {} }))).toMatchObject(missing('WrongMove'))
  }))),
))

test('Drafting.accept is refused for another subject after activation', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = yield* startFixtureSession(journal, yield* activateTasks(journal, opened.state))
    const directionKey = ProposalKey.make('proposal:direction-draft')
    const directionLine = { line: 'Proposal', key: directionKey } as const
    const directionDraft = yield* cliProposal(journal, active.state, { ...directionLine, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: direction,
    } })
    expect(yield* Effect.result(cliProposal(journal, directionDraft.state,
      { ...directionLine, move: 'accept', input: {} }))).toMatchObject(missing('WrongMove'))
  }))),
))

// The Settings re-base is Settings-only. A Direction draft keeps the basis it was opened with;
// after another direction version is accepted, resubmitting the draft still waits for the owner
// and its acceptance is refused Stale.
test('a moved-basis direction draft still refuses acceptance after resubmission', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startFixtureSession(journal, yield* activateTasks(journal, opened.state))
    const line = (key: Of<typeof ProposalKey>) => ({ line: 'Proposal', key } as const)
    const keys = {
      first: ProposalKey.make('proposal:direction-first'),
      draft: ProposalKey.make('proposal:direction-draft'),
      second: ProposalKey.make('proposal:direction-second'),
    }
    const value = (name: string) => ({ ...direction, name: Name.make(name) })
    const openProposal = (state: Project, key: Of<typeof ProposalKey>, directionValue: typeof direction,
      previous: { readonly _tag: 'None' } | { readonly _tag: 'Version'; readonly version: Of<typeof Version> }) =>
      cliProposal(journal, state, { ...line(key), move: 'open', input: {
        subject: { _tag: 'Onboarding' }, previous, value: directionValue,
      } })
    const submit = (state: Project, key: Of<typeof ProposalKey>, directionValue: typeof direction) =>
      cliProposal(journal, state, { ...line(key), move: 'submit', input: { value: directionValue } })
    const review = (state: Project, key: Of<typeof ProposalKey>, verdict: 'Holds' | 'Breaks') => Effect.gen(function* () {
      const proposal = state.proposals.get(key)
      if (!proposal) return yield* Effect.die('missing direction proposal')
      const assigned = yield* assignProposalReview(journal, proposal, session, state.read)
      return yield* cliProposal(journal, assigned.state, { ...line(key), move: 'review',
        input: { facts: evidence(verdict, 'Direction'), risk: majorRisk() } },
        { _tag: 'Review', session, ...line(key), queuedIn: proposal.changedIn })
    })
    const firstValue = value('First direction')
    const firstOpen = yield* openProposal(live.state, keys.first, firstValue, { _tag: 'None' })
    const firstSubmit = yield* submit(firstOpen.state, keys.first, firstValue)
    const firstReview = yield* review(firstSubmit.state, keys.first, 'Holds')
    const firstAccept = yield* cliProposal(journal, firstReview.state, { ...line(keys.first), move: 'accept', input: {} })
    const firstPhase = firstAccept.state.proposals.get(keys.first)?.phase
    if (firstPhase?._tag !== 'Accepted') return yield* Effect.die('the first direction must be accepted')
    const previous = { _tag: 'Version' as const, version: {
      kind: 'Direction' as const, name: Name.make(String(firstValue.name)), number: firstPhase.number,
    } }
    // The draft is sent back while another direction based on the same version is accepted.
    const draftValue = value('Draft direction')
    const draftOpen = yield* openProposal(firstAccept.state, keys.draft, draftValue, previous)
    const draftSubmit = yield* submit(draftOpen.state, keys.draft, draftValue)
    const draftReview = yield* review(draftSubmit.state, keys.draft, 'Breaks')
    expect(draftReview.state.proposals.get(keys.draft)?.phase._tag).toBe('Drafting')
    const secondValue = value('Second direction')
    const secondOpen = yield* openProposal(draftReview.state, keys.second, secondValue, previous)
    const secondSubmit = yield* submit(secondOpen.state, keys.second, secondValue)
    const secondReview = yield* review(secondSubmit.state, keys.second, 'Holds')
    const secondAccept = yield* cliProposal(journal, secondReview.state, { ...line(keys.second), move: 'accept', input: {} })
    // Resubmitting the draft keeps its moved basis, so the owner cannot accept it.
    const again = yield* submit(secondAccept.state, keys.draft, draftValue)
    expect(again.state.proposals.get(keys.draft)?.basis).toEqual(previous)
    expect(again.state.proposals.get(keys.draft)?.phase._tag).toBe('Reviewing')
    const againReview = yield* review(again.state, keys.draft, 'Holds')
    expect(againReview.state.proposals.get(keys.draft)?.phase._tag).toBe('WaitingForOwner')
    expect(yield* Effect.result(cliProposal(journal, againReview.state,
      { ...line(keys.draft), move: 'accept', input: {} }))).toMatchObject(missing('Stale'))
  }))),
), 30_000)

// A Drafting remove reads its subject from the proposal record: a Contract draft still goes
// through the linked-task rules, while an Onboarding draft needs no repeated subject.
test('a Drafting remove reads its subject from the proposal record', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startFixtureSession(journal, opened.state)
    const baseKey = ProposalKey.make('proposal:settings-base')
    const base = yield* cliProposal(journal, live.state, { line: 'Proposal', key: baseKey, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: settingsValue(2, 5),
    } })
    const baseStage = base.state.proposals.get(baseKey)
    if (!baseStage) return yield* Effect.die('missing base draft')
    const parent = TaskKey.make('task:missing-contract-parent')
    const contractKey = ProposalKey.make('proposal:contract-draft')
    const contract = Schema.decodeUnknownSync(ContractValue)({
      _tag: 'Contract', promises: ['One promise'], basis: { _tag: 'None' },
    })
    const state: Project = { ...base.state, proposals: new Map(base.state.proposals).set(contractKey, {
      ...baseStage, key: contractKey, subject: { _tag: 'Contract', parent, value: contract },
      phase: { _tag: 'Drafting', feedback: { _tag: 'None' } },
    }) }
    const remove = (key: Of<typeof ProposalKey>) => applyProposalMove(state,
      Schema.decodeUnknownSync(ProposalEvent)({
        line: 'Proposal', key, from: 'Drafting', move: 'remove', input: {},
        actor: { _tag: 'Human' }, number: state.read + 1, read: state.read, at: new Date().toISOString(),
      }))
    // No linked parent task: the linked-contract removal rule refuses it.
    expect(remove(contractKey)).toMatchObject(missing('WrongActor'))
    expect(Result.getOrThrow(remove(baseKey)).proposals.get(baseKey)?.phase._tag).toBe('Removed')
  }))),
), 30_000)

test('Resubmitting an onboarding proposal after the owner sends it back moves it directly to WaitingForOwner with review None', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startFixtureSession(journal, opened.state)
    const drafted = yield* cliProposal(journal, live.state, ask(), staffAuthorityOf())
    const submitted = yield* cliProposal(journal, drafted.state, send(), staffAuthorityOf())
    const returned = yield* cliProposal(journal, submitted.state,
      { ...first, move: 'sendBack', input: { why: 'Say less.' } })
    const again = yield* cliProposal(journal, returned.state, send(), staffAuthorityOf())
    expect(again.state.proposals.get(first.key)?.phase).toMatchObject({
      _tag: 'WaitingForOwner', review: { _tag: 'None' },
    })
  }))),
), 30_000)
