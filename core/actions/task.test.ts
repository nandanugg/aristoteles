import { expect, test } from 'bun:test'
import { sessionUpdates } from '../derived/project/session-read.ts'
import { projectIntroductionWords, sessionUpdateWords } from '../../adapters/words/project.ts'
import { acceptedDirections } from '../derived/project/next-step.ts'
import { recheckUnaffected } from '../derived/project/guidance-changes.ts'
import { Database } from 'bun:sqlite'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Deferred, Effect, Fiber, Result, Schema } from 'effect'
import { projectBriefCommand, projectReportCommand, projectSendCommand } from '../../adapters/cli/commands/project.ts'
import { taskReviewWaitText } from '../../adapters/cli/project.ts'
import { liveTaskCommands } from '../../adapters/live/task-commands.ts'
import { projectSubmission } from '../../adapters/web/project.ts'
import { agree, readyActivation } from '../../src/store/project-activation.probe.ts'
import { pipeline, create, host, open, ownerInput, session, staffInput, startFixtureSession, startSession, withJournal } from '../../src/store/project.probe.ts'
import { cliProposal, direction, evidence, majorRisk, minorRisk, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { ownerAuthority, staffAuthorityOf } from '../../src/store/question.probe.ts'
import { acceptDirection, activateTasks, artifactQuote, boundHost, draftFor, promptDirection, resultInput, reviewAs, send, taskKey, taskLine, toWorking } from '../../src/store/task.probe.ts'
import { runTaskCommands } from '../effects/project-commands.ts'
import { Artifact, ContextValue, ContractText, Direction, DirectionVersion, Label, Named, Brief, Name, PartOrder, ProposalKey, Rationale, ReadPosition, acceptedVersion, boundHostSession, promptCriteriaIn, responsibilityOf, staffedIn, StaffSessionKey, Summary, TaskKey, Words, taskPromptCriteria, taskReviewCriteria, taskReviewer, taskRole, taskStandards, type LiveSession, type Of, type Project, type Refusal } from '../schema/project.ts'
import { fold, historyOf, readPosition } from '../state/project.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import { Authority, submit, type AuthenticatedActor } from './project.ts'
import { assignProposalReview } from './proposal.ts'
import { observeSession, readOpenProject, readProjectWithHistory, startChild } from './staff-session.ts'
import { recordTaskCommands, sendTask } from './task.ts'

const auth = (actor: AuthenticatedActor) => Effect.provideService(Authority, { actor: Effect.succeed(actor) })
const refused = (code: string) => ({ _tag: 'Failure', failure: { code } })
const hostAuth = { _tag: 'Host', session } as const
const sendDraft = (journal: Parameters<typeof projectSendCommand>[0], project: Parameters<typeof draftFor>[0], draft = draftFor(project)) =>
  projectSendCommand(journal, project.read, Bun.YAML.stringify(draft)).pipe(auth(hostAuth))
const withCommand = (text: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...direction, standards: direction.standards.map((standard) => ({
    ...standard, rules: standard.rules.map((rule) => ({ ...rule, verification: { _tag: 'Command', text } })),
  })),
})
const body = (input: unknown) => new Request('http://localhost/submissions', {
  method: 'POST', body: JSON.stringify(input),
})

test('the host sends a checked brief once activation starts work and its basis stays pinned', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    const started = yield* activateTasks(journal, created.state)
    const draft = draftFor(started)
    expect(yield* Effect.result(projectSendCommand(journal, started.read, Bun.YAML.stringify(draft)).pipe(auth(ownerAuthority))))
      .toMatchObject(refused('WrongActor'))
    expect(yield* Effect.result(projectSendCommand(journal, started.read, Bun.YAML.stringify(draft)).pipe(auth({
      ...hostAuth, session: { ...session, key: StaffSessionKey.make('session:previous-host') },
    })))).toMatchObject(refused('RetiredSession'))
    expect(yield* Effect.result(sendDraft(journal, started, { ...draft, stage: Name.make('Missing stage') })))
      .toMatchObject(refused('InvalidInput'))
    const sent = yield* sendDraft(journal, started)
    expect(sent.event).toMatchObject({ line: 'Task', key: draft.key, from: null, move: 'open' })
    expect(sent.event.input).not.toHaveProperty('stages')
    expect(sent.event.input).not.toHaveProperty('attachments')
    expect(sent.event.input).toMatchObject({ _tag: 'Brief', stage: draft.stage })
    const task = sent.state.tasks.get(draft.key)!
    expect(task.direction.number).toBe(draft.direction.number)
    expect(task).not.toHaveProperty('stages')
    expect(task).not.toHaveProperty('attachments')
    expect(task).not.toHaveProperty('omitted')
    expect(taskRole(task)).toBe(host.key)
    expect(task.responsibility).toMatchObject({ number: host.responsibility.number, value: host.responsibility.value })
    expect(taskReviewer(task)).toBe(pipeline.key)
    expect(task.reviewerResponsibility).toMatchObject({ number: pipeline.responsibility.number, value: pipeline.responsibility.value })
    const line = { line: 'Proposal', key: ProposalKey.make('proposal:new-worker-responsibility') } as const
    const value = { _tag: 'Role', change: { _tag: 'Edited', role: host.key, icon: host.icon, ...host.responsibility.value,
      summary: Summary.make({ lead: Words.make('A newer role summary'), points: [Words.make('The role describes its output.')] }) } }
    const change = yield* cliProposal(journal, sent.state, { ...line, move: 'open', input: { subject: { _tag: 'Onboarding' }, value, previous: { _tag: 'None' } } })
    const submitted = yield* cliProposal(journal, change.state, { ...line, move: 'submit', input: { value } })
    const edits = submitted.state.proposals.get(line.key)!
    const reviewHost = submitted.state.sessions.get(boundHost)
    if (reviewHost?._tag !== 'Live') throw new Error('Expected a live host reviewer')
    const assigned = yield* assignProposalReview(journal, edits, reviewHost, submitted.state.read)
    const reviewed = yield* cliProposal(journal, assigned.state, {
      ...line, move: 'review', input: { findings: evidence('Holds', 'Edited'), risk: majorRisk() },
    }, { _tag: 'Review', ...line, session: reviewHost, queuedIn: edits.changedIn })
    const edited = yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })
    expect(responsibilityOf(edited.state, host.key)?.value.summary).toEqual(value.change.summary)
    expect(edited.state.tasks.get(draft.key)?.responsibility).toMatchObject({ number: host.responsibility.number, value: host.responsibility.value })
    const revised = yield* acceptDirection(journal, edited.state, {
      ...task.direction.value,
      stages: task.direction.value.stages.map((stage) => stage.name === task.stage
        ? { ...stage, brief: Brief.make('A changed assignment.') } : stage) as unknown as typeof task.direction.value.stages,
    }, task.direction)
    const events = yield* journal.eventsAfter(sent.state.read)
    const updates = sessionUpdates(revised, reviewHost, events, sent.state.read)
    const accepted = updates.filter((event) => event.line === 'Proposal' && event.move === 'accept' ||
      event.line === 'Project' && event.move === 'apply')
    expect(accepted.map(({ number }) => ReadPosition.make(number))).toEqual([edited.state.read, revised.read])
    const updateWords = accepted.map((event) => sessionUpdateWords(revised, reviewHost, event)).join('\n')
    expect(updateWords).toContain('Applied responsibility for host')
    expect(updateWords).toContain(host.responsibility.value.introduction)
    expect(updateWords).toContain('- ' + host.responsibility.value.duties[0])
    expect(updateWords).toContain('A changed assignment.')
    expect(updateWords).toContain('A direction with a scoped rule.')
    expect(updateWords).not.toContain('A newer role summary')
    expect(updateWords).not.toContain('- The role describes its output.')
    expect(updateWords).not.toContain('Show the evidence for every result.')
    expect(sessionUpdates(edited.state, reviewHost, events, edited.state.read)).toEqual([])
    expect(revised.tasks.get(draft.key)).toEqual(task)
    const directions = acceptedDirections(revised, journalGuidance(journal).snapshot())
    expect(directions.map(({ number }) => number)).not.toContain(task.direction.number)
    expect(directions.flatMap(({ value }) => value.stages.map(({ brief }) => brief))).toContain(Brief.make('A changed assignment.'))
    expect(yield* Effect.result(sendDraft(journal, revised, { ...draft, key: TaskKey.make('task:new') })))
      .toMatchObject(refused('Stale'))
    const before = yield* readOpenProject(journal)
    const words = yield* projectBriefCommand(journal, taskKey).pipe(auth(hostAuth))
    expect(words).toContain('Phase: Sent')
    expect(words).not.toContain('A changed assignment.')
    expect((yield* readOpenProject(journal)).read).toBe(before.read)
  }))),
))

test('after activation starts work the host sends a task with no further owner step', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state)
    expect(started.phase._tag).toBe('Started')
    expect(boundHostSession(started)?.key).toBe(boundHost)
    const sent = yield* send(journal, started.read)
    expect(sent.state.tasks.get(taskKey)?.phase._tag).toBe('Sent')
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    expect(events.some((event) => event.line === 'Project' && String(event.move) === 'start')).toBe(false)
    expect(events.at(-1)).toMatchObject({ line: 'Task', key: taskKey, from: null, move: 'open' })
  }))),
))

test('task open refuses an unknown stage and stores the sender’s chosen reviewer', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state)
    const draft = draftFor(started)
    expect(yield* Effect.result(sendDraft(journal, started, { ...draft, stage: Name.make('Missing') })))
      .toMatchObject(refused('InvalidInput'))
    const sent = yield* sendDraft(journal, started, draft)
    const task = sent.state.tasks.get(draft.key)!
    expect(task.stage).toBe(draft.stage)
    expect(task).not.toHaveProperty('role')
    expect(task.reviewer).toBe(pipeline.key)
    expect(taskRole(task)).toBe(host.key)
    expect(taskReviewer(task)).toBe(pipeline.key)
  }))),
))

test('the sender chooses a task’s reviewer, including self-review', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state)
    const draft = draftFor(started)
    const self = { ...draft, key: TaskKey.make('task:self-review'), reviewer: host.key }
    const sent = yield* sendDraft(journal, started, self)
    const task = sent.state.tasks.get(self.key)!
    expect(task.reviewer).toBe(host.key)
    expect(taskReviewer(task)).toBe(host.key)
    expect(task.reviewerResponsibility).toMatchObject({ number: host.responsibility.number, value: host.responsibility.value })
  }))),
))

test('staff output carries staff text and no owner summary lead', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    const started = yield* activateTasks(journal, created.state)
    const sent = yield* sendDraft(journal, started)
    const task = sent.state.tasks.get(taskKey)!
    const line = { line: 'Proposal', key: ProposalKey.make('proposal:staff-output-responsibility') } as const
    const value = { _tag: 'Role', change: { _tag: 'Edited', role: host.key, icon: host.icon, ...host.responsibility.value,
      summary: Summary.make({ lead: Words.make('Responsibility owner lead.'), points: [Words.make('Responsibility owner point.')] }),
      introduction: 'Responsibility staff introduction',
      duties: ['Responsibility staff duty'] } }
    const change = yield* cliProposal(journal, sent.state, { ...line, move: 'open', input: { subject: { _tag: 'Onboarding' }, value, previous: { _tag: 'None' } } })
    const submitted = yield* cliProposal(journal, change.state, { ...line, move: 'submit', input: { value } })
    const edits = submitted.state.proposals.get(line.key)!
    const reviewHost = submitted.state.sessions.get(boundHost)
    if (reviewHost?._tag !== 'Live') throw new Error('Expected a live host reviewer')
    const assigned = yield* assignProposalReview(journal, edits, reviewHost, submitted.state.read)
    const reviewed = yield* cliProposal(journal, assigned.state, {
      ...line, move: 'review', input: { findings: evidence('Holds', 'Edited'), risk: majorRisk() },
    }, { _tag: 'Review', ...line, session: reviewHost, queuedIn: edits.changedIn })
    const edited = yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })
    const staffDirection = Schema.decodeUnknownSync(Direction)({
      ...direction,
      summary: { lead: 'Direction owner lead.', points: ['Direction owner point.'] },
      brief: 'Direction staff brief.',
      standards: [{ ...direction.standards[0],
        summary: { lead: 'Standard owner lead.', points: ['Standard owner point.'] },
        brief: 'Standard staff brief.' }],
      stages: direction.stages.map((stage, index) => index === 0 ? { ...stage, brief: 'Stage staff content.' } : stage),
    })
    const revised = yield* acceptDirection(journal, edited.state, staffDirection, task.direction)
    const live = revised.sessions.get(boundHost)
    if (live?._tag !== 'Live') throw new Error('Expected a live host session')
    const intro = String(projectIntroductionWords(revised, journalGuidance(journal).snapshot(), live, revised.read))
    expect(intro).toContain('Role host')
    expect(intro).toContain('Responsibility staff introduction')
    expect(intro).toContain('- Responsibility staff duty')
    expect(intro).toContain('Accepted direction ' + staffDirection.name)
    expect(intro).toContain('Direction staff brief.')
    expect(intro).toContain('Stage staff content.')
    expect(intro).toContain('Standard staff brief.')
    expect(intro).not.toContain('Responsibility owner lead.')
    expect(intro).not.toContain('- Responsibility owner point.')
    expect(intro).not.toContain('Direction owner lead.')
    expect(intro).not.toContain('Standard owner lead.')
    expect(intro).not.toContain('Standard owner point.')
    const events = yield* journal.eventsAfter(sent.state.read)
    const accepted = sessionUpdates(revised, reviewHost, events, sent.state.read).filter((event) =>
      event.line === 'Proposal' && event.move === 'accept' || event.line === 'Project' && event.move === 'apply')
    const updateWords = accepted.map((event) => sessionUpdateWords(revised, reviewHost, event)).join('\n')
    expect(updateWords).toContain('Responsibility staff introduction')
    expect(updateWords).toContain('- Responsibility staff duty')
    expect(updateWords).toContain('Direction staff brief.')
    expect(updateWords).toContain('Stage staff content.')
    expect(updateWords).not.toContain('Responsibility owner lead.')
    expect(updateWords).not.toContain('Responsibility owner point.')
    expect(updateWords).not.toContain('Direction owner lead.')
    expect(updateWords).not.toContain('Direction owner point.')
    expect(updateWords).not.toContain('Standard owner lead.')
    expect(updateWords).not.toContain('Standard owner point.')
  }))),
))

test('a Standard scopes by the task role and context facts', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const scoped = Schema.decodeUnknownSync(Direction)({
      ...direction,
      ...stagesAndRelations(direction, [
        { name: 'Write', role: host.key },
        { name: 'Pipeline work', role: pipeline.key, reviewer: pipeline.key },
      ]),
      labels: ['Audience'],
      standards: [
        { ...direction.standards[0], name: 'Public host', scope: { _tag: 'Where', role: { _tag: 'Role', key: host.key }, labels: [{ name: 'Audience', value: 'Public' }] }, rules: [] },
        { ...direction.standards[0], name: 'Pipeline check', scope: { _tag: 'Where', role: { _tag: 'Role', key: pipeline.key }, labels: [] }, rules: [] },
        { ...direction.standards[0], name: 'Internal work', scope: { _tag: 'Where', role: { _tag: 'Anyone' }, labels: [{ name: 'Audience', value: 'Internal' }] }, rules: [] },
        { ...direction.standards[0], name: 'Everywhere', scope: { _tag: 'Everywhere' }, rules: [] },
      ],
    })
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state, scoped)
    const hostKey = TaskKey.make('task:scoped-host')
    const pipelineKey = TaskKey.make('task:scoped-pipeline')
    const hostDraft = draftFor(started, hostKey)
    const pipelineDraft = draftFor(started, pipelineKey, pipeline, pipeline)
    const names = (project: Project, key: typeof TaskKey.Type) =>
      taskStandards(project.tasks.get(key)!).map(({ name }) => String(name))
    const hostTask = yield* sendDraft(journal, started, { ...hostDraft, labels: [
      Schema.decodeUnknownSync(Label)({ name: 'Audience', value: 'Public' }),
    ] })
    expect(names(hostTask.state, hostKey)).toEqual(['Public host', 'Everywhere'])
    const pipelineTask = yield* sendDraft(journal, hostTask.state, pipelineDraft)
    expect(names(pipelineTask.state, pipelineKey)).toEqual(['Pipeline check', 'Everywhere'])
  }))),
))

test('a task fact must be declared by its pinned direction', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const declared = Schema.decodeUnknownSync(Direction)({
      ...direction,
      labels: ['Audience'],
      artifacts: [{ name: 'Report', brief: 'The published report', access: 'Write', count: 'One' }],
    })
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state, declared)
    const live = yield* startFixtureSession(journal, started)
    const undeclared = draftFor(live.state, TaskKey.make('task:undeclared'))
    expect(yield* Effect.result(sendDraft(journal, live.state, { ...undeclared, labels: [
      Schema.decodeUnknownSync(Label)({ name: 'Region', value: 'EU' }),
    ] }))).toMatchObject(refused('InvalidInput'))
    const accepted = draftFor(live.state)
    const sent = yield* sendDraft(journal, live.state, { ...accepted, labels: [
      Schema.decodeUnknownSync(Label)({ name: 'Audience', value: 'Public' }),
    ] })
    expect(sent.state.tasks.get(accepted.key)?.labels.map(({ name, value }) => [String(name), String(value)]))
      .toEqual([['Audience', 'Public']])
    const artifact = draftFor(sent.state, TaskKey.make('task:artifact'))
    const named = yield* sendDraft(journal, sent.state, { ...artifact, artifact: Schema.decodeUnknownSync(Named)({
      _tag: 'Named', name: 'Report', instance: 'published.md',
    }) })
    expect(named.state.tasks.get(artifact.key)?.artifact).toMatchObject({ _tag: 'Named', name: 'Report', instance: 'published.md' })
  }))),
))

test('HTTP refuses an undeclared task fact at the fold, not only at the CLI', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const declared = Schema.decodeUnknownSync(Direction)({
      ...direction,
      labels: ['Audience'],
      artifacts: [{ name: 'Report', brief: 'The published report', access: 'Write', count: 'One' }],
    })
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state, declared)
    const live = yield* startFixtureSession(journal, started)
    const draft = draftFor(live.state)
    const response = yield* projectSubmission(journal, body({
      read: live.state.read, line: 'Task', key: draft.key, move: 'open',
      input: { ...draft, _tag: 'Brief', labels: [
        Schema.decodeUnknownSync(Label)({ name: 'Region', value: 'EU' }),
      ] },
    })).pipe(auth(hostAuth))
    expect(response.status).toBe(400)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({ code: 'InvalidInput' })
    expect((yield* readOpenProject(journal)).tasks.size).toBe(0)
  }))),
))

test('a write result names an approved Write artifact and cites it', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const declared = Schema.decodeUnknownSync(Direction)({
      ...direction,
      labels: ['Audience'],
      artifacts: [
        { name: 'Report', brief: 'The published report', access: 'Write', count: 'One' },
        { name: 'Source', brief: 'The source read', access: 'Read', count: 'Many' },
        { name: 'Draft', brief: 'An unapproved draft', access: 'Write', count: 'One' },
      ],
    })
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state, declared,
      [Name.make('Report'), Name.make('Source')])
    yield* startFixtureSession(journal, started)
    const named = (name: string) =>
      Schema.decodeUnknownSync(Named)({ _tag: 'Named', name, instance: 'the artifact' })
    const send = (key: typeof TaskKey.Type, names: readonly string[]) => Effect.gen(function* () {
      const project = yield* readOpenProject(journal)
      return yield* sendDraft(journal, project, {
        ...draftFor(project, key), artifact: names[0] === undefined ? { _tag: 'None' } : named(names[0]),
      })
    })
    const begin = (key: typeof TaskKey.Type, read: typeof started.read) =>
      staffInput(journal, { read, line: 'Task', key, move: 'next', input: {} })
    const report = (key: typeof TaskKey.Type, read: typeof started.read, input: unknown) =>
      projectReportCommand(journal, key, read, Bun.YAML.stringify(input)).pipe(auth(staffAuthorityOf()))
    const files = [{ path: 'report.md', image: { _tag: 'Present' as const, contents: 'published\n' },
      changed: [{ first: 1, last: 1 }] }]
    const evidence = (artifact: string) => ({ _tag: 'Finished' as const, evidence: [{
      source: { _tag: 'Artifact' as const, name: artifact },
      observed: { _tag: 'Quote' as const, file: 'report.md', lines: { first: 1, last: 1 }, text: 'published' },
    }] })

    const write = TaskKey.make('task:approved-write')
    const sent = yield* send(write, ['Report'])
    const begun = yield* begin(write, sent.state.read)
    const reported = yield* report(write, begun.state.read, {
      attempt: 1, answer: 'Published', files, found: evidence('Report'),
    })
    expect(reported.state.tasks.get(write)?.phase._tag).toBe('ReadyToReview')

    const readOnly = TaskKey.make('task:read-artifact')
    const readSent = yield* send(readOnly, ['Source'])
    const readBegun = yield* begin(readOnly, readSent.state.read)
    const readFailure = yield* Effect.result(report(readOnly, readBegun.state.read, {
      attempt: 1, answer: 'Wrote a read artifact', files,
    }))
    expect(readFailure).toMatchObject(refused('InvalidInput'))
    expect(readFailure._tag === 'Failure' ? readFailure.failure.why : '').toContain('Source')

    const unapproved = TaskKey.make('task:unapproved-artifact')
    const unapprovedSent = yield* send(unapproved, ['Draft'])
    const unapprovedBegun = yield* begin(unapproved, unapprovedSent.state.read)
    expect(yield* Effect.result(report(unapproved, unapprovedBegun.state.read, {
      attempt: 1, answer: 'Wrote an unapproved artifact', files,
    }))).toMatchObject(refused('InvalidInput'))

    const unnamed = TaskKey.make('task:no-artifact')
    const unnamedSent = yield* send(unnamed, [])
    const unnamedBegun = yield* begin(unnamed, unnamedSent.state.read)
    expect(yield* Effect.result(report(unnamed, unnamedBegun.state.read, {
      attempt: 1, answer: 'Wrote no artifact', files,
    }))).toMatchObject(refused('InvalidInput'))

    const uncited = TaskKey.make('task:uncited-write')
    const uncitedSent = yield* send(uncited, ['Report'])
    const uncitedBegun = yield* begin(uncited, uncitedSent.state.read)
    const uncitedFailure = yield* Effect.result(report(uncited, uncitedBegun.state.read, {
      attempt: 1, answer: 'Wrote without a citation', files,
    }))
    expect(uncitedFailure).toMatchObject(refused('InvalidInput'))
    expect(uncitedFailure._tag === 'Failure' ? uncitedFailure.failure.why : '')
      .toContain('Cite artifact Report')

    const wrong = TaskKey.make('task:wrong-evidence')
    const wrongSent = yield* send(wrong, ['Report'])
    const wrongBegun = yield* begin(wrong, wrongSent.state.read)
    const wrongFailure = yield* Effect.result(report(wrong, wrongBegun.state.read, {
      attempt: 1, answer: 'Cited another artifact', files, found: evidence('Source'),
    }))
    expect(wrongFailure).toMatchObject(refused('InvalidInput'))
    expect(wrongFailure._tag === 'Failure' ? wrongFailure.failure.why : '')
      .toContain('Evidence cites artifact Source, but this task names Report.')
  }))),
))

test('competing starts admit one attempt and a whole-file report uses the checked public form', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const other = yield* open(path)
    const created = yield* create(journal)
    const started = yield* activateTasks(journal, created.state)
    const live = yield* startFixtureSession(journal, started)
    const sent = yield* send(journal, live.state.read)
    const begin = (run: typeof journal) => projectReportCommand(run, taskKey, sent.state.read, '{}')
      .pipe(auth(staffAuthorityOf()))
    const began = yield* Effect.all([Effect.result(begin(journal)), Effect.result(begin(other))], { concurrency: 'unbounded' })
    expect(began.filter(Result.isSuccess)).toHaveLength(1)
    expect(began.find(Result.isFailure)).toMatchObject(refused('Stale'))
    const project = yield* readOpenProject(other)
    expect(yield* Effect.result(staffInput(other, resultInput(project.read, 7, 2)))).toMatchObject(refused('Stale'))
    const contents = 'unchanged\nShe said "hello".\n'
    const work = { answer: 'Finished', attempt: 1,
      files: [{ path: 'notes.md', image: { _tag: 'Present', contents }, changed: [{ first: 2, last: 2 }] }] }
    const invalid = { ...work, files: [{ ...work.files[0], changed: [{ first: 2, last: 3 }] }] }
    expect(yield* Effect.result(projectReportCommand(other, taskKey, project.read, Bun.YAML.stringify(invalid))
      .pipe(auth(staffAuthorityOf())))).toMatchObject(refused('InvalidInput'))
    const recorded = yield* projectReportCommand(other, taskKey, project.read, Bun.YAML.stringify(work)).pipe(auth(staffAuthorityOf()))
    expect(recorded.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'ReadyToReview', result: { files: work.files } })
    expect(yield* projectBriefCommand(other, taskKey).pipe(auth(hostAuth))).toContain('Phase: ReadyToReview')
  }))),
))

test('a lost command append reuses the exact captured output from disk', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, withCommand("printf 'invoked\\n' >> call-count; printf 'quote: \"yes\"'; printf 'broken' >&2; exit 4"))
    const ready = yield* staffInput(journal, resultInput(working.state.read))
    const db = new Database(join(path, 'journal.db'))
    try {
      db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON project_event BEGIN SELECT RAISE(ABORT, 'lost write'); END")
      expect(yield* Effect.result(runTaskCommands(journal, taskLine.key, liveTaskCommands(directory)))).toMatchObject(refused('Unavailable'))
      expect((yield* readOpenProject(journal)).tasks.get(taskKey)?.phase._tag).toBe('ReadyToReview')
      db.exec('DROP TRIGGER interrupted')
      const reopened = yield* open(path)
      const reviewing = yield* runTaskCommands(reopened, taskLine.key, liveTaskCommands(directory))
      expect(reviewing.state.tasks.get(taskKey)?.phase).toMatchObject({
        _tag: 'Reviewing', outcomes: [{ _tag: 'Breaks', evidence: {
          source: { _tag: 'None' }, observed: { exit: 4, stdout: 'quote: "yes"', stderr: 'broken' },
        } }],
      })
      expect(yield* journal.eventsAfter(ready.state.read)).toHaveLength(1)
      expect(readFileSync(join(directory, 'call-count'), 'utf8')).toBe('invoked\n')
    } finally { db.close() }
  }))),
))

// B20: a review command whose reply was lost is simply run again. It is never shown as
// unconfirmed and there is no separate recovery entry.
test('a review command whose reply was lost is simply run again', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, withCommand("printf 'observed\\n' >> rerun-count"))
    const ready = yield* staffInput(journal, resultInput(working.state.read))
    const commands = liveTaskCommands(directory)
    const running = yield* Deferred.make<void>()
    // The command runs, but the reply never comes back to its caller.
    const fake = { ...commands, run: (command: Parameters<typeof commands.run>[0]) =>
      Effect.andThen(commands.run(command), Effect.andThen(Deferred.succeed(running, undefined), Effect.never)) }
    const fiber = yield* Effect.forkScoped(runTaskCommands(journal, taskLine.key, fake))
    yield* Deferred.await(running)
    // The runner died before its reply came back; the guard is released.
    yield* Fiber.interrupt(fiber)
    const contender = yield* runTaskCommands(journal, taskLine.key, commands)
    expect(contender.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing' })
    // Observe-only: the lost reply is recovered by running the command a second time.
    expect(readFileSync(join(directory, 'rerun-count'), 'utf8')).toBe('observed\nobserved\n')
    expect(yield* journal.eventsAfter(ready.state.read)).toHaveLength(1)
  }))),
))

test('HTTP records a result before running its pinned command and journals a success', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, withCommand('cat output'))
    const appended = yield* Deferred.make<void>()
    const run = () => runTaskCommands(journal, taskLine.key, liveTaskCommands(directory)).pipe(
      Effect.tap(() => Deferred.succeed(appended, undefined)),
    )
    const response = yield* projectSubmission(journal, body(resultInput(working.state.read)), undefined, undefined, run)
      .pipe(auth(staffAuthorityOf(session)))
    expect(response.status).toBe(200)
    expect(yield* Effect.promise(() => response.json())).toEqual({ events: [expect.objectContaining({ from: 'Working', move: 'next' })], guidance: expect.any(Array) })
    yield* Deferred.await(appended).pipe(Effect.timeout('5 seconds'))
    const project = yield* readOpenProject(journal)
    expect(project.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Reviewing', outcomes: [{ _tag: 'Holds', evidence: {
        source: { _tag: 'None' }, observed: { exit: 0, stdout: '7' },
      } }],
    })
    expect(yield* Effect.result(ownerInput(journal, { read: project.read, line: 'Project', move: 'start', input: {} }))).toMatchObject(refused('InvalidInput'))
  }))),
))

test('the first authenticated send keeps the read basis from activation', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fixture = yield* readyActivation(path)
    const { journal, operations, credentials } = fixture
    yield* agree(journal, fixture.project, fixture.files)
    yield* operations.mark
    yield* operations.reserve(boundHost)
    yield* operations.spawn
    const nonce = fixture.nonces.get(boundHost)!
    const committed = yield* operations.acknowledge(boundHost, nonce)
    const savedPane = process.env.TMUX_PANE
    process.env.TMUX_PANE = '%' + Number.parseInt(boundHost.slice(8), 16)
    try {
      const credential = yield* credentials.collect(boundHost, nonce)
      const started = committed.state
      const sent = yield* projectSendCommand(journal, started.read, Bun.YAML.stringify(draftFor(started)))
        .pipe(Effect.provideService(Authority, { actor: credentials.authenticate(boundHost, credential) }))
      expect(sent.state.phase).toMatchObject({ _tag: 'Started', startedIn: started.read })
      expect(sent.state.tasks.get(taskKey)?.phase._tag).toBe('Sent')
      const working = yield* projectReportCommand(journal, taskKey, sent.state.read, '{}')
        .pipe(Effect.provideService(Authority, { actor: credentials.authenticate(boundHost, credential) }))
      expect(working.state.tasks.get(taskKey)?.phase).toMatchObject({
        _tag: 'Working', attempt: { actor: { key: boundHost } },
      })
      expect(yield* Effect.result(credentials.collect(boundHost, nonce))).toMatchObject(refused('RetiredSession'))
    } finally {
      if (savedPane === undefined) delete process.env.TMUX_PANE
      else process.env.TMUX_PANE = savedPane
    }
  }))),
))

test('a work result answers in one line and carries no owner summary', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const request = resultInput(working.state.read)
    const reported = yield* staffInput(journal, request)
    const phase = reported.state.tasks.get(taskKey)?.phase
    expect(phase).toMatchObject({ _tag: 'ReadyToReview', result: { _tag: 'Attempt', answer: 'Result' } })
    if (phase?._tag !== 'ReadyToReview' || phase.result._tag !== 'Attempt') throw new Error('Expected an attempt result')
    expect(phase.result).not.toHaveProperty('summary')
    const withSummary = { ...request, input: { ...(request.input as object), summary: 'Result' } }
    expect(yield* Effect.result(staffInput(journal, withSummary))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
  })))), 30_000)

const partOrderProject = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], ...stagesAndRelations(direction, [
      { name: 'Plan the change', role: direction.stages[0]!.role },
      { name: 'Make the change', role: direction.stages[0]!.role },
      { name: 'Check the result', role: direction.stages[0]!.role },
    ]),
  })
  const opened = yield* create(journal)
  return yield* activateTasks(journal, opened.state, selected)
})

const partitionPart = (key: string, order: Of<typeof PartOrder> = { _tag: 'Independent' }) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
  reviewer: 'role:pipeline', labels: [], artifact: { _tag: 'None' as const }, stage: 'Plan the change',
  order, why: 'This part fits one attempt.',
})

const openPartition = (journal: Journal, project: Project, ...parts: readonly ReturnType<typeof partitionPart>[]) => Effect.gen(function* () {
  const { key, ...draft } = draftFor(project)
  return (yield* ownerInput(journal, {
    line: 'Task', key, read: project.read, move: 'open',
    input: {
      _tag: 'Partition', ...draft,
      partition: { why: 'Separate the work by purpose.', reviewFit: 'The handoff can be reviewed in one pass.', parts },
    },
  })).state
})

const beginPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })

const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) => Effect.gen(function* () {
  const working = (yield* beginPart(journal, project, key)).state
  const reported = yield* staffInput(journal, { ...resultInput(working.read), key })
  const ready = yield* recordTaskCommands(journal, key, reported.state.read, [])
  const reviewer = yield* startChild(journal, ready.state, key, session, 'Review')
  const line = { line: 'Task', key } as const
  return (yield* submit(journal, { ...line, read: reviewer.state.read, move: 'review', input: { findings: { outcomes: [], notes: [] } } })
    .pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer.state, line)) }))).state
})

test('Submitting Task.next starts an Independent part to Working without a contract', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const base = yield* partOrderProject(journal)
    const partitioned = yield* openPartition(journal, base, partitionPart('independent-left'), partitionPart('independent-right'))
    const left = TaskKey.make('task:independent-left')
    const started = yield* beginPart(journal, partitioned, left)
    expect(started.state.tasks.get(left)?.phase._tag).toBe('Working')
  })))))

test('Submitting Task.next refuses a Serial Finished part with WrongMove while its predecessor is open', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const base = yield* partOrderProject(journal)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    const partitioned = yield* openPartition(journal, base,
      partitionPart('first'), partitionPart('second', { _tag: 'Serial', after: [first], needs: 'Finished' }),
    )
    expect(yield* Effect.result(beginPart(journal, partitioned, second))).toMatchObject(refused('WrongMove'))
  })))))

test('Submitting Task.next starts a Serial Finished part to Working after its predecessor is Done', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const base = yield* partOrderProject(journal)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    const partitioned = yield* openPartition(journal, base,
      partitionPart('first'), partitionPart('second', { _tag: 'Serial', after: [first], needs: 'Finished' }),
    )
    const done = yield* finishPart(journal, partitioned, first)
    const started = yield* beginPart(journal, done, second)
    expect(started.state.tasks.get(second)?.phase._tag).toBe('Working')
  })))))

test('Submitting Task.next refuses a Serial Result part with WrongMove while its predecessor is open', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const base = yield* partOrderProject(journal)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    const partitioned = yield* openPartition(journal, base,
      partitionPart('first'), partitionPart('second', { _tag: 'Serial', after: [first], needs: 'Result' }),
    )
    expect(yield* Effect.result(beginPart(journal, partitioned, second))).toMatchObject(refused('WrongMove'))
  })))))

test('Submitting Task.next starts a Serial Result part to Working after its predecessor is Done', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const base = yield* partOrderProject(journal)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    const partitioned = yield* openPartition(journal, base,
      partitionPart('first'), partitionPart('second', { _tag: 'Serial', after: [first], needs: 'Result' }),
    )
    const done = yield* finishPart(journal, partitioned, first)
    const started = yield* beginPart(journal, done, second)
    expect(started.state.tasks.get(second)?.phase._tag).toBe('Working')
  })))))

const artifactDef = (name: string, brief: string, access: 'Read' | 'Write', count: 'One' | 'Many') =>
  Schema.decodeUnknownSync(Artifact)({ name, brief, access, count })

const artifactDirection = (artifacts: readonly Of<typeof Artifact>[]) => Schema.decodeUnknownSync(Direction)({
  ...Schema.encodeSync(Direction)(direction),
  standards: [],
  artifacts: artifacts.map((item) => Schema.encodeSync(Artifact)(item)),
})

const latestAcceptedDirection = (project: Project): Of<typeof DirectionVersion> => {
  let found: Of<typeof DirectionVersion> | undefined
  let latest = 0
  for (const proposal of project.proposals.values()) {
    const version = acceptedVersion(proposal)
    if (version?.value._tag !== 'Direction') continue
    if (version.acceptedIn > latest) {
      latest = version.acceptedIn
      found = { number: version.number, value: version.value }
    }
  }
  if (!found) throw new Error('Missing an accepted direction')
  return found
}

const citingArtifact = (named: string) => ({
  ...artifactQuote, source: { _tag: 'Artifact' as const, name: Name.make(named) },
})

const openAndBeginNamedArtifact = (journal: Journal, project: Project, named: string) => Effect.gen(function* () {
  const key = TaskKey.make('task:artifact-' + named.toLowerCase())
  const { key: _key, ...base } = draftFor(project)
  yield* sendTask(journal, key, (yield* readOpenProject(journal)).read, {
    ...base, artifact: { _tag: 'Named' as const, name: Name.make(named), instance: ContextValue.make('shared') },
  }).pipe(auth(hostAuth))
  const started = yield* staffInput(journal, {
    read: (yield* readOpenProject(journal)).read, line: 'Task', key, move: 'next', input: {},
  })
  return { key, project: started.state }
})

const reportNamedArtifact = (journal: Journal, project: Project, key: Of<typeof TaskKey>, named: string) => {
  const report = { ...resultInput(project.read, 7, 1, 'Partly'), key }
  return staffInput(journal, {
    ...report,
    input: {
      ...(report.input as object),
      found: { _tag: 'Partly', evidence: [citingArtifact(named)] },
      files: [{ path: 'output', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    },
  } as never)
}

const prepareRemovedArtifactRecheck = (journal: Journal) => Effect.gen(function* () {
  const source = artifactDef('Source', 'The source read', 'Read', 'Many')
  const report = artifactDef('Report', 'The published report', 'Write', 'One')
  const ledger = artifactDef('Ledger', 'The ledger write', 'Write', 'One')
  const opened = yield* create(journal)
  const started = yield* activateTasks(journal, opened.state, artifactDirection([source, report, ledger]))
  const { key, project } = yield* openAndBeginNamedArtifact(journal, started, 'Report')
  const reported = (yield* reportNamedArtifact(journal, project, key, 'Report')).state
  const ready = (yield* recordTaskCommands(journal, key, reported.read, [])).state
  const live = [...ready.sessions.values()].find((held) => held._tag === 'Live')
  if (live?._tag !== 'Live') throw new Error('Missing live review session')
  const assigned = (yield* startChild(journal, ready, key, live, 'Review')).state
  const task = assigned.tasks.get(key)!
  const phase = task.phase
  if (phase._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Expected assigned review')
  const done = (yield* submit(journal, {
    read: assigned.read, line: 'Task', key, move: 'review',
    input: {
      findings: {
        outcomes: taskPromptCriteria(assigned, task).map((criterion) => ({
          _tag: 'Holds' as const, criterion, evidence: citingArtifact('Report'),
        })),
        notes: [],
      },
    },
  }).pipe(auth({ _tag: 'Review', line: 'Task', key, session: live, queuedIn: phase.assignment.queuedIn }))).state
  const removed = yield* acceptDirection(journal, done, artifactDirection([source, ledger]), latestAcceptedDirection(done))
  const recheckLive = [...removed.sessions.values()].find((held) => held._tag === 'Live')
  if (recheckLive?._tag !== 'Live') throw new Error('Missing live recheck session')
  const recheckAssigned = (yield* startChild(journal, removed, key, recheckLive, 'Review')).state
  return { key, project: recheckAssigned, live: recheckLive }
})

const breakRemovedArtifactRecheck = (journal: Journal) => Effect.gen(function* () {
  const { key, project, live } = yield* prepareRemovedArtifactRecheck(journal)
  const task = project.tasks.get(key)!
  const phase = task.phase
  if (phase._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Expected assigned recheck')
  const broken = (yield* submit(journal, {
    read: project.read, line: 'Task', key, move: 'review',
    input: {
      findings: {
        outcomes: taskPromptCriteria(project, task).map((criterion) => ({
          _tag: 'Breaks' as const, criterion, evidence: artifactQuote,
        })),
        notes: [],
      },
    },
  }).pipe(auth({ _tag: 'Review', line: 'Task', key, session: live, queuedIn: phase.assignment.queuedIn }))).state
  return { key, project: broken }
})

test('Reporting a write task naming an artifact added by an accepted direction transitions it to ReadyToReview', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const source = artifactDef('Source', 'The source read', 'Read', 'Many')
    const report = artifactDef('Report', 'The published report', 'Write', 'One')
    const ledger = artifactDef('Ledger', 'The ledger write', 'Write', 'One')
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state, artifactDirection([source, report]))
    const accepted = yield* acceptDirection(
      journal, started, artifactDirection([source, report, ledger]), latestAcceptedDirection(started),
    )
    const { key, project } = yield* openAndBeginNamedArtifact(journal, accepted, 'Ledger')
    const reported = yield* reportNamedArtifact(journal, project, key, 'Ledger')
    expect(reported.state.tasks.get(key)?.phase._tag).toBe('ReadyToReview')
  })))))

test('A Breaks review verdict on a removed-artifact recheck returns the task to Working with Review feedback', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { key, project } = yield* breakRemovedArtifactRecheck(journal)
    const phase = project.tasks.get(key)?.phase
    expect(phase).toMatchObject({ _tag: 'Working', attempt: { feedback: { _tag: 'Review' } } })
  })))))

test('Reporting a write on a reworked task whose named artifact is no longer declared is refused InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { key, project } = yield* breakRemovedArtifactRecheck(journal)
    const phase = project.tasks.get(key)?.phase
    if (phase?._tag !== 'Working') throw new Error('Expected Working after Breaks')
    const refusedWrite = yield* Effect.result(staffInput(journal, {
      read: project.read, line: 'Task', key, move: 'next',
      input: {
        attempt: Number(phase.attempt.number), answer: 'Cannot write removed artifact.',
        files: [{ path: 'output', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
      },
    }))
    expect(refusedWrite).toMatchObject(refused('InvalidInput'))
  })))))

test('Reporting a write to an approved Read artifact is refused InvalidInput naming Read', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const source = artifactDef('Source', 'The source read', 'Read', 'Many')
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state, artifactDirection([source]))
    const { key, project } = yield* openAndBeginNamedArtifact(journal, started, 'Source')
    const refusedWrite = yield* Effect.result(reportNamedArtifact(journal, project, key, 'Source'))
    expect(refusedWrite).toMatchObject(refused('InvalidInput'))
    if (refusedWrite._tag !== 'Failure') throw new Error('Expected InvalidInput failure')
    expect(String(refusedWrite.failure.why)).toContain('Read')
  })))))

test('Worker raising WrongTask on a Working task transitions it to Raised', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const phase = working.state.tasks.get(taskKey)?.phase
    if (phase?._tag !== 'Working') throw new Error('Expected Working task')
    const raised = yield* staffInput(journal, {
      read: working.state.read, line: 'Task', key: taskKey, move: 'raise',
      input: {
        attempt: Number(phase.attempt.number), reason: 'WrongTask',
        evidence: [artifactQuote], found: { _tag: 'None' },
      },
    })
    expect(raised.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Raised', cause: { _tag: 'Work', reason: 'WrongTask' },
    })
  })))))

test('Owner dropping a Raised task transitions it to Dropped', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const phase = working.state.tasks.get(taskKey)?.phase
    if (phase?._tag !== 'Working') throw new Error('Expected Working task')
    const raised = (yield* staffInput(journal, {
      read: working.state.read, line: 'Task', key: taskKey, move: 'raise',
      input: {
        attempt: Number(phase.attempt.number), reason: 'WrongTask',
        evidence: [artifactQuote], found: { _tag: 'None' },
      },
    })).state
    const dropped = yield* ownerInput(journal, {
      read: raised.read, line: 'Task', key: taskKey, move: 'drop',
      input: { why: 'Artifact was removed.', found: { _tag: 'NotStarted', evidence: [artifactQuote] } },
    })
    expect(dropped.state.tasks.get(taskKey)?.phase._tag).toBe('Dropped')
  })))))

const contractParentKey = TaskKey.make('task:sample')
const contractPart = (key: string) => ({
  task: TaskKey.make('task:' + key),
  name: 'Part ' + key,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.',
  reviewer: 'role:pipeline',
  labels: [],
  artifact: { _tag: 'None' as const },
  stage: 'Plan the change',
  order: { _tag: 'Parallel' as const },
  why: 'This part runs beside its sibling under the parent’s contract.',
})
const contractPlan = (...parts: readonly ReturnType<typeof contractPart>[]) => ({
  why: 'Run the independent parts together.',
  reviewFit: 'The handoff fits one review.',
  parts,
})
const openContractParent = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, partition: ReturnType<typeof contractPlan>,
) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, key)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
})
const contractPromises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
  ContractText.make('The later part reports the integrated change to the parent review.'),
]
const acceptContractVersion = (
  journal: Journal, project: Project, parent: Of<typeof TaskKey>, proposal: Of<typeof ProposalKey>, version: string,
) => Effect.gen(function* () {
  const line = { line: 'Proposal', key: proposal } as const
  const value = { _tag: 'Contract', promises: contractPromises(version), basis: { _tag: 'None' } }
  const subject = { _tag: 'Contract', parent } as const
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
  }, { _tag: 'Staff', session })
  const submitted = yield* cliProposal(journal, drafted.state, {
    ...line, move: 'submit', input: { value },
  }, { _tag: 'Staff', session })
  const proposalRecord = submitted.state.proposals.get(proposal)
  if (!proposalRecord) throw new Error('Missing contract proposal')
  const assigned = yield* assignProposalReview(journal, proposalRecord, session, submitted.state.read)
  const phase = assigned.state.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
  return (yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })).state
})
const quotedContractOutcomes = (criteria: readonly { readonly _tag: string }[], file: string) => criteria
  .filter(({ _tag }) => _tag === 'Contract')
  .map((criterion) => ({
    _tag: 'Holds' as const, criterion,
    evidence: { source: { _tag: 'None' as const }, observed: { _tag: 'Quote' as const, file, text: '7', lines: { first: 1, last: 1 } } },
  }))
const finishContractPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, file: string) =>
  Effect.gen(function* () {
    const working = project.tasks.get(key)?.phase._tag === 'Sent'
      ? (yield* beginPart(journal, project, key)).state : project
    const reported = yield* staffInput(journal, {
      line: 'Task', key, read: working.read, move: 'next',
      input: {
        attempt: 1, answer: 'Checked result',
        files: [{ path: file, image: { _tag: 'Present', contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }],
      },
    })
    const ready = yield* recordTaskCommands(journal, key, reported.state.read, [])
    const reviewer = yield* startChild(journal, ready.state, key, session, 'Review')
    const line = { line: 'Task', key } as const
    return (yield* submit(journal, {
      ...line, read: reviewer.state.read, move: 'review',
      input: { findings: { outcomes: quotedContractOutcomes(taskReviewCriteria(reviewer.state, reviewer.state.tasks.get(key)!), file), notes: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer.state, line)) }))).state
  })
const recheckAfterPartialContractRewrite = (journal: Journal) => Effect.gen(function* () {
  let state = yield* partOrderProject(journal)
  const first = TaskKey.make('task:stable-first')
  state = yield* openContractParent(journal, state, contractParentKey, contractPlan(contractPart('stable-first'), contractPart('stable-second')))
  state = yield* acceptContractVersion(journal, state, contractParentKey, ProposalKey.make('proposal:stable-v1'), 'v1')
  state = yield* finishContractPart(journal, state, first, 'first.txt')
  state = yield* acceptContractVersion(journal, state, contractParentKey, ProposalKey.make('proposal:stable-v2'), 'v2')
  const ready = yield* recordTaskCommands(journal, first, state.read, [])
  const assigned = yield* startChild(journal, ready.state, first, session, 'Review')
  const line = { line: 'Task', key: first } as const
  const criteria = taskReviewCriteria(assigned.state, assigned.state.tasks.get(first)!)
  state = (yield* submit(journal, {
    ...line, read: assigned.state.read, move: 'review',
    input: { findings: { outcomes: quotedContractOutcomes(criteria, 'first.txt'), notes: [] } },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, line)) }))).state
  state = yield* acceptContractVersion(journal, state, contractParentKey, ProposalKey.make('proposal:stable-v3'), 'v3')
  return { state, first }
})
const reviewedParentWithEarlierContract = (journal: Journal) => Effect.gen(function* () {
  let state = yield* partOrderProject(journal)
  const first = TaskKey.make('task:check-first')
  const second = TaskKey.make('task:check-second')
  state = yield* openContractParent(journal, state, contractParentKey, contractPlan(contractPart('check-first'), contractPart('check-second')))
  state = yield* acceptContractVersion(journal, state, contractParentKey, ProposalKey.make('proposal:page-v1'), 'v1')
  state = yield* finishContractPart(journal, state, first, 'first.txt')
  state = yield* acceptContractVersion(journal, state, contractParentKey, ProposalKey.make('proposal:page-v2'), 'v2')
  const ready = yield* recordTaskCommands(journal, first, state.read, [])
  const assigned = yield* startChild(journal, ready.state, first, session, 'Review')
  const line = { line: 'Task', key: first } as const
  state = (yield* submit(journal, {
    ...line, read: assigned.state.read, move: 'review',
    input: {
      findings: {
        outcomes: quotedContractOutcomes(taskReviewCriteria(assigned.state, assigned.state.tasks.get(first)!), 'first.txt'),
        notes: [],
      },
    },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, line)) }))).state
  return yield* finishContractPart(journal, state, second, 'second.txt')
})

test('Accepting a revised contract excludes an unchanged promise from the Recheck diff', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, first } = yield* recheckAfterPartialContractRewrite(journal)
    const rechecked = state.tasks.get(first)?.phase
    if (rechecked?._tag !== 'ReadyToReview' || rechecked.basis._tag !== 'Recheck') throw new Error('No recheck')
    expect(rechecked.basis.changed.map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([contractPromises('v3')[0]!])
    expect(rechecked.basis.removed.map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([contractPromises('v2')[0]!])
  })))))

test('recheckUnaffected retains the prior outcome for a contract promise unchanged across versions', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, first } = yield* recheckAfterPartialContractRewrite(journal)
    const rechecked = state.tasks.get(first)?.phase
    if (rechecked?._tag !== 'ReadyToReview' || rechecked.basis._tag !== 'Recheck') throw new Error('No recheck')
    expect(recheckUnaffected(state, state.tasks.get(first)!, rechecked.basis).flatMap((outcome) =>
      'criterion' in outcome && outcome.criterion._tag === 'Contract' ? [outcome.criterion.text] : []))
      .toEqual([contractPromises('v2')[1]!])
  })))))

test('taskReviewCriteria on a contract recheck asks only for the rewritten promise', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, first } = yield* recheckAfterPartialContractRewrite(journal)
    const recheckReady = yield* recordTaskCommands(journal, first, state.read, [])
    const recheckAssigned = yield* startChild(journal, recheckReady.state, first, session, 'Review')
    const current = taskReviewCriteria(recheckAssigned.state, recheckAssigned.state.tasks.get(first)!)
    expect(current.filter(({ _tag }) => _tag === 'Contract').map((criterion) => criterion._tag === 'Contract' ? criterion.text : ''))
      .toEqual([contractPromises('v3')[0]!])
  })))))

test('Submitting a contract recheck review with only the rewritten promise completes the task to Done with the carried unchanged outcome', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, first } = yield* recheckAfterPartialContractRewrite(journal)
    const recheckReady = yield* recordTaskCommands(journal, first, state.read, [])
    const recheckAssigned = yield* startChild(journal, recheckReady.state, first, session, 'Review')
    const line = { line: 'Task', key: first } as const
    const current = taskReviewCriteria(recheckAssigned.state, recheckAssigned.state.tasks.get(first)!)
    const done = (yield* submit(journal, {
      ...line, read: recheckAssigned.state.read, move: 'review',
      input: { findings: { outcomes: quotedContractOutcomes(current, 'first.txt'), notes: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(recheckAssigned.state, line)) }))).state
    const phase = done.tasks.get(first)?.phase
    if (phase?._tag !== 'Done') throw new Error('Expected the recheck to complete')
    expect(phase.outcomes.flatMap((outcome) =>
      'criterion' in outcome && outcome.criterion._tag === 'Contract' ? [outcome.criterion.text] : []))
      .toEqual([contractPromises('v2')[1]!, contractPromises('v3')[0]!])
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(done)
  })))))

test('taskReviewCriteria on a Reviewing parent includes only the current contract promises', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = yield* reviewedParentWithEarlierContract(journal)
    const parent = state.tasks.get(contractParentKey)!
    expect(parent.phase._tag).toBe('Reviewing')
    expect(taskReviewCriteria(state, parent).filter(({ _tag }) => _tag === 'Contract').map((criterion) => criterion._tag === 'Contract' ? criterion.text : ''))
      .toEqual([...contractPromises('v2')])
  })))))

const promptRule = promptDirection.standards[0]!.rules[0]!
const revisedPrompt = (text: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard, rules: standard.rules.map((item) => ({ ...item, brief: text })),
  })),
})
const promptV2 = revisedPrompt('Use clearer wording.')
const promptV3 = revisedPrompt('Use the clearest wording.')
const commandDirection = (first: string, second: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [
      { ...promptRule, name: 'A', brief: 'The first command passes.', verification: { _tag: 'Command', text: first } },
      { ...promptRule, name: 'B', brief: 'The second command passes.', verification: { _tag: 'Command', text: second } },
    ],
  })),
})
const mixedDirection = (commandText: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [
      standard.rules[0]!,
      { ...standard.rules[0]!, name: 'Command check', brief: 'The command passes.', verification: { _tag: 'Command', text: commandText } },
    ],
  })),
})
const observedRule = {
  _tag: 'Rule' as const, name: 'Observed marker', brief: 'Observe the live artifact.',
  verification: { _tag: 'Command' as const, text: 'cat marker' },
  knownBreaks: [],
  examples: { holds: [{ _tag: 'MadeUp' as const, text: 'Observed.' }], breaks: [{ _tag: 'MadeUp' as const, text: 'Not observed.' }] },
}
const observedDirection = (text: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard, rules: [{ ...promptRule, brief: text }, observedRule],
  })),
})
const quoteLine = (file: string, text = '7') => ({
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file, lines: { first: 1, last: 1 }, text },
})
const reviewFactsFor = (
  criteria: readonly ReturnType<typeof taskPromptCriteria>[number][],
  verdict: 'Holds' | 'Breaks' = 'Holds', ev: unknown = artifactQuote,
) => ({
  outcomes: criteria.map((criterion) => ({ _tag: verdict, criterion, evidence: ev })),
  notes: [],
})
const currentReviewFacts = (
  project: Project, key: Of<typeof TaskKey>, verdict: 'Holds' | 'Breaks' = 'Holds', ev: unknown = artifactQuote,
) => reviewFactsFor(taskPromptCriteria(project, project.tasks.get(key)!), verdict, ev)
const changedReviewFacts = (
  project: Project, key: Of<typeof TaskKey>, verdict: 'Holds' | 'Breaks' = 'Holds', ev: unknown = artifactQuote,
) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.basis._tag !== 'Recheck') throw new Error('Expected a recheck basis')
  return reviewFactsFor(promptCriteriaIn(taskPromptCriteria(project, project.tasks.get(key)!), phase.basis.changed), verdict, ev)
}
const assignReview = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession = session): Effect.Effect<Project, Refusal> =>
  Effect.map(startChild(journal, project, key, live, 'Review'), (committed) => committed.state)
const submitTaskReview = (journal: Journal, project: Project, key: Of<typeof TaskKey>, findings: unknown) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Expected an assigned review')
  const live = project.sessions.get(phase.assignment.actor.key)
  if (live?._tag !== 'Live') throw new Error('Expected the live review session')
  return submit(journal, { ...taskLine, key, read: project.read, move: 'review', input: { findings } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, { line: 'Task', key }, live)) }),
  )
}
const recordedCommandOutcome = (project: Project, key: Of<typeof TaskKey>) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || !phase.outcomes[0]) throw new Error('Expected a recorded command outcome')
  return phase.outcomes[0]
}
const latestPromptDirection = (project: Project): Of<typeof DirectionVersion> => {
  let found: Of<typeof DirectionVersion> | undefined
  let latest = 0
  for (const proposal of project.proposals.values()) {
    const version = acceptedVersion(proposal)
    if (version?.value._tag !== 'Direction') continue
    if (version.acceptedIn > latest) {
      latest = version.acceptedIn
      found = { number: version.number, value: version.value }
    }
  }
  return found ?? project.tasks.get(taskKey)!.direction
}
const donePromptTask = (journal: Journal) => Effect.gen(function* () {
  const working = yield* toWorking(journal, promptDirection)
  const reported = yield* staffInput(journal, resultInput(working.state.read))
  const ready = yield* recordTaskCommands(journal, taskKey, reported.state.read, [])
  const child = yield* assignReview(journal, ready.state, taskKey)
  return yield* submitTaskReview(journal, child, taskKey, currentReviewFacts(child, taskKey))
})
const startReplacementSession = (journal: Journal, project: Project) =>
  Effect.map(startSession(journal, project, {
    key: StaffSessionKey.make('session:2'), staff: session.staff, address: session.address,
    staffedIn: staffedIn(project),
  }), ({ state }) => state)
const replacementSession = (project: Project) => {
  const live = project.sessions.get(StaffSessionKey.make('session:2'))
  if (live?._tag !== 'Live') throw new Error('Expected the replacement session')
  return live
}
const reobservedCommandRecheck = (journal: Journal, directory: string) => Effect.gen(function* () {
  writeFileSync(join(directory, 'output'), '7')
  writeFileSync(join(directory, 'marker'), '3')
  const working = yield* toWorking(journal, observedDirection('Use clear wording.'))
  yield* staffInput(journal, resultInput(working.state.read))
  const queued = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
  const child = yield* assignReview(journal, queued, taskKey)
  const observed = recordedCommandOutcome(queued, taskKey).evidence
  const done = (yield* submitTaskReview(journal, child, taskKey, currentReviewFacts(child, taskKey, 'Holds', observed))).state
  return yield* acceptDirection(journal, done, observedDirection('Use clearer wording.'), latestPromptDirection(done))
})
const brokenV2Recheck = (journal: Journal) => Effect.gen(function* () {
  const done = yield* donePromptTask(journal)
  const accepted = yield* acceptDirection(journal, done.state, promptV2, latestPromptDirection(done.state))
  const child = yield* assignReview(journal, accepted, taskKey)
  return (yield* submitTaskReview(journal, child, taskKey, changedReviewFacts(child, taskKey, 'Breaks'))).state
})
const takeAsIsCompletedTask = (journal: Journal, why: Of<typeof Rationale>) => Effect.gen(function* () {
  const working = yield* toWorking(journal, promptDirection)
  const reported = yield* staffInput(journal, resultInput(working.state.read))
  const ready = yield* recordTaskCommands(journal, taskKey, reported.state.read, [])
  const child = yield* assignReview(journal, ready.state, taskKey)
  const findings = {
    ...currentReviewFacts(child, taskKey),
    notes: [{ text: Rationale.make('The task has no rule for this result.'), evidence: artifactQuote }],
  }
  const raised = (yield* submitTaskReview(journal, child, taskKey, findings)).state
  return (yield* ownerInput(journal, { ...taskLine, read: raised.read, move: 'takeAsIs', input: { why } })).state
})
const parentAfterChildRework = (journal: Journal, piece: Of<typeof TaskKey>) => Effect.gen(function* () {
  const created = yield* create(journal)
  const active = yield* activateTasks(journal, created.state, promptDirection)
  const { key: root, ...draft } = draftFor(active)
  const partitioned = (yield* ownerInput(journal, {
    line: 'Task', key: root, read: active.read, move: 'open',
    input: {
      ...draft, _tag: 'Partition',
      partition: {
        why: 'Place the work with the staff who do it.',
        reviewFit: 'The result fits one review.',
        parts: [{
          task: piece, name: piece,
          summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
          brief: 'Complete the part.', reviewer: 'role:pipeline',
          labels: [], artifact: { _tag: 'None' as const }, stage: 'Write',
          order: { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
        }],
      },
    },
  })).state
  const firstWorking = (yield* staffInput(journal, { line: 'Task', key: piece, read: partitioned.read, move: 'next', input: {} })).state
  const firstReported = (yield* staffInput(journal, {
    line: 'Task', key: piece, read: firstWorking.read, move: 'next',
    input: {
      attempt: 1, answer: 'Checked result',
      files: [{ path: 'piece.txt', image: { _tag: 'Present', contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }],
    },
  })).state
  const firstReady = (yield* recordTaskCommands(journal, piece, firstReported.read, [])).state
  const firstChild = yield* assignReview(journal, firstReady, piece)
  const partDone = (yield* submitTaskReview(journal, firstChild, piece, currentReviewFacts(firstChild, piece, 'Holds', quoteLine('piece.txt')))).state
  const rootReviewer = yield* assignReview(journal, partDone, root)
  const rootDone = (yield* submitTaskReview(journal, rootReviewer, root, currentReviewFacts(rootReviewer, root, 'Holds', quoteLine('piece.txt')))).state

  const both = Schema.decodeUnknownSync(Direction)({
    ...promptDirection,
    brief: 'State the whole purpose under the new guidance.',
    standards: promptDirection.standards.map((standard) => ({
      ...standard, rules: standard.rules.map((item) => ({ ...item, brief: 'Use the newly worded rule.' })),
    })),
  })
  const accepted = yield* acceptDirection(journal, rootDone, both, latestPromptDirection(rootDone))
  const partChild = yield* assignReview(journal, accepted, piece)
  const partBroken = (yield* submitTaskReview(journal, partChild, piece, changedReviewFacts(partChild, piece, 'Breaks', quoteLine('piece.txt')))).state
  const working = partBroken.tasks.get(piece)?.phase
  if (working?._tag !== 'Working') throw new Error('Expected the part to rework')
  const reworked = (yield* staffInput(journal, {
    line: 'Task', key: piece, read: partBroken.read, move: 'next',
    input: {
      attempt: working.attempt.number, answer: 'Reworked result',
      files: [{ path: 'piece.txt', image: { _tag: 'Present', contents: '9\n8' }, changed: [{ first: 1, last: 1 }] }],
    },
  })).state
  const ready = (yield* recordTaskCommands(journal, piece, reworked.read, [])).state
  const partReviewer = yield* assignReview(journal, ready, piece)
  const partAgain = (yield* submitTaskReview(journal, partReviewer, piece, currentReviewFacts(partReviewer, piece, 'Holds', quoteLine('piece.txt', '9')))).state
  return { root, state: partAgain }
})

test('runTaskCommands on a Recheck re-observes every current command rule instead of reusing prior captures', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const initial = commandDirection("printf 'A\\n' >> call-count", "printf 'B\\n' >> call-count")
    const working = yield* toWorking(journal, initial)
    yield* staffInput(journal, resultInput(working.state.read))
    const queued = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const child = yield* assignReview(journal, queued, taskKey)
    const done = yield* submitTaskReview(journal, child, taskKey, currentReviewFacts(child, taskKey))
    const changed = commandDirection("printf 'A\\n' >> call-count", "printf 'C\\n' >> call-count")
    yield* acceptDirection(journal, done.state, changed, latestPromptDirection(done.state))
    yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))
    expect(readFileSync(join(directory, 'call-count'), 'utf8')).toBe('A\nB\nA\nC\n')
  })))))

test('runTaskCommands on a Recheck drops outcomes for removed command rules', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const initial = commandDirection("printf 'A\\n' >> drop-count", "printf 'B\\n' >> drop-count")
    const working = yield* toWorking(journal, initial)
    yield* staffInput(journal, resultInput(working.state.read))
    const queued = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const child = yield* assignReview(journal, queued, taskKey)
    const done = yield* submitTaskReview(journal, child, taskKey, currentReviewFacts(child, taskKey))
    const changed = commandDirection("printf 'A\\n' >> drop-count", "printf 'C\\n' >> drop-count")
    yield* acceptDirection(journal, done.state, changed, latestPromptDirection(done.state))
    const reviewing = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    expect(reviewing.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Reviewing',
      outcomes: [
        { criterion: { name: 'A' } },
        { criterion: { name: 'B', brief: 'The second command passes.', verification: { text: "printf 'C\\n' >> drop-count" } } },
      ],
    })
  })))))

test('completing a command-rule recheck returns Done after re-observing commands', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const initial = commandDirection("printf 'A\\n' >> done-count", "printf 'B\\n' >> done-count")
    const working = yield* toWorking(journal, initial)
    yield* staffInput(journal, resultInput(working.state.read))
    const queued = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const child = yield* assignReview(journal, queued, taskKey)
    const done = yield* submitTaskReview(journal, child, taskKey, currentReviewFacts(child, taskKey))
    const changed = commandDirection("printf 'A\\n' >> done-count", "printf 'C\\n' >> done-count")
    yield* acceptDirection(journal, done.state, changed, latestPromptDirection(done.state))
    const reviewing = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const fresh = yield* assignReview(journal, reviewing, taskKey)
    const final = yield* submitTaskReview(journal, fresh, taskKey, changedReviewFacts(fresh, taskKey))
    expect(final.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    expect(currentReviewFacts(fresh, taskKey).outcomes).toHaveLength(1)
  })))))

test('a prompt rule before a command preserves the command’s receipt identity across a recheck', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const initial = mixedDirection("printf 'C\\n' >> mixed-count")
    const working = yield* toWorking(journal, initial)
    yield* staffInput(journal, resultInput(working.state.read))
    const queued = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const child = yield* assignReview(journal, queued, taskKey)
    const done = (yield* submitTaskReview(journal, child, taskKey, currentReviewFacts(child, taskKey))).state
    const changedDirectionText = Schema.decodeUnknownSync(Direction)({ ...initial, brief: 'A different whole purpose.' })
    yield* acceptDirection(journal, done, changedDirectionText, latestPromptDirection(done))
    const reviewing = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    expect(readFileSync(join(directory, 'mixed-count'), 'utf8')).toBe('C\nC\n')
    expect(reviewing.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Reviewing', outcomes: [{ criterion: { name: 'Command check', verification: { text: "printf 'C\\n' >> mixed-count" } } }],
    })
  })))))

test('recheckUnaffected drops an unchanged prompt outcome whose evidence was a command observation', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const accepted = yield* reobservedCommandRecheck(journal, dirname(dirname(path)))
    const task = accepted.tasks.get(taskKey)!
    if (task.phase._tag !== 'ReadyToReview' || task.phase.basis._tag !== 'Recheck') throw new Error('Expected the recheck')
    expect(recheckUnaffected(accepted, task, task.phase.basis)).toEqual([])
  })))))

test('a recheck includes an unchanged prompt in changed when its prior outcome cited a command observation', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const accepted = yield* reobservedCommandRecheck(journal, dirname(dirname(path)))
    const task = accepted.tasks.get(taskKey)!
    if (task.phase._tag !== 'ReadyToReview' || task.phase.basis._tag !== 'Recheck') throw new Error('Expected the recheck')
    expect(promptCriteriaIn(taskPromptCriteria(accepted, task), task.phase.basis.changed)
      .map((criterion) => String(criterion._tag === 'Contract' ? criterion.text : criterion.brief)))
      .toEqual([String(task.direction.value.brief), 'Use clearer wording.'])
  })))))

test('taskReviewWaitText on a command-observation recheck lists required prompt criteria without the command rule', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const accepted = yield* reobservedCommandRecheck(journal, directory)
    const task = accepted.tasks.get(taskKey)!
    const reviewing = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const { history, events } = yield* readProjectWithHistory(journal)
    const wait = taskReviewWaitText(reviewing, history, events, [reviewing.tasks.get(taskKey)!], taskKey, reviewing.read)
    const criteria = wait.slice(wait.indexOf('Criteria this review checks:'), wait.indexOf('work review'))
    expect(criteria).toContain('Use clearer wording.')
    expect(criteria).toContain(task.direction.value.brief)
    expect(criteria).not.toContain('Observe the live artifact.')
  })))))

test('submitting a recheck review omitting a prompt whose command observation was dropped is refused InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    yield* reobservedCommandRecheck(journal, directory)
    const reviewing = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const fresh = yield* assignReview(journal, reviewing, taskKey)
    const freshTask = fresh.tasks.get(taskKey)!
    const freshPhase = freshTask.phase
    if (freshPhase._tag !== 'Reviewing' || freshPhase.basis._tag !== 'Recheck') throw new Error('Expected the fresh recheck')
    const promised = reviewFactsFor(promptCriteriaIn(taskPromptCriteria(fresh, freshTask), freshPhase.basis.changed),
      'Holds', recordedCommandOutcome(reviewing, taskKey).evidence)
    const ruleOnly = { ...promised, outcomes: promised.outcomes.filter((outcome) => outcome.criterion._tag === 'Rule') }
    expect(yield* Effect.result(submitTaskReview(journal, fresh, taskKey, ruleOnly)))
      .toMatchObject(refused('InvalidEvidence'))
  })))))

test('submitting a recheck review with fresh command-observation evidence for every required prompt completes Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    yield* reobservedCommandRecheck(journal, directory)
    const reviewing = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const fresh = yield* assignReview(journal, reviewing, taskKey)
    const freshTask = fresh.tasks.get(taskKey)!
    const freshPhase = freshTask.phase
    if (freshPhase._tag !== 'Reviewing' || freshPhase.basis._tag !== 'Recheck') throw new Error('Expected the fresh recheck')
    const promised = reviewFactsFor(promptCriteriaIn(taskPromptCriteria(fresh, freshTask), freshPhase.basis.changed),
      'Holds', recordedCommandOutcome(reviewing, taskKey).evidence)
    expect((yield* submitTaskReview(journal, fresh, taskKey, promised)).state.tasks.get(taskKey)?.phase._tag).toBe('Done')
  })))))

test('a changed command after a prompt rule runs in a fresh slot on recheck', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const initial = mixedDirection("printf 'C\\n' >> changed-count")
    const working = yield* toWorking(journal, initial)
    yield* staffInput(journal, resultInput(working.state.read))
    const queued = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const child = yield* assignReview(journal, queued, taskKey)
    const done = (yield* submitTaskReview(journal, child, taskKey, currentReviewFacts(child, taskKey))).state
    const changed = mixedDirection("printf 'D\\n' >> changed-count")
    yield* acceptDirection(journal, done, changed, latestPromptDirection(done))
    const reviewing = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    expect(readFileSync(join(directory, 'changed-count'), 'utf8')).toBe('C\nD\n')
    expect(reviewing.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Reviewing', outcomes: [{ criterion: { verification: { text: "printf 'D\\n' >> changed-count" } } }],
    })
  })))))

test('a first Breaks verdict on a recheck starts from a fresh retry count of 1', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal, promptDirection)
    const reported = yield* staffInput(journal, resultInput(working.state.read))
    const ready = yield* recordTaskCommands(journal, taskKey, reported.state.read, [])
    const firstChild = yield* assignReview(journal, ready.state, taskKey)
    const broken = (yield* submitTaskReview(journal, firstChild, taskKey, currentReviewFacts(firstChild, taskKey, 'Breaks'))).state
    const reworked = yield* staffInput(journal, resultInput(broken.read))
    const readyAgain = yield* recordTaskCommands(journal, taskKey, reworked.state.read, [])
    const secondChild = yield* assignReview(journal, readyAgain.state, taskKey)
    const done = (yield* submitTaskReview(journal, secondChild, taskKey, currentReviewFacts(secondChild, taskKey))).state
    const accepted = yield* acceptDirection(journal, done, promptV2, latestPromptDirection(done))
    const child = yield* assignReview(journal, accepted, taskKey)
    const rechecked = (yield* submitTaskReview(journal, child, taskKey, changedReviewFacts(child, taskKey, 'Breaks'))).state
    expect(rechecked.tasks.get(taskKey)).toMatchObject({ retryCount: 1 })
  })))))

test('a Breaks verdict on a recheck resumes a live attempt session in Working with Review feedback', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const rechecked = yield* brokenV2Recheck(journal)
    expect(rechecked.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Working', attempt: { feedback: { _tag: 'Review' } },
    })
  })))))

test('a Breaks verdict on a recheck returns the task to Sent with Review feedback after the attempt session ended', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* donePromptTask(journal)
    const ended = (yield* observeSession(journal, done.state, session.key, 'Ended')).state
    const replacement = yield* startReplacementSession(journal, ended)
    const accepted = yield* acceptDirection(journal, replacement, promptV2, latestPromptDirection(replacement))
    const child = yield* assignReview(journal, accepted, taskKey, replacementSession(replacement))
    const rechecked = (yield* submitTaskReview(journal, child, taskKey, changedReviewFacts(child, taskKey, 'Breaks'))).state
    expect(rechecked.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Sent', feedback: { _tag: 'Review', breaks: [{ _tag: 'Breaks' }] },
    })
  })))))

test('accepting a revised direction after takeAsIs sets Recheck doneIn to the owner-acceptance event', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const why = Rationale.make('Accept the retained result as is.')
    const done = yield* takeAsIsCompletedTask(journal, why)
    const firstEvent = done.tasks.get(taskKey)!.changedIn
    const accepted = yield* acceptDirection(journal, done, promptV2, latestPromptDirection(done))
    const phase = accepted.tasks.get(taskKey)?.phase
    if (phase?._tag !== 'Reviewing' || phase.basis._tag !== 'Recheck') throw new Error('Expected a Recheck review')
    expect(phase.basis.doneIn).toBe(firstEvent)
  })))))

test('completing a recheck after takeAsIs keeps the owner-accepted completion in history', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const why = Rationale.make('Accept the retained result as is.')
    const done = yield* takeAsIsCompletedTask(journal, why)
    const firstEvent = done.tasks.get(taskKey)!.changedIn
    const accepted = yield* acceptDirection(journal, done, promptV2, latestPromptDirection(done))
    const fresh = yield* assignReview(journal, accepted, taskKey)
    const final = (yield* submitTaskReview(journal, fresh, taskKey, changedReviewFacts(fresh, taskKey))).state
    expect(final.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Reviewed' } })
    const history = Result.getOrThrow(historyOf(yield* journal.eventsAfter(readPosition(null)), journalGuidance(journal).snapshot()))
    expect(history.completed.size).toBe(2)
    expect(history.completed.get(firstEvent)?.result).toMatchObject({ accepted: { _tag: 'Owner', why } })
  })))))

test('a Breaks verdict after a superseding acceptance resets a reworked recheck uses retryCount 1', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const broken = yield* brokenV2Recheck(journal)
    const reported = yield* staffInput(journal, resultInput(broken.read))
    const ready = (yield* recordTaskCommands(journal, taskKey, reported.state.read, [])).state
    const superseded = yield* acceptDirection(journal, ready, promptV3, latestPromptDirection(ready))
    const queued = (yield* recordTaskCommands(journal, taskKey, superseded.read, [])).state
    const child = yield* assignReview(journal, queued, taskKey)
    const again = (yield* submitTaskReview(journal, child, taskKey, currentReviewFacts(child, taskKey, 'Breaks'))).state
    expect(again.tasks.get(taskKey)).toMatchObject({
      phase: { _tag: 'Working', attempt: { feedback: { _tag: 'Review' } } },
      retryCount: 1,
    })
  })))))

test('accepting a later direction while a reworked recheck is Working keeps Working on its prior direction', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const broken = yield* brokenV2Recheck(journal)
    const later = yield* acceptDirection(journal, broken, promptV3, latestPromptDirection(broken))
    expect(later.tasks.get(taskKey)).toMatchObject({ phase: { _tag: 'Working' }, direction: { value: promptV2 } })
  })))))

test('reporting a Working recheck after a later direction acceptance adopts the newer direction with a None basis', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const broken = yield* brokenV2Recheck(journal)
    const later = yield* acceptDirection(journal, broken, promptV3, latestPromptDirection(broken))
    const reported = (yield* staffInput(journal, resultInput(later.read))).state
    expect(reported.tasks.get(taskKey)).toMatchObject({
      phase: { _tag: 'ReadyToReview', basis: { _tag: 'None' } }, direction: { value: promptV3 },
    })
  })))))

test('completing a Working recheck that adopted a later direction records the newer rule outcome in Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const broken = yield* brokenV2Recheck(journal)
    const later = yield* acceptDirection(journal, broken, promptV3, latestPromptDirection(broken))
    const reported = (yield* staffInput(journal, resultInput(later.read))).state
    const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
    const reviewer = yield* assignReview(journal, ready, taskKey)
    const final = (yield* submitTaskReview(journal, reviewer, taskKey, currentReviewFacts(reviewer, taskKey))).state
    const phase = final.tasks.get(taskKey)?.phase
    if (phase?._tag !== 'Done') throw new Error('Expected Done')
    expect(phase.outcomes.some((outcome) =>
      outcome.criterion._tag === 'Rule' && outcome.criterion.brief === promptV3.standards[0]!.rules[0]!.brief)).toBe(true)
  })))))

test('starting a Sent recheck after a later direction acceptance begins Working under the newer direction', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const broken = yield* brokenV2Recheck(journal)
    const ended = (yield* observeSession(journal, broken, session.key, 'Ended')).state
    const replacement = yield* startReplacementSession(journal, ended)
    const live = replacementSession(replacement)
    const later = yield* acceptDirection(journal, replacement, promptV3, latestPromptDirection(replacement))
    const working = (yield* staffInput(journal, { ...taskLine, read: later.read, move: 'next', input: {} }, live)).state
    expect(working.tasks.get(taskKey)).toMatchObject({ phase: { _tag: 'Working' }, direction: { value: promptV3 } })
  })))))

test('reporting a Sent recheck started under a later direction enters ReadyToReview with a None basis', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const broken = yield* brokenV2Recheck(journal)
    const ended = (yield* observeSession(journal, broken, session.key, 'Ended')).state
    const replacement = yield* startReplacementSession(journal, ended)
    const live = replacementSession(replacement)
    const later = yield* acceptDirection(journal, replacement, promptV3, latestPromptDirection(replacement))
    const working = (yield* staffInput(journal, { ...taskLine, read: later.read, move: 'next', input: {} }, live)).state
    const workingPhase = working.tasks.get(taskKey)?.phase
    if (workingPhase?._tag !== 'Working') throw new Error('Expected the new attempt')
    const reported = (yield* staffInput(journal, resultInput(working.read, 7, workingPhase.attempt.number, 'Finished'), live)).state
    expect(reported.tasks.get(taskKey)).toMatchObject({
      phase: { _tag: 'ReadyToReview', basis: { _tag: 'None' } }, direction: { value: promptV3 },
    })
  })))))

test('a Split parent enters Reviewing with a None basis after a rechecked child completes rework', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const piece = TaskKey.make('task:changed-collection-piece')
    const { root, state } = yield* parentAfterChildRework(journal, piece)
    expect(state.tasks.get(root)?.phase).toMatchObject({ _tag: 'Reviewing', basis: { _tag: 'None' } })
  })))))

test('completing full review on a parent after child rework transitions the parent to Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const piece = TaskKey.make('task:changed-collection-done-piece')
    const { root, state } = yield* parentAfterChildRework(journal, piece)
    const parentReviewer = yield* assignReview(journal, state, root)
    const parentAgain = (yield* submitTaskReview(journal, parentReviewer, root,
      currentReviewFacts(parentReviewer, root, 'Holds', quoteLine('piece.txt', '9')))).state
    expect(parentAgain.tasks.get(root)?.phase._tag).toBe('Done')
  })))))
