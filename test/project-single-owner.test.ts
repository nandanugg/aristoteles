// B48/B51: the project has one accountable owner, and nobody other than that owner can
// access it. Every owner-only move refuses a non-owner Human (and the actors its party does
// not admit); opening and staffing refuse a second or non-owner Human; the page locks the
// Human entry to the owner and hides owner coordination while the owner reviews as a Human.
import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit, type AuthenticatedActor } from '../core/actions/project.ts'
import { recordTaskCommands, taskBrief } from '../core/actions/task.ts'
import { observeSession, startChild } from '../core/actions/staff-session.ts'
import { readyProject, startWork } from '../src/store/project-activation.probe.ts'
import { activateTasks, artifactQuote, promptDirection, reviewAs, send } from '../src/store/task.probe.ts'
import { acceptStaffing, proposeSettings, proposeStaffing, settingsValue } from '../src/store/proposal.probe.ts'
import {
  create, host, open, owner, pipeline, role, session, staff, subscription, withJournal, ownerInput,
} from '../src/store/project.probe.ts'
import {
  answerYaml, cliQuestion, ownerAuthority, questionKey, staffAuthorityOf,
} from '../src/store/question.probe.ts'
import { humanStaffingName, humanKindAllowed } from '../adapters/web/app/project-staffing.ts'
import { humanReviewFor, ownerCoordinates } from '../adapters/web/app/task.ts'
import {
  AiStaff, HumanMember, Markdown, Name, ProposalKey, Rationale, RelayedActKey, StaffKey, TaskKey,
  boundHostSession, taskPromptCriteria, validateOpening, validateStaffing,
  type Of, type Project, type StaffingPlan as StaffingPlanValue,
} from '../core/schema/project.ts'
import type { Journal } from '../core/services/project.ts'

const maker = role('maker')
const hostStaff = Schema.decodeUnknownSync(AiStaff)({ ...staff, roles: [host.key, pipeline.key], subagents: 2 })
const ownerHuman = Schema.decodeUnknownSync(HumanMember)({
  _tag: 'Human', key: 'staff:owner', name: owner.name, roles: [maker.key],
})
const otherHuman = Schema.decodeUnknownSync(HumanMember)({
  _tag: 'Human', key: 'staff:other', name: 'Other', roles: [maker.key],
})
type StaffEntry = StaffingPlanValue['staff'] extends ReadonlyMap<infer K, infer V> ? readonly [K, V] : never
const planWith = (member: HumanMember): StaffingPlanValue => ({
  staff: new Map<StaffEntry[0], StaffEntry[1]>([[hostStaff.key, hostStaff], [member.key, member]]),
  subscriptions: new Map([[subscription.key, subscription]]),
})

const other = (name = 'Other'): AuthenticatedActor =>
  ({ _tag: 'Human', actor: { _tag: 'Human' }, name: Name.make(name) })
const as = (actor: AuthenticatedActor) =>
  Effect.provideService(Authority, { actor: Effect.succeed(actor) })
const hostIn = (project: Project): AuthenticatedActor => {
  const live = boundHostSession(project)
  if (!live) throw new Error('Missing the host session')
  return { _tag: 'Host', session: live }
}
const code = (result: Result.Result<unknown, { readonly code: string }>): string =>
  Result.isFailure(result) ? result.failure.code : 'Allowed'

// Open a project with the owner serving a Human workflow role and activate its host.
const ownerProject = (journal: Journal) => Effect.gen(function* () {
  const created = (yield* create(journal, [maker])).state
  const staffed = yield* acceptStaffing(journal, created, planWith(ownerHuman))
  return yield* activateTasks(journal, staffed, promptDirection)
})

test('a proposal coordination move belongs to the owner', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = (yield* create(journal)).state
    let project = yield* activateTasks(journal, opened, promptDirection)
    let round = 0
    for (const [move, input] of [
      ['accept', {}], ['sendBack', { why: Rationale.make('Again.') }], ['remove', {}],
    ] as const) {
      round += 1
      const proposed = yield* proposeSettings(journal, project, settingsValue(round + 1, 8),
        ProposalKey.make('proposal:owner-' + move))
      project = proposed.state
      const moveInput = { read: project.read, line: 'Proposal' as const, key: proposed.key, move, input }
      for (const actor of [other(), staffAuthorityOf(session), hostIn(project)])
        expect(code(yield* Effect.result(submit(journal, moveInput).pipe(as(actor))))).toBe('WrongActor')
      project = (yield* submit(journal, moveInput).pipe(as(ownerAuthority))).state
    }
  })))))

test('activation next belongs to the owner', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const f = yield* readyProject(path)
    const moveInput = { read: f.project.read, line: 'Project' as const, move: 'next' as const,
      input: { files: f.files, targets: [] } }
    for (const actor of [other(), staffAuthorityOf(session), { _tag: 'Host' as const, session }])
      expect(code(yield* Effect.result(submit(f.journal, moveInput).pipe(as(actor))))).toBe('WrongActor')
    const approved = yield* ownerInput(f.journal, moveInput)
    expect(approved.state.phase._tag).toBe('Activating')
  })))))

test('start and end belong to the owner', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* ownerProject(journal)
    for (const actor of [other(), staffAuthorityOf(session), hostIn(project)])
      expect(code(yield* Effect.result(submit(journal,
        { read: project.read, line: 'Project', move: 'start', input: {} }).pipe(as(actor))))).toBe('WrongActor')
    let started = (yield* startWork(journal, project)).state
    for (const actor of [other(), staffAuthorityOf(session), hostIn(started)])
      expect(code(yield* Effect.result(submit(journal,
        { read: started.read, line: 'Project', move: 'end', input: {} }).pipe(as(actor))))).toBe('WrongActor')
    for (const item of [...started.sessions.values()])
      if (item._tag !== 'Ended') started = (yield* observeSession(journal, started, item.key, 'Ended')).state
    const ended = yield* ownerInput(journal, { read: started.read, line: 'Project', move: 'end', input: {} })
    expect(ended.state.phase._tag).toBe('Ended')
  })))))

test('a wide relay decision belongs to the owner', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* ownerProject(journal)
    const relay = (key: Of<typeof RelayedActKey>) => submit(journal, { read: project.read, line: 'Act', key,
      move: 'relay', input: { words: Markdown.make('End the work.'), target: { _tag: 'End' } } }).pipe(as(hostIn(project)))
    let key = RelayedActKey.make('act:decline')
    project = (yield* relay(key)).state
    for (const actor of [other(), staffAuthorityOf(session), hostIn(project)])
      expect(code(yield* Effect.result(submit(journal, { read: project.read, line: 'Act', key, move: 'decline',
        input: { why: Rationale.make('Not now.') } }).pipe(as(actor))))).toBe('WrongActor')
    project = (yield* submit(journal, { read: project.read, line: 'Act', key, move: 'decline',
      input: { why: Rationale.make('Not now.') } }).pipe(as(ownerAuthority))).state
    key = RelayedActKey.make('act:accept')
    project = (yield* relay(key)).state
    for (const actor of [other(), staffAuthorityOf(session), hostIn(project)])
      expect(code(yield* Effect.result(submit(journal, { read: project.read, line: 'Act', key, move: 'accept',
        input: {} }).pipe(as(actor))))).toBe('WrongActor')
    for (const item of [...project.sessions.values()])
      if (item._tag !== 'Ended') project = (yield* observeSession(journal, project, item.key, 'Ended')).state
    project = (yield* submit(journal, { read: project.read, line: 'Act', key, move: 'accept',
      input: {} }).pipe(as(ownerAuthority))).state
    expect(project.phase._tag).toBe('Ended')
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
      attempt: 1, summary: 'Result',
      files: [{ path: 'artifact', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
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
    for (const actor of [other(), staffAuthorityOf(session), hostIn(project)])
      expect(code(yield* Effect.result(submit(journal, { read: project.read, line: 'Task', key, move: 'takeAsIs',
        input: { why: Rationale.make('Enough.') } }).pipe(as(actor))))).toBe('WrongActor')
    project = (yield* submit(journal, { read: project.read, line: 'Task', key, move: 'takeAsIs',
      input: { why: Rationale.make('Enough.') } }).pipe(as(ownerAuthority))).state
    const dropKey = TaskKey.make('task:owner-drop')
    project = (yield* send(journal, project.read, dropKey, host, pipeline)).state
    // The sender may drop its own task; a Human who is not the owner may not.
    expect(code(yield* Effect.result(submit(journal, { read: project.read, line: 'Task', key: dropKey, move: 'drop',
      input: { why: Rationale.make('Stop.'), found: { _tag: 'None' } } }).pipe(as(other()))))).toBe('WrongActor')
    project = (yield* submit(journal, { read: project.read, line: 'Task', key: dropKey, move: 'drop',
      input: { why: Rationale.make('Stop.'), found: { _tag: 'None' } } }).pipe(as(ownerAuthority))).state
    expect(project.tasks.get(dropKey)?.phase._tag).toBe('Dropped')
  })))))

test('a question to the owner is answered by the owner, and the brief is the owner’s as a human', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* ownerProject(journal)
    project = (yield* startWork(journal, project)).state
    const key = TaskKey.make('task:brief')
    project = (yield* send(journal, project.read, key, host, pipeline)).state
    expect(code(yield* Effect.result(taskBrief(journal, key).pipe(as(other()))))).toBe('WrongActor')
    yield* taskBrief(journal, key).pipe(as(ownerAuthority))
    yield* taskBrief(journal, key).pipe(as(hostIn(project)))
    yield* taskBrief(journal, key).pipe(as(staffAuthorityOf(session)))
    const asked = yield* cliQuestion(journal, ownerAuthority, 'question', 'owner', project.read,
      Bun.YAML.stringify({ key: questionKey, owner: { _tag: 'Project' }, text: 'What now?',
        expects: { _tag: 'ShortAnswer' } }))
    for (const actor of [other(), staffAuthorityOf(session), hostIn(asked.state)])
      expect(code(yield* Effect.result(cliQuestion(journal, actor, 'answer', `project/${questionKey}`,
        asked.state.read, answerYaml('Wait.'))))).toBe('WrongActor')
    yield* cliQuestion(journal, ownerAuthority, 'answer', `project/${questionKey}`, asked.state.read, answerYaml('Wait.'))
  })))))

test('opening and staffing admit only the owner as the Human', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = (yield* create(journal, [maker])).state
    expect(code(validateOpening(created.roles, planWith(otherHuman)))).toBe('InvalidInput')
    // The opening admits only the initial AI staff, even the owner joins by staffing.
    expect(code(validateOpening(created.roles, planWith(ownerHuman)))).toBe('InvalidInput')
    // Project.open takes AI staff only, so a Human is refused by the checked input.
    const openInput = { read: 0, line: 'Project', move: 'open', input: {
      owner, roles: [...created.roles.values()], staff: otherHuman, subscription,
    } }
    expect(code(yield* Effect.result(submit(journal, openInput).pipe(as(ownerAuthority))))).toBe('InvalidInput')
    for (const move of ['open', 'submit', 'accept'] as const)
      expect(code(validateStaffing(created, planWith(otherHuman), move))).toBe('InvalidInput')
    for (const move of ['open', 'submit', 'accept'] as const)
      expect(code(validateStaffing(created, planWith(ownerHuman), move))).toBe('Allowed')
    // The proposal path refuses the same plan when it opens.
    const staffed = yield* acceptStaffing(journal, created, planWith(ownerHuman))
    expect(code(yield* Effect.result(proposeStaffing(journal, staffed, planWith(otherHuman),
      ProposalKey.make('proposal:staffing-other'))))).toBe('InvalidInput')
  })))))

test('the page locks the Human entry to the owner and hides coordination during a Human review', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* ownerProject(journal)
    expect(humanStaffingName(project)).toBe(project.owner.name)
    const keys = [StaffKey.make('staff:one'), StaffKey.make('staff:two')]
    const kinds = new Map([[keys[0]!, 'Human' as const], [keys[1]!, 'Staff' as const]])
    const kindOf = (key: Of<typeof StaffKey>) => kinds.get(key) ?? 'Staff'
    expect(humanKindAllowed(keys, kindOf, keys[0]!)).toBe(true)
    expect(humanKindAllowed(keys, kindOf, keys[1]!)).toBe(false)
    // A Human-served stage hides the owner's coordination controls from the owner.
    let state = (yield* startWork(journal, project)).state
    const key = TaskKey.make('task:human-review')
    state = (yield* send(journal, state.read, key, host, maker)).state
    state = (yield* submit(journal, { read: state.read, line: 'Task', key, move: 'next', input: {} })
      .pipe(as(staffAuthorityOf(session)))).state
    state = (yield* submit(journal, { read: state.read, line: 'Task', key, move: 'next', input: {
      attempt: 1, summary: 'Result',
      files: [{ path: 'artifact', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } }).pipe(as(staffAuthorityOf(session)))).state
    state = (yield* recordTaskCommands(journal, key, state.read, [])).state
    const task = state.tasks.get(key)!
    expect(task.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Waiting' } })
    expect(humanReviewFor(state, task)).toBeDefined()
    expect(ownerCoordinates(state, task)).toBe(false)
  })))))
