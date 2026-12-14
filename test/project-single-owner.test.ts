// B48/B53: the project has one accountable owner and staffing is AI staff only. Every
// owner-only move refuses the actors its party does not admit, opening and staffing refuse a
// Human member, and the owner is the human shell without a recorded identity.
import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit, type AuthenticatedActor } from '../core/actions/project.ts'
import { assignProposalReview } from '../core/actions/proposal.ts'
import { recordTaskCommands, taskBrief } from '../core/actions/task.ts'
import { observeSession, startChild } from '../core/actions/staff-session.ts'
import { readyProject, startWork } from '../src/store/project-activation.probe.ts'
import { activateTasks, artifactQuote, promptDirection, reviewAs, send } from '../src/store/task.probe.ts'
import { acceptStaffing, cliProposal, direction, evidence, proposeSettings, settingsValue } from '../src/store/proposal.probe.ts'
import {
  create, host, open, owner, pipeline, role, session, staff, subscription, withJournal, ownerInput,
} from '../src/store/project.probe.ts'
import {
  answerYaml, cliQuestion, ownerAuthority, questionKey, staffAuthorityOf,
} from '../src/store/question.probe.ts'
import {
  Direction, Markdown, ProposalKey, Rationale, RelayedActKey, Roles, Staff, StaffingPlan, Submission, TaskKey,
  boundHostSession, taskPromptCriteria, validateOpening, validateStaffing,
  type Of, type Project, type StaffingPlan as StaffingPlanValue,
} from '../core/schema/project.ts'
import type { Journal } from '../core/services/project.ts'

const maker = role('maker')
const hostStaff = Schema.decodeUnknownSync(Staff)({ ...staff, roles: [host.key, pipeline.key, maker.key],
  subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key, pipeline.key, maker.key] } })
const plan: StaffingPlanValue = {
  staff: new Map([[hostStaff.key, hostStaff]]),
  subscriptions: new Map([[subscription.key, subscription]]),
}
// A person in the staffing map, kept only to prove the engine refuses it.
const person = { _tag: 'Human', key: 'staff:person', name: 'Other', roles: [maker.key] }
const personPlan = (): StaffingPlanValue => ({
  staff: new Map([[hostStaff.key, hostStaff], [person.key, person as never]]),
  subscriptions: new Map([[subscription.key, subscription]]),
}) as StaffingPlanValue
const as = (actor: AuthenticatedActor) =>
  Effect.provideService(Authority, { actor: Effect.succeed(actor) })
const hostIn = (project: Project): AuthenticatedActor => {
  const live = boundHostSession(project)
  if (!live) throw new Error('Missing the host session')
  return { _tag: 'Host', session: live }
}
const code = (result: Result.Result<unknown, { readonly code: string }>): string =>
  Result.isFailure(result) ? result.failure.code : 'Allowed'

// Open a project with AI staff only and activate its host.
const ownerProject = (journal: Journal, direction = promptDirection) => Effect.gen(function* () {
  const created = (yield* create(journal, [maker])).state
  const staffed = yield* acceptStaffing(journal, created, plan)
  return yield* activateTasks(journal, staffed, direction)
})

test('a settings acceptance belongs to the owner', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = (yield* create(journal)).state
    let project = yield* activateTasks(journal, opened, promptDirection)
    const proposed = yield* proposeSettings(journal, project, settingsValue(2, 8),
      ProposalKey.make('proposal:owner-accept'))
    project = proposed.state
    expect(project.proposals.get(proposed.key)?.phase._tag).toBe('Drafting')
    const moveInput = { read: project.read, line: 'Proposal' as const, key: proposed.key,
      move: 'accept' as const, input: {} }
    for (const actor of [staffAuthorityOf(session), hostIn(project)])
      expect(code(yield* Effect.result(submit(journal, moveInput).pipe(as(actor))))).toBe('WrongActor')
    project = (yield* submit(journal, moveInput).pipe(as(ownerAuthority))).state
    expect(project.proposals.get(proposed.key)?.phase._tag).toBe('Accepted')
  })))))

test('a proposal coordination move belongs to the owner', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* ownerProject(journal)
    let round = 0
    for (const [move, input] of [
      ['sendBack', { why: Rationale.make('Again.') }], ['remove', {}],
    ] as const) {
      round += 1
      const live = boundHostSession(project)
      if (!live) throw new Error('Missing the host session')
      const value = Schema.decodeUnknownSync(Direction)({
        ...direction, name: 'Owner direction ' + round,
      })
      const key = ProposalKey.make('proposal:owner-' + move)
      const line = { line: 'Proposal' as const, key }
      const drafted = yield* cliProposal(journal, project, { ...line, move: 'open', input: {
        subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value,
      } })
      const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit',
        input: { value, risk: { _tag: 'None' } } })
      const proposal = submitted.state.proposals.get(key)
      if (!proposal) throw new Error('Missing the direction proposal')
      const assigned = yield* assignProposalReview(journal, proposal, live, submitted.state.read)
      const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
        input: { facts: evidence('Holds', 'Direction') } },
      { _tag: 'Review', session: live, ...line, queuedIn: proposal.changedIn })
      project = reviewed.state
      expect(project.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
      const moveInput = { read: project.read, line: 'Proposal' as const, key, move, input }
      for (const actor of [staffAuthorityOf(session), hostIn(project)])
        expect(code(yield* Effect.result(submit(journal, moveInput).pipe(as(actor))))).toBe('WrongActor')
      project = (yield* submit(journal, moveInput).pipe(as(ownerAuthority))).state
    }
  })))))

test('activation next belongs to the owner', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const f = yield* readyProject(path)
    const moveInput = { read: f.project.read, line: 'Project' as const, move: 'next' as const,
      input: { files: f.files, artifacts: [] } }
    for (const actor of [staffAuthorityOf(session), { _tag: 'Host' as const, session }])
      expect(code(yield* Effect.result(submit(f.journal, moveInput).pipe(as(actor))))).toBe('WrongActor')
    const approved = yield* ownerInput(f.journal, moveInput)
    expect(approved.state.phase._tag).toBe('Activating')
  })))))

test('start belongs to the owner', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* ownerProject(journal)
    for (const actor of [staffAuthorityOf(session), hostIn(project)])
      expect(code(yield* Effect.result(submit(journal,
        { read: project.read, line: 'Project', move: 'start', input: {} }).pipe(as(actor))))).toBe('WrongActor')
    const started = (yield* startWork(journal, project)).state
    expect(started.phase._tag).toBe('Started')
  })))))

test('a wide relay decision belongs to the owner', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* ownerProject(journal)
    project = (yield* startWork(journal, project)).state
    const task = TaskKey.make('task:owner-relay')
    project = (yield* send(journal, project.read, task)).state
    const relay = (key: Of<typeof RelayedActKey>) => submit(journal, { read: project.read, line: 'Act', key,
      move: 'relay', input: { words: Markdown.make('Drop the task.'),
        move: { _tag: 'Drop', task, why: Rationale.make('Not needed.'), found: { _tag: 'None' } } } }).pipe(as(hostIn(project)))
    let key = RelayedActKey.make('act:decline')
    project = (yield* relay(key)).state
    for (const actor of [staffAuthorityOf(session), hostIn(project)])
      expect(code(yield* Effect.result(submit(journal, { read: project.read, line: 'Act', key, move: 'decline',
        input: { why: Rationale.make('Not now.') } }).pipe(as(actor))))).toBe('WrongActor')
    project = (yield* submit(journal, { read: project.read, line: 'Act', key, move: 'decline',
      input: { why: Rationale.make('Not now.') } }).pipe(as(ownerAuthority))).state
    key = RelayedActKey.make('act:accept')
    project = (yield* relay(key)).state
    for (const actor of [staffAuthorityOf(session), hostIn(project)])
      expect(code(yield* Effect.result(submit(journal, { read: project.read, line: 'Act', key, move: 'accept',
        input: {} }).pipe(as(actor))))).toBe('WrongActor')
    project = (yield* submit(journal, { read: project.read, line: 'Act', key, move: 'accept',
      input: {} }).pipe(as(ownerAuthority))).state
    expect(project.tasks.get(task)?.phase._tag).toBe('Dropped')
  })))))

test('a task coordination move belongs to the owner', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* ownerProject(journal)
    project = (yield* startWork(journal, project)).state
    const key = TaskKey.make('task:owner-choice')
    project = (yield* send(journal, project.read, key, host, pipeline)).state
    project = (yield* submit(journal, { read: project.read, line: 'Task', key, move: 'next', input: {} })
      .pipe(as(staffAuthorityOf(session)))).state
    project = (yield* submit(journal, { read: project.read, line: 'Task', key, move: 'next', input: {
      attempt: 1, answer: 'Result',
      files: [{ path: 'output', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } }).pipe(as(staffAuthorityOf(session)))).state
    project = (yield* recordTaskCommands(journal, key, project.read, [])).state
    project = (yield* startChild(journal, project, key, session, 'Review')).state
    // A review finding raises the task with its retained result, so take-as-is is due.
    const stage = project.tasks.get(key)!
    const reviewFacts = {
      outcomes: taskPromptCriteria(project, stage).map((criterion) => ({
        _tag: 'Breaks' as const, criterion, evidence: artifactQuote,
      })),
      findings: [{ text: Rationale.make('The result misses the rule.'), evidence: artifactQuote }],
    }
    project = (yield* submit(journal, { read: project.read, line: 'Task', key, move: 'review',
      input: { facts: reviewFacts } }).pipe(as(reviewAs(project, { line: 'Task', key })))).state
    expect(project.tasks.get(key)?.phase._tag).toBe('Raised')
    for (const actor of [staffAuthorityOf(session), hostIn(project)])
      expect(code(yield* Effect.result(submit(journal, { read: project.read, line: 'Task', key, move: 'takeAsIs',
        input: { why: Rationale.make('Enough.') } }).pipe(as(actor))))).toBe('WrongActor')
    project = (yield* submit(journal, { read: project.read, line: 'Task', key, move: 'takeAsIs',
      input: { why: Rationale.make('Enough.') } }).pipe(as(ownerAuthority))).state
    const dropKey = TaskKey.make('task:owner-drop')
    project = (yield* send(journal, project.read, dropKey, host, pipeline)).state
    // The sender may drop its own task.
    project = (yield* submit(journal, { read: project.read, line: 'Task', key: dropKey, move: 'drop',
      input: { why: Rationale.make('Stop.'), found: { _tag: 'None' } } }).pipe(as(ownerAuthority))).state
    expect(project.tasks.get(dropKey)?.phase._tag).toBe('Dropped')
  })))))

test('a question to the owner is answered by the owner, and the brief is the owner’s', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* ownerProject(journal)
    project = (yield* startWork(journal, project)).state
    const key = TaskKey.make('task:brief')
    project = (yield* send(journal, project.read, key, host, pipeline)).state
    yield* taskBrief(journal, key).pipe(as(ownerAuthority))
    yield* taskBrief(journal, key).pipe(as(hostIn(project)))
    yield* taskBrief(journal, key).pipe(as(staffAuthorityOf(session)))
    const asked = yield* cliQuestion(journal, ownerAuthority, 'question', 'owner', project.read,
      Bun.YAML.stringify({ key: questionKey, owner: { _tag: 'Project' }, text: 'What now?',
        expects: { _tag: 'ShortAnswer' } }))
    for (const actor of [staffAuthorityOf(session), hostIn(asked.state)])
      expect(code(yield* Effect.result(cliQuestion(journal, actor, 'answer', `project/${questionKey}`,
        asked.state.read, answerYaml('Wait.'))))).toBe('WrongActor')
    yield* cliQuestion(journal, ownerAuthority, 'answer', `project/${questionKey}`, asked.state.read, answerYaml('Wait.'))
  })))))

test('opening and staffing admit AI staff only', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = (yield* create(journal, [maker])).state
    expect(code(validateOpening(created.roles, plan))).toBe('Allowed')
    // A person is not a staffing member: the checked plan refuses the entry.
    expect(Result.isFailure(Schema.decodeUnknownResult(StaffingPlan)(personPlan()))).toBe(true)
    // Project.open takes AI staff only, so a Human is refused by the checked input.
    const openInput = { read: 0, line: 'Project', move: 'open', input: {
      owner, roles: Schema.encodeSync(Roles)(created.roles), staff: person, subscription,
    } }
    expect(Result.isFailure(Schema.decodeUnknownResult(Submission)(openInput))).toBe(true)
    for (const move of ['open', 'submit', 'accept'] as const)
      expect(code(validateStaffing(created, plan, move))).toBe('Allowed')
    // The proposal path carries the same checked plan.
    yield* acceptStaffing(journal, created, plan)
  })))))
