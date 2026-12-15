import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { cliProposal, direction, proposeStaffing, stagesAndRelations } from '../../src/store/proposal.probe.ts'

import { projectQuestionWords, questionAddressText } from '../../adapters/words/project.ts'
import { openPageProject, receiveProjectPayload } from '../../adapters/web/app/project-state.ts'
import { projectSnapshot } from '../../adapters/web/project.ts'
import { startSession, create, open, owner, ownerInput, session, staff, staffInput, subscription, startFixtureSession, withJournal } from '../../src/store/project.probe.ts'
import { answerYaml, cliQuestion, ownerAuthority, pageQuestion, questionKey, readRefusal, staffAuthorityOf, shortAnswer } from '../../src/store/question.probe.ts'
import { activateTasks, draftFor, resultInput, taskKey, taskLine, toWorking } from '../../src/store/task.probe.ts'
import { nextStep, questionsFor } from '../derived/project/next-step.ts'
import { staffedIn, Answer, Direction, OptionIndex, ProposalKey, Question, QuestionKey, ReadPosition, StaffingPlan, StaffSessionKey, Submission, TaskKey, type Of, type QuestionEvent, type QuestionSubmission, type Project } from '../schema/project.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import { observeSession, readOpenProject } from './staff-session.ts'
import { fold, readPosition } from '../state/project.ts'

const fromWire = Schema.decodeUnknownSync(Submission, { onExcessProperty: 'error' })
const asAnswer = Schema.decodeUnknownSync(Answer)
const openForStaff = (path: string) => Effect.gen(function* () {
  const journal = yield* open(path)
  const created = yield* create(journal)
  const live = yield* startFixtureSession(journal, created.state)
  const opened = yield* cliQuestion(journal, ownerAuthority, 'question', staff.key, live.state.read, Bun.YAML.stringify({
    key: questionKey, text: 'Confirm the output.', expects: shortAnswer, owner: { _tag: 'Project' },
  }))
  return { journal, project: opened.state }
})
const projectQuestion = { line: 'Question', owner: { _tag: 'Project' }, key: questionKey } as const
const projectAddress = questionAddressText(projectQuestion)
const needed = (project: Project) => {
  const question = project.questions.get(questionKey)
  if (!question) throw new Error('Expected the addressed question')
  return question
}
const failure = (code: string) => ({ _tag: 'Failure', failure: { code } })
const answerSubmission = (
  owner: QuestionEvent['owner'], key: Of<typeof QuestionKey>, read: Of<typeof ReadPosition>, answer: Answer,
): Submission => ({ read, line: 'Question', owner, key, _tag: 'answer', move: 'answer', input: { answer } })

test('CLI and page see the same owed question, enforce the recipient, and append the answer once', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project } = yield* openForStaff(path)
    const question = needed(project)
    const mismatch = {
      ...question,
      expects: { _tag: 'ShortAnswer' },
      state: { _tag: 'Answered', by: { _tag: 'Human' }, answer: { picked: OptionIndex.make(0) } },
    } as const
    // @ts-expect-error A choice cannot answer a short-answer question.
    const invalidQuestion: Question = mismatch
    expect(Schema.is(Question)(invalidQuestion)).toBe(false)
    expect(question.state._tag).toBe('Open')
    expect(questionsFor(project, owner)).toHaveLength(0)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const introduction = nextStep(project, session, events)
    if (introduction._tag !== 'Introduction') throw new Error('Expected the session introduction first')
    expect(introduction.read).toBe(project.read)
    const due = nextStep(project, session, events, introduction.read)
    if (due._tag !== 'Available' || due.subject._tag !== 'Question') throw new Error('Expected a question')
    expect(projectQuestionWords(due.subject, due.read).map(String)).toEqual([
      question.text, 'Answer kind ShortAnswer with one line of text.', `work answer "$ARISTOTELES_TOKEN" project/question:example --on=${project.read} --file=answer.yaml`,
    ])
    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))
    expect(page.current()).toEqual(project)
    const invalid = yield* Effect.result(cliQuestion(journal, ownerAuthority, 'answer', projectAddress, project.read, answerYaml('wrong')))
    expect(invalid).toMatchObject(failure('WrongActor'))
    const wrong = yield* pageQuestion(journal, ownerAuthority, fromWire({ read: project.read, ...projectQuestion, move: 'answer', input: { answer: { _tag: 'ShortAnswer', text: 'wrong' } } }))
    expect(wrong.status).toBe(403)
    expect(readRefusal(yield* Effect.promise(() => wrong.json())).code).toBe('WrongActor')
    expect(yield* journal.eventsAfter(project.read)).toEqual([])
    const response = yield* pageQuestion(journal, staffAuthorityOf(),
      answerSubmission(projectQuestion.owner, projectQuestion.key, project.read, asAnswer({ _tag: 'ShortAnswer', text: 'Accepted' })))
    expect(response.status).toBe(200)
    const updated = Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => response.json())))
    expect(updated?.questions.get(questionKey)?.state).toMatchObject({
      _tag: 'Answered', by: { _tag: 'Staff', key: session.staff }, answer: { text: 'Accepted' },
    })
    expect(yield* Effect.result(cliQuestion(journal, staffAuthorityOf(), 'answer', projectAddress,
      readPosition(updated), answerYaml('duplicate')))).toMatchObject(failure('WrongMove'))
    const reopened = yield* open(path, 'Read')
    expect(page.current()).toEqual(yield* readOpenProject(reopened))
    expect(yield* reopened.eventsAfter(project.read)).toHaveLength(1)
  }))),
))

test('wrong shapes and retired or stale staff sessions refuse before writing', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project } = yield* openForStaff(path)
    const shape = { _tag: 'OneChoice', picked: 0 } as const
    const cli = yield* Effect.result(cliQuestion(journal, staffAuthorityOf(), 'answer', projectAddress,
      project.read, Bun.YAML.stringify(shape)))
    const page = yield* pageQuestion(journal, staffAuthorityOf(),
      answerSubmission(projectQuestion.owner, projectQuestion.key, project.read, asAnswer(shape)))
    expect(cli).toMatchObject(failure('InvalidInput'))
    expect(readRefusal(yield* Effect.promise(() => page.json())).code).toBe('InvalidInput')
    expect(yield* journal.eventsAfter(project.read)).toEqual([])
    const address = session.key
    yield* observeSession(journal, project, address, 'Ended')
    const retired = yield* readOpenProject(journal)
    const replacement = { ...session, key: StaffSessionKey.make('session:replacement') }
    yield* startSession(journal, retired, {
      key: replacement.key, staff: staff.key, address: replacement.address, staffedIn: staffedIn(retired),
    })
    const current = yield* readOpenProject(journal)
    expect(yield* Effect.result(cliQuestion(journal, staffAuthorityOf(), 'answer', projectAddress,
      current.read, answerYaml('old session')))).toMatchObject(failure('RetiredSession'))
    expect(yield* Effect.result(cliQuestion(journal, staffAuthorityOf(replacement), 'answer', projectAddress,
      project.read, answerYaml('old view')))).toMatchObject(failure('Stale'))
    expect(yield* journal.eventsAfter(current.read)).toEqual([])
    const answered = yield* cliQuestion(journal, staffAuthorityOf(replacement), 'answer', projectAddress,
      current.read, answerYaml('new session'))
    expect(needed(answered.state).state._tag).toBe('Answered')
  }))),
))

test('the host consults the owner on a particular staffing draft basis', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    const live = yield* startFixtureSession(journal, created.state)
    const plan = { staff: new Map([[staff.key, staff]]), subscriptions: new Map([[subscription.key, subscription]]) } as const
    const key = ProposalKey.make('proposal:staffing')
    const draft = yield* proposeStaffing(journal, live.state, plan, key)
    const line = { line: 'Proposal', key } as const
    const consult = (key: Of<typeof QuestionKey>, project: Project) =>
      cliQuestion(journal, staffAuthorityOf(), 'question', 'owner', project.read, Bun.YAML.stringify({
        key, text: 'Which allowance should the host propose?', expects: shortAnswer,
        owner: { _tag: 'Proposal', key: line.key },
      }))
    const first = yield* consult(questionKey, draft.state)
    const address = (question: Of<typeof QuestionKey>): Pick<Of<typeof QuestionSubmission>, 'line' | 'owner' | 'key'> =>
      ({ line: 'Question', owner: { _tag: 'Proposal', key }, key: question })
    const firstAddress = questionAddressText(address(questionKey))
    expect(first.state.questions.size).toBe(0)
    expect(first.state.proposals.get(line.key)?.questions.get(questionKey)?.state._tag).toBe('Open')
    const send = { ...line, move: 'submit', input: { value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } } }
    expect(yield* Effect.result(cliProposal(journal, first.state, send))).toMatchObject(failure('Stale'))
    const firstAnswer = yield* cliQuestion(journal, ownerAuthority, 'answer', firstAddress, first.state.read, answerYaml('Keep two slots.'))
    expect(yield* Effect.result(cliProposal(journal, first.state, send))).toMatchObject(failure('Stale'))
    const sent = yield* cliProposal(journal, firstAnswer.state, send)
    const proposal = sent.state.proposals.get(line.key)
    if (!proposal) throw new Error('No staffing proposal')
    // An onboarding draft waits for the owner directly; the owner sends it back as the review.
    expect(proposal.phase._tag).toBe('WaitingForOwner')
    const returned = yield* cliProposal(journal, sent.state,
      { ...line, move: 'sendBack', input: { why: 'Use one slot.' } })
    const laterKey = QuestionKey.make('question:revised')
    const latest = yield* consult(laterKey, returned.state)
    expect(questionsFor(latest.state, owner).map(({ question, owner }) => ({ line: 'Question', owner, key: question.key }))).toEqual([address(laterKey)])
    expect(yield* Effect.result(cliQuestion(journal, ownerAuthority, 'answer', firstAddress, latest.state.read,
      answerYaml('old draft')))).toMatchObject(failure('Stale'))
    const reply = yield* pageQuestion(journal, ownerAuthority, answerSubmission(address(laterKey).owner, address(laterKey).key, latest.state.read,
      asAnswer({ _tag: 'ShortAnswer', text: 'Keep one slot.' })))
    expect(reply.status).toBe(200)
    const answered = yield* readOpenProject(journal)
    expect(answered.proposals.get(line.key)?.questions.get(laterKey)).toMatchObject({
      state: { _tag: 'Answered', by: { _tag: 'Human' }, answer: { text: 'Keep one slot.' } },
    })
    expect(answered.proposals.get(line.key)?.questions.get(questionKey)?.state._tag).toBe('Answered')
    expect(yield* Effect.result(cliQuestion(journal, ownerAuthority, 'answer', questionAddressText(address(laterKey)), ReadPosition.make(0),
      answerYaml('old view')))).toMatchObject(failure('Stale'))
  }))),
))

test('task and project questions with the same key stay scoped through a task move and replay', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const taskQuestion = { line: 'Question', owner: { _tag: 'Task', key: taskLine.key }, key: questionKey } as const
    const ask = (line: Pick<Of<typeof QuestionSubmission>, 'line' | 'owner' | 'key'>, text: string, read: Of<typeof ReadPosition>) =>
      cliQuestion(journal, ownerAuthority, 'question', staff.key, read,
        Bun.YAML.stringify({ key: line.key, owner: line.owner, text, expects: shortAnswer }))
    const projectAsked = yield* ask(projectQuestion, 'Project question', working.state.read)
    const taskAsked = yield* ask(taskQuestion, 'Task question', projectAsked.state.read)
    expect(questionsFor(taskAsked.state, session).map(({ question, owner }) => ({ line: 'Question', owner, key: question.key }))).toEqual([projectQuestion, taskQuestion])
    expect(yield* Effect.result(ask(taskQuestion, 'Duplicate task question', taskAsked.state.read))).toMatchObject(failure('Stale'))

    const reported = yield* staffInput(journal, resultInput(taskAsked.state.read))
    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))
    expect(page.current()).toEqual(reported.state)
    expect(yield* Effect.result(cliQuestion(journal, staffAuthorityOf(), 'answer', questionKey,
      reported.state.read, answerYaml('missing owner')))).toMatchObject(failure('InvalidInput'))

    const reply = yield* pageQuestion(journal, staffAuthorityOf(), answerSubmission(taskQuestion.owner, taskQuestion.key, reported.state.read,
      asAnswer({ _tag: 'ShortAnswer', text: 'Task answer' })))
    expect(reply.status).toBe(200)
    const state = Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => reply.json())))
    expect(state?.tasks.get(taskLine.key)?.phase._tag).toBe('ReadyToReview')
    expect(state?.tasks.get(taskLine.key)?.questions.get(questionKey)?.state).toMatchObject({
      _tag: 'Answered', answer: { text: 'Task answer' },
    })
    expect(state?.questions.get(questionKey)?.state._tag).toBe('Open')
    expect(page.current()).toEqual(yield* readOpenProject(yield* open(path, 'Read')))
  }))),
))

test('Opening a new question on a Dropped part is refused with WrongMove, appends no journal events, and does not appear in questionsFor or task.questions', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const stageNames = ['Plan the change', 'Make the change', 'Check the result'] as const
    const firstKey = TaskKey.make('task:first')
    const part = (key: string) => ({
      task: TaskKey.make('task:' + key), name: 'Part ' + key,
      summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
      brief: 'Complete the part.', reviewer: 'role:pipeline',
      labels: [], artifact: { _tag: 'None' as const }, stage: stageNames[0]!,
      order: { _tag: 'Independent' } as const, why: 'This work fits the assigned staff model.',
    })
    const journal = yield* open(path)
    const selected = Schema.decodeUnknownSync(Direction)({
      ...direction, standards: [],
      ...stagesAndRelations(direction, stageNames.map((name) => ({ name, role: direction.stages[0]!.role }))),
    })
    const opened = yield* create(journal)
    const project = yield* activateTasks(journal, opened.state, selected)
    const { key, ...draft } = draftFor(project)
    const split = yield* ownerInput(journal, {
      read: project.read, line: 'Task', key, move: 'open',
      input: {
        _tag: 'Partition', ...draft,
        partition: {
          why: 'Separate the work by purpose.', reviewFit: 'The handoff fits one review.',
          parts: [part('first'), part('second')],
        },
      },
    })
    const dropped = yield* staffInput(journal, {
      line: 'Task', key: firstKey, read: split.state.read, move: 'drop',
      input: { why: 'The sender retires this part.' },
    })
    const subject = { line: 'Question', owner: { _tag: 'Task', key: firstKey }, key: QuestionKey.make('question:after-drop') } as const
    const asked = yield* Effect.result(staffInput(journal, {
      ...subject, read: dropped.state.read, move: 'open',
      input: { to: { _tag: 'Human' }, text: 'Where does this scope belong?', expects: { _tag: 'ShortAnswer' } },
    }))
    expect(asked).toMatchObject(failure('WrongMove'))
    expect(questionsFor(dropped.state, dropped.state.owner).map(({ question }) => question.key)).not.toContain(subject.key)
    expect(dropped.state.tasks.get(firstKey)?.questions.get(subject.key)).toBeUndefined()
    expect(yield* journal.eventsAfter(dropped.state.read)).toEqual([])
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(readPosition(null)), null, journalGuidance(journal).snapshot()))).toEqual(dropped.state)
  })))))

const splitPart = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Plan the change',
  order: { _tag: 'Independent' } as const, why: 'This work fits the assigned staff model.',
})

const splitPlan = (...parts: readonly ReturnType<typeof splitPart>[]) => ({
  why: 'Separate the work by purpose.', reviewFit: 'The handoff fits one review.', parts,
})

const openSplitParts = (journal: Journal) => Effect.gen(function* () {
  const stageNames = ['Plan the change', 'Make the change', 'Check the result'] as const
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [],
    ...stagesAndRelations(direction, stageNames.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  const project = yield* activateTasks(journal, opened.state, selected)
  const first = splitPart('first')
  const second = splitPart('second')
  const { key, ...draft } = draftFor(project)
  const split = yield* ownerInput(journal, {
    read: project.read, line: 'Task', key, move: 'open',
    input: { _tag: 'Partition', ...draft, partition: splitPlan(first, second) },
  })
  return { first, second, state: split.state }
})

const scopeQuestionInput = {
  to: { _tag: 'Human' }, text: 'Where does this scope belong?', expects: { _tag: 'ShortAnswer' },
} as const

test('replacing a part in a parent split drops its open question before opening the replacement part in the same transaction', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { first, second, state: split } = yield* openSplitParts(journal)
    const subject = { line: 'Question', owner: { _tag: 'Task', key: first.task }, key: QuestionKey.make('question:scope') } as const
    const asked = yield* staffInput(journal, { ...subject, read: split.read, move: 'open', input: scopeQuestionInput })
    const revised = yield* ownerInput(journal, {
      line: 'Task', key: taskKey, read: asked.state.read, move: 'split',
      input: splitPlan(splitPart('revised-first'), second),
    })
    const { state } = revised
    expect(revised.following).toMatchObject([
      { ...subject, from: 'Open', move: 'drop', number: revised.event.number + 1 },
      { line: 'Task', key: 'task:revised-first', from: null, move: 'open', number: revised.event.number + 2 },
    ])
    expect(state.tasks.get(first.task)?.questions.get(subject.key)?.state).toMatchObject({
      _tag: 'Dropped', why: 'The sender replaced the task that owns this question.',
    })
    expect(questionsFor(state, state.owner)).toEqual([])
    const history = yield* journal.eventsAfter(ReadPosition.make(0))
    expect(nextStep(state, state.owner, history)).toEqual({ _tag: 'Awaiting' })
    expect(history.filter(({ line, move }) => line === 'Question' && move === 'drop')).toHaveLength(1)
    expect(Result.getOrThrow(fold(history, null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))))

test('answering a question dropped by part replacement is refused with WrongMove', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { first, second, state: split } = yield* openSplitParts(journal)
    const subject = { line: 'Question', owner: { _tag: 'Task', key: first.task }, key: QuestionKey.make('question:scope') } as const
    const asked = yield* staffInput(journal, { ...subject, read: split.read, move: 'open', input: scopeQuestionInput })
    const revised = yield* ownerInput(journal, {
      line: 'Task', key: taskKey, read: asked.state.read, move: 'split',
      input: splitPlan(splitPart('revised-first'), second),
    })
    const answered = yield* Effect.result(ownerInput(journal, {
      ...subject, read: revised.state.read, move: 'answer',
      input: { answer: { _tag: 'ShortAnswer', text: 'Use the revised first part.' } },
    }))
    expect(answered).toMatchObject(failure('WrongMove'))
  })))))

test('opening a new question on a replacement part makes it due in questionsFor', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { first, second, state: split } = yield* openSplitParts(journal)
    const subject = { line: 'Question', owner: { _tag: 'Task', key: first.task }, key: QuestionKey.make('question:scope') } as const
    const asked = yield* staffInput(journal, { ...subject, read: split.read, move: 'open', input: scopeQuestionInput })
    const revised = yield* ownerInput(journal, {
      line: 'Task', key: taskKey, read: asked.state.read, move: 'split',
      input: splitPlan(splitPart('revised-first'), second),
    })
    const again = yield* staffInput(journal, {
      line: 'Question', owner: { _tag: 'Task', key: 'task:revised-first' }, key: 'question:again',
      read: revised.state.read, move: 'open', input: scopeQuestionInput,
    })
    expect(questionsFor(again.state, revised.state.owner)).toMatchObject([{
      owner: { _tag: 'Task', key: 'task:revised-first' }, question: { key: 'question:again' },
    }])
  })))))

test('dropping a part drops its open question with the same reason in the same transaction', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { second, state: split } = yield* openSplitParts(journal)
    const subject = { line: 'Question', owner: { _tag: 'Task', key: second.task }, key: QuestionKey.make('question:second') } as const
    const asked = yield* staffInput(journal, {
      ...subject, read: split.read, move: 'open',
      input: { to: { _tag: 'Human' }, text: 'What belongs to the second part?', expects: { _tag: 'ShortAnswer' } },
    })
    const why = 'The sender retires this part.'
    const dropped = yield* staffInput(journal, {
      line: 'Task', key: second.task, read: asked.state.read, move: 'drop', input: { why },
    })
    expect(dropped.state.tasks.get(second.task)?.phase).toMatchObject({ _tag: 'Dropped', why })
    expect(dropped.following).toMatchObject([
      { ...subject, from: 'Open', move: 'drop', number: dropped.event.number + 1, input: { why } },
    ])
    expect(dropped.state.tasks.get(second.task)?.questions.get(subject.key)?.state).toMatchObject({ _tag: 'Dropped', why })
    expect(questionsFor(dropped.state, dropped.state.owner)).toEqual([])
    expect(questionsFor(dropped.state, session)).toEqual([])
    const history = yield* journal.eventsAfter(ReadPosition.make(0))
    expect(history.slice(-2).map(({ line, move }) => [line, move])).toEqual([['Task', 'drop'], ['Question', 'drop']])
    expect(Result.getOrThrow(fold(history, null, journalGuidance(journal).snapshot()))).toEqual(dropped.state)
  })))))

test('answering a question dropped when its owning part was dropped is refused with WrongMove', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { second, state: split } = yield* openSplitParts(journal)
    const subject = { line: 'Question', owner: { _tag: 'Task', key: second.task }, key: QuestionKey.make('question:second') } as const
    const asked = yield* staffInput(journal, {
      ...subject, read: split.read, move: 'open',
      input: { to: { _tag: 'Human' }, text: 'What belongs to the second part?', expects: { _tag: 'ShortAnswer' } },
    })
    const dropped = yield* staffInput(journal, {
      line: 'Task', key: second.task, read: asked.state.read, move: 'drop',
      input: { why: 'The sender retires this part.' },
    })
    const answered = yield* Effect.result(ownerInput(journal, {
      ...subject, read: dropped.state.read, move: 'answer',
      input: { answer: { _tag: 'ShortAnswer', text: 'Too late.' } },
    }))
    expect(answered).toMatchObject(failure('WrongMove'))
  })))))

const pausedPendingDropWithQuestion = (journal: Journal) => Effect.gen(function* () {
  const working = (yield* toWorking(journal)).state
  const subject = { line: 'Question', owner: { _tag: 'Task', key: taskKey }, key: QuestionKey.make('question:drop') } as const
  const input = { to: { _tag: 'Human' }, text: 'Should this work continue?', expects: { _tag: 'ShortAnswer' } } as const
  const asked = (yield* staffInput(journal, { ...subject, read: working.read, move: 'open', input })).state
  const requested = (yield* ownerInput(journal, {
    ...taskLine, read: asked.read, move: 'drop',
    input: { why: 'The intended work has changed.' },
  })).state
  const paused = (yield* observeSession(journal, requested, session.key, 'Paused')).state
  return { subject, paused }
})

test('closing a pending drop on session end drops the task’s open question in the same append', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { subject, paused } = yield* pausedPendingDropWithQuestion(journal)
    const ended = yield* observeSession(journal, paused, session.key, 'Ended')
    expect(ended.following).toMatchObject([
      { key: taskKey, move: 'close' },
      { ...subject, from: 'Open', move: 'drop', input: { why: 'The intended work has changed.' } },
    ])
    expect(ended.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Dropped', observed: { _tag: 'None' }, found: { _tag: 'None' },
    })
    expect(ended.state.tasks.get(taskKey)?.questions.get(subject.key)?.state).toMatchObject({
      _tag: 'Dropped', why: 'The intended work has changed.',
    })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(ended.state)
  })))))

test('answering a question dropped when session end closed a pending drop is refused with WrongMove', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { subject, paused } = yield* pausedPendingDropWithQuestion(journal)
    const ended = yield* observeSession(journal, paused, session.key, 'Ended')
    expect(yield* Effect.result(ownerInput(journal, {
      ...subject, read: ended.state.read, move: 'answer',
      input: { answer: { _tag: 'ShortAnswer', text: 'Too late.' } },
    }))).toMatchObject(failure('WrongMove'))
  })))))
