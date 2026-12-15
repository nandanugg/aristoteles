import { describe, expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import {
  Address, Brief, CommandOutcome, ContractText, Direction, DutyText, Evidence, EventNumber, FilePath, Found, Introduction,
  LineNumber, Lines, Markdown, Name, Owner, PartDraft, PartitionDraft, PartOrder, Project, Proposal, ProposalEvent, ProposalKey,
  QuestionEvent, QuestionKey, QuoteText, Rationale, RelayedAct, RelayedActKey, Role, RoleKey, Staff, StaffSessionKey,
  Summary, Task, TaskEvent, TaskKey, Timestamp, TokenCount, Words,
  taskPromptCriteria, type ActMove, type Of,
} from '../../core/schema/project.ts'
import { noHistory } from '../../core/state/history.ts'
import { journalGuidance, type Journal } from '../../core/services/project.ts'
import { Authority, submit } from '../../core/actions/project.ts'
import { readOpenProject, startChild } from '../../core/actions/staff-session.ts'
import { recordTaskCommands } from '../../core/actions/task.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, startFixtureSession, withJournal,
} from '../../src/store/project.probe.ts'
import {
  actEffectLines, actMoveWords, backEffectLines, dropEffectLines, finishedTaskLineWords, finishedTimeWords,
  historyTimeWords, pipelineCardLabelWords,
  pipelineDiffFieldWords, pipelineDiffLabels, pipelineDiffMarkedWords, pipelineHeaderWords, pipelineRiskWords,
  pipelineStageWords, pipelineStandardFieldLabelWords, proposalStateWords, projectIntroductionWords, projectTaskWords,
  recheckingWords, relayedActWords, sessionUpdateWords, sidebarAlertEventWords, sidebarHeadingWords,
  sidebarThemeOptions, staffInstructionLabel, staffInstructionWords, staffLivenessCardWords, taskEventWords,
  taskFixWords, taskProblemWords, taskRaisedWaitsWords,
  roleEffectLines, splitEffectLines, tellHostWords, withStaffBrief, workCanvasQueuedMoreWords, workCanvasRemovedRoleWords,
  workCanvasWaitsForWords, workCanvasWorkingStackWords,
} from './project.ts'
import { direction, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import {
  activateTasks, artifactQuote, draftFor, promptDirection, resultInput, reviewAs, taskKey, toWorking,
} from '../../src/store/task.probe.ts'

const reviewing = (retryCount: number) => Schema.decodeUnknownSync(Proposal)({
  key: 'proposal:review', subject: { _tag: 'Onboarding', value: direction },
  questions: [], basis: { _tag: 'None' }, proposer: { _tag: 'Human' }, retryCount,
  returnedAfterMajor: { _tag: 'None' },
  phase: { _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: 1 } }, changedIn: 2,
})

test('a first review is Assessing; a review after a send-back is Revising', () => {
  expect(proposalStateWords(reviewing(0))).toBe('Assessing')
  expect(proposalStateWords(reviewing(1))).toBe('Revising')
})

test('tell-the-host wording covers every page variant and optional decision list', () => {
  expect(tellHostWords('decide')).toBe('Tell the host what you decide.')
  expect(tellHostWords('decide', [])).toBe('Tell the host what you decide.')
  expect(tellHostWords('decide', ['a', 'b'])).toBe('Tell the host what you decide: a, b.')
  expect(tellHostWords('raise')).toBe('Tell the host what you decide about this raise.')
  expect(tellHostWords('raise', [])).toBe('Tell the host what you decide about this raise.')
  expect(tellHostWords('raise', ['drop the task']))
    .toBe('Tell the host what you decide about this raise: drop the task.')
  expect(tellHostWords('change')).toBe('Tell the host what to change.')
  expect(tellHostWords('changeAnything')).toBe('To change anything, tell the host.')
  expect(tellHostWords('answer')).toBe('To answer, tell the host.')
  expect(tellHostWords('settleDrop')).toBe('Tell the host what you found to settle the drop.')
})

const introduction = (member: Staff) => withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(path)
  const opened = yield* create(journal, [], member)
  yield* startFixtureSession(journal, opened.state, session)
  const project = yield* readOpenProject(journal)
  const live = project.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Expected a live session')
  return String(projectIntroductionWords(project, journalGuidance(journal).snapshot(), live, project.read))
}))))

test('the custom instruction wording is one label with Present text or None', () => {
  const text = 'Keep each answer under 200 lines.'
  const present = Schema.decodeUnknownSync(Staff)({ ...staff, brief: { _tag: 'Present', text } })
  const none = Schema.decodeUnknownSync(Staff)({ ...staff, brief: { _tag: 'None' } })
  expect(staffInstructionLabel).toBe('Custom instruction')
  expect(staffInstructionWords(present)).toBe(text)
  expect(staffInstructionWords(none)).toBe('None')
  expect(withStaffBrief('Prompt', present)).toBe(`Prompt\n\nCustom instruction: ${text}`)
  expect(withStaffBrief('Prompt', none)).toBe('Prompt')
})

test('a Present staff brief prints its custom instruction in the session introduction', async () => {
  const text = 'Keep each answer under 200 lines.'
  const member = Schema.decodeUnknownSync(Staff)({ ...staff, brief: { _tag: 'Present', text } })
  const intro = await introduction(member)
  expect(intro).toContain(`Custom instruction: ${text}`)
})

test('a None staff brief prints no custom instruction and adds no blank line', async () => {
  const text = 'Keep each answer under 200 lines.'
  const present = await introduction(Schema.decodeUnknownSync(Staff)({
    ...staff, brief: { _tag: 'Present', text },
  }))
  const none = await introduction(Schema.decodeUnknownSync(Staff)({
    ...staff, brief: { _tag: 'None' },
  }))
  expect(none).not.toContain('Custom instruction')
  expect(present.split('\n').filter((line) => line !== `Custom instruction: ${text}`).join('\n')).toBe(none)
})

test('relayed act words name every new move and state the applied event without a risk line', async () => {
  const project = await withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    return (yield* create(journal)).state
  }))))
  const proposal = ProposalKey.make('proposal:example')
  expect(actMoveWords({ _tag: 'Start' })).toBe('Accept and activate the onboarding drafts')
  expect(actMoveWords({ _tag: 'Remove', proposal, why: Rationale.make('It is not needed.') }))
    .toBe('Remove proposal proposal:example: It is not needed.')
  expect(actMoveWords({
    _tag: 'AddBudget', task: TaskKey.make('task:example'),
    value: { tokens: { _tag: 'Limited', max: TokenCount.make(50) }, minutes: { _tag: 'Unlimited' } },
  })).toBe('Add budget to task task:example')
  const act = Schema.decodeUnknownSync(RelayedAct)({
    key: 'act:example', move: { _tag: 'Start' }, words: 'The owner started the project.',
    relayedBy: 'session:' + '1'.repeat(32), askedIn: 2,
    phase: { _tag: 'Applied', in: 4 }, changedIn: 2,
  })
  const words = relayedActWords(project, act)
  expect(words).toContain('Relayed act act:example · Applied')
  expect(words).toContain('Move: Accept and activate the onboarding drafts')
  expect(words).toContain('Applied in event 4')
  expect(words).not.toContain('Risk')
  expect(words).not.toContain('Asked')
})

const finding = (tag: 'Finished' | 'NotStarted' | 'Partly') => ({ _tag: tag, evidence: [artifactQuote] }) as const
const reviewDirection = Schema.decodeUnknownSync(Direction)({
  ...direction, standards: [],
  ...stagesAndRelations(direction, ['First', 'Second'].map((name) => ({ name, role: direction.stages[0]!.role }))),
})
const reviewPart = (key: string) => ({
  task: TaskKey.make('task:' + key),
  name: 'Part ' + key,
  summary: { lead: 'Complete the part.', points: ['It fits one attempt.'] },
  brief: 'Complete the part.',
  stage: 'First',
  reviewer: 'role:pipeline',
  order: { _tag: 'Independent' as const },
  why: 'This part fits one attempt.',
  labels: [],
  artifact: { _tag: 'None' as const },
})
const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) => Effect.gen(function* () {
  const live = project.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Expected the bound session')
  const line = { line: 'Task' as const, key }
  const working = (yield* staffInput(journal, { ...line, read: project.read, move: 'next', input: {} }, live)).state
  const reported = (yield* staffInput(journal, {
    ...line, read: working.read, move: 'next',
    input: {
      attempt: 1, answer: 'Result',
      files: [{
        path: String(key) + '.txt',
        image: { _tag: 'Present' as const, contents: '7' },
        changed: [{ first: 1, last: 1 }],
      }],
    },
  }, live)).state
  const ready = (yield* recordTaskCommands(journal, key, reported.read, [])).state
  const review = (yield* startChild(journal, ready, key, live, 'Review')).state
  return (yield* submit(journal, {
    ...line, read: review.read, move: 'review', input: { findings: { outcomes: [], notes: [] } },
  }).pipe(Effect.provideService(Authority, {
    actor: Effect.succeed(reviewAs(review, line, live)),
  }))).state
})
const parentReviewDrop = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  let project = yield* activateTasks(journal, opened.state, reviewDirection)
  const parentKey = TaskKey.make('task:review-parent')
  const { key, ...draft } = draftFor(project, parentKey, host, pipeline)
  project = (yield* ownerInput(journal, {
    read: project.read, line: 'Task', key, move: 'open',
    input: {
      _tag: 'Partition', ...draft,
      partition: {
        why: 'Separate the work by purpose.',
        reviewFit: 'The handoff can be reviewed in one pass.',
        parts: [reviewPart('review-first'), reviewPart('review-second')],
      },
    },
  })).state
  project = yield* finishPart(journal, project, TaskKey.make('task:review-first'))
  project = yield* finishPart(journal, project, TaskKey.make('task:review-second'))
  const collected = project.tasks.get(parentKey)?.phase
  if (collected?._tag !== 'Reviewing') throw new Error('Expected the collected parent review')
  const live = project.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Expected the bound session')
  if (collected.assignment._tag !== 'Assigned')
    project = (yield* startChild(journal, project, parentKey, live, 'Review')).state
  const actor = reviewAs(project, { line: 'Task', key: parentKey }, live)
  const before = project.read
  const requested = (yield* ownerInput(journal, {
    read: before, line: 'Task', key: parentKey, move: 'drop',
    input: { why: 'The parent review is no longer needed.' },
  })).state
  const drop = (yield* journal.eventsAfter(before)).find((event) =>
    event.line === 'Task' && event.key === parentKey && event.move === 'drop')
  if (drop === undefined) throw new Error('Missing the parent drop event')
  return { requested, live, parentKey, actor, drop }
})

test('sessionUpdateWords renders a parent Reviewing drop event as drop requested while the task is Requested', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { requested, live, drop } = yield* parentReviewDrop(journal)
    const words = String(sessionUpdateWords(requested, live, drop))
    expect(words).toContain('drop requested')
    expect(words).not.toContain('drop recorded')
  })))),
)

test('sessionUpdateWords renders a parent Reviewing drop event as drop requested after stopped confirmation lands Dropped', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { requested, live, parentKey, actor, drop } = yield* parentReviewDrop(journal)
    const stopped = (yield* submit(journal, {
      read: requested.read, line: 'Task', key: parentKey, move: 'stopped',
      input: { _tag: 'Review', queuedIn: actor.queuedIn, found: finding('Finished') },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))).state
    const words = String(sessionUpdateWords(stopped, live, drop))
    expect(words).toContain('drop requested')
    expect(words).not.toContain('drop recorded')
  })))),
)

test('sessionUpdateWords renders a leaf Reviewing drop event as drop recorded', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal)).state
    const live = working.sessions.get(session.key)
    if (live?._tag !== 'Live') throw new Error('Expected the bound session')
    const reported = (yield* staffInput(journal, resultInput(working.read))).state
    const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
    const assigned = (yield* startChild(journal, ready, taskKey, live, 'Review')).state
    const before = assigned.read
    const dropped = (yield* ownerInput(journal, {
      line: 'Task', key: taskKey, read: before, move: 'drop',
      input: { why: 'The leaf review is no longer needed.', found: finding('Finished') },
    })).state
    const drop = (yield* journal.eventsAfter(before)).find((event) =>
      event.line === 'Task' && event.key === taskKey && event.move === 'drop')
    if (drop === undefined) throw new Error('Missing the leaf drop event')
    const words = String(sessionUpdateWords(dropped, live, drop))
    expect(words).toContain('drop recorded')
    expect(words).not.toContain('drop requested')
  })))),
)

const observedRule = {
  _tag: 'Rule' as const, name: 'Observed marker', brief: 'Observe the live artifact.',
  verification: { _tag: 'Command' as const, text: 'cat marker' },
  knownBreaks: [],
  examples: { holds: [{ _tag: 'MadeUp' as const, text: 'Observed.' }], breaks: [{ _tag: 'MadeUp' as const, text: 'Not observed.' }] },
}
const commandDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((value) => ({
    ...value, rules: [{ ...value.rules[0]! }, observedRule],
  })),
})
const passingCommandOutcome = Schema.decodeUnknownSync(CommandOutcome)({
  _tag: 'Holds',
  criterion: observedRule,
  evidence: {
    source: { _tag: 'None' },
    observed: { _tag: 'CommandOutput', command: { _tag: 'Command', text: 'cat marker' }, exit: 0, stdout: 'ok', stderr: '' },
  },
})

test('projectTaskWords formats a parent’s collected command outcomes with (source <partKey> at <changedIn>)', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    let project = yield* activateTasks(journal, opened.state, commandDirection)
    const parentKey = TaskKey.make('task:command-parent')
    const firstKey = TaskKey.make('task:command-first')
    const secondKey = TaskKey.make('task:command-second')
    const { key, ...draft } = draftFor(project, parentKey, host, pipeline)
    project = (yield* ownerInput(journal, {
      read: project.read, line: 'Task', key, move: 'open',
      input: {
        _tag: 'Partition', ...draft,
        partition: {
          why: 'Separate the work by purpose.',
          reviewFit: 'The handoff can be reviewed in one pass.',
          parts: [
            { ...reviewPart('command-first'), task: firstKey, stage: 'Write' },
            { ...reviewPart('command-second'), task: secondKey, stage: 'Write' },
          ],
        },
      },
    })).state
    for (const partKey of [firstKey, secondKey] as const) {
      const live = project.sessions.get(session.key)
      if (live?._tag !== 'Live') throw new Error('Expected the bound session')
      const line = { line: 'Task' as const, key: partKey }
      const working = (yield* staffInput(journal, { ...line, read: project.read, move: 'next', input: {} }, live)).state
      const reported = (yield* staffInput(journal, {
        ...line, read: working.read, move: 'next',
        input: {
          attempt: 1, answer: 'Result',
          files: [{
            path: `${partKey}.txt`,
            image: { _tag: 'Present' as const, contents: '7' },
            changed: [{ first: 1, last: 1 }],
          }],
        },
      }, live)).state
      const ready = (yield* recordTaskCommands(journal, partKey, reported.read, [passingCommandOutcome])).state
      const review = (yield* startChild(journal, ready, partKey, live, 'Review')).state
      project = (yield* submit(journal, {
        ...line, read: review.read, move: 'review',
        input: {
          findings: {
            outcomes: taskPromptCriteria(review, review.tasks.get(partKey)!).map((criterion) =>
              ({ _tag: 'Holds' as const, criterion, evidence: passingCommandOutcome.evidence })),
            notes: [],
          },
        },
      }).pipe(Effect.provideService(Authority, {
        actor: Effect.succeed(reviewAs(review, line, live)),
      }))).state
    }
    const words = projectTaskWords(project, project.tasks.get(parentKey)!)
    for (const partKey of [firstKey, secondKey] as const)
      expect(words).toContain(`(source ${partKey} at ${project.tasks.get(partKey)!.changedIn})`)
  })))),
)

test('pipeline words cover stage labels, header plurals, cards, risk and diff lines', () => {
  expect(pipelineStageWords('Drafting')).toBe('Drafting')
  expect(pipelineStageWords('Reviewing')).toBe('Reviewing')
  expect(pipelineStageWords('WaitingForOwner')).toBe('Waits for you')
  expect(String(pipelineHeaderWords(0, 0))).toBe('Pipeline · 0 changes')
  expect(String(pipelineHeaderWords(1, 0))).toBe('Pipeline · 1 change')
  expect(String(pipelineHeaderWords(1, 1))).toBe('Pipeline · 1 change · 1 wait for you')
  expect(String(pipelineHeaderWords(3, 2))).toBe('Pipeline · 3 changes · 2 waits for you')
  expect(pipelineCardLabelWords('Direction', 'Delivery', 'Lead', 'Major — Reason.'))
    .toBe('Direction · Delivery · by Lead · Major — Reason.')
  expect(pipelineRiskWords({ _tag: 'Minor' })).toBe('Minor')
  expect(pipelineRiskWords({ _tag: 'Major', why: Rationale.make('Reason.') })).toBe('Major — Reason.')
  expect(pipelineStandardFieldLabelWords('Evidence', 'summary')).toBe('Standard Evidence summary')
  expect(String(pipelineDiffFieldWords(pipelineDiffLabels.source, 'Local'))).toBe('Source: Local')
  expect(pipelineDiffMarkedWords('remove', 'Old line')).toBe('− Old line')
})

test('sidebar words cover headings, theme labels, alert event words and finished lines', () => {
  expect(sidebarHeadingWords).toBe('Finished tasks and display')
  expect(sidebarThemeOptions.map(({ value, label }) => [value, label])).toEqual([
    ['system', 'System'], ['light', 'Light'], ['dark', 'Dark'],
  ])
  expect(sidebarAlertEventWords).toEqual({
    you: 'Something waits for you',
    down: 'A staff member stops answering',
    raise: 'A task is raised',
    ticket: 'A ticket is finished',
  })
  expect(finishedTaskLineWords('Delivery', 0)).toBe(`Delivery · ${finishedTimeWords(0)}`)
})

const workerKey = TaskKey.make('task:worker')
const partKey = TaskKey.make('task:part')
const historyKey = TaskKey.make('task:history')

const role = (key: 'host' | 'pipeline' | 'worker', name: string) =>
  Schema.decodeUnknownSync(Role)({
    key: 'role:' + key, name, icon: `https://example.test/roles/${key}.svg`,
  })
const hostRole = role('host', 'Host')
const pipelineRole = role('pipeline', 'Pipeline')
const workerRole = role('worker', 'Worker')

const taskDirection = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction', source: { _tag: 'Local' }, name: 'Delivery',
  summary: { lead: 'Ship the change.', points: ['Keep it small.'] },
  brief: 'Ship the change well.',
  stages: [{ name: 'Make', role: workerRole.key, brief: 'Do the work.', where: { _tag: 'Project' } }],
  relations: [], standards: [],
  artifacts: [{ name: 'Report', brief: 'A written report.', access: 'Read', count: 'One' }],
})
const laterTaskDirection = Schema.decodeUnknownSync(Direction)({ ...taskDirection, artifacts: [] })

const taskResponsibility = {
  number: 1,
  value: {
    summary: { lead: 'Do the work.', points: ['Leave a clear result.'] },
    introduction: 'Work carefully.',
    duties: ['Do the work.'],
  },
}
const taskAttempt = {
  number: 1,
  actor: { _tag: 'Session', key: 'session:' + '1'.repeat(32) },
  where: 'Session',
  feedback: { _tag: 'None' },
  contract: { _tag: 'None' },
  retryLimit: 1,
  operations: [],
}
const taskAttemptResult = {
  _tag: 'Attempt', answer: 'Result', files: [], reportedIn: 2,
  attempt: taskAttempt, found: { _tag: 'None' }, state: { _tag: 'None' },
}
const taskQuote = {
  source: { _tag: 'None' },
  observed: {
    _tag: 'Quote', file: 'output', lines: { first: 1, last: 1 }, text: '7',
  },
}

const taskFields = (key: string, name: string) => ({
  key, name,
  summary: { lead: `${name} is done.`, points: ['It leaves a clear result.'] },
  brief: 'A brief only staff read.',
  stage: 'Make',
  reviewer: pipelineRole.key,
  responsibility: taskResponsibility,
  direction: { number: 1, value: taskDirection },
  reviewerResponsibility: taskResponsibility,
  labels: [],
  artifact: { _tag: 'None' },
  run: { _tag: 'None' },
  questions: [],
  retryCount: 0,
  automaticRetry: { _tag: 'Available' },
  changedIn: 1,
})

const taskSent = {
  _tag: 'Sent', feedback: { _tag: 'None' }, previous: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
}
const raisedTaskPhase = (cause: unknown) => ({
  _tag: 'Raised', attempt: { _tag: 'None' }, cause, fix: { _tag: 'Unassessed' },
  found: { _tag: 'None' }, retained: { _tag: 'NoResult' },
})
const budgetRaised = raisedTaskPhase({ _tag: 'Budget', why: 'The run spent its budget.' })
const briefRaised = raisedTaskPhase({ _tag: 'Brief', why: 'The part is too big.' })
const taskReady = (basis: unknown = { _tag: 'None' }) => ({
  _tag: 'ReadyToReview', result: taskAttemptResult, basis,
})

const leaf = (key: string, name: string, phase: unknown) =>
  Schema.decodeUnknownSync(Task)({ ...taskFields(key, name), work: { _tag: 'Leaf' }, phase })

const parent = (
  key: string, name: string, partKeys: readonly string[], phase: unknown,
  previous: readonly string[] = [],
) => Schema.decodeUnknownSync(Task)({
  ...taskFields(key, name),
  work: {
    _tag: 'Parent',
    partition: {
      why: 'The parts are separate.',
      reviewFit: 'One review checks both.',
      parts: partKeys.map((task) => ({
        task, order: { _tag: 'Independent' }, why: 'It can run alone.',
      })),
    },
    previous,
    acceptedIn: 1,
  },
  phase,
})

const projectOf = (tasks: readonly Task[], proposals: readonly Proposal[] = []) =>
  Schema.decodeUnknownSync(Project)({
    owner: { _tag: 'Human' },
    roles: { host: hostRole, pipeline: pipelineRole, work: [workerRole], removed: [] },
    openedIn: 1,
    proposals: proposals.map((item) => Schema.encodeSync(Proposal)(item)),
    sessions: [], tasks: tasks.map((task) => Schema.encodeSync(Task)(task)),
    questions: [], acts: [],
    phase: { _tag: 'Started', approvedIn: 1, files: [], artifacts: [], startedIn: 1 },
    changedIn: 20, read: 20,
  })

const recheckTask = (
  direction: Direction, basisDirection: Direction, basisNumber: number,
  changed: readonly unknown[] = [], removed: readonly unknown[] = [],
) => Schema.decodeUnknownSync(Task)({
  ...taskFields('task:recheck', 'Rechecked'),
  direction: { number: 1, value: direction },
  work: { _tag: 'Leaf' },
  phase: taskReady({
    _tag: 'Recheck', outcomes: [], doneIn: 1,
    direction: { number: basisNumber, value: basisDirection },
    changed, removed,
  }),
})

test('a recheck names the criteria it must judge or lost', () => {
  const task = recheckTask(taskDirection, taskDirection, 1, [
    { _tag: 'Direction', name: 'Name the report', brief: 'Name it.' },
  ], [
    { _tag: 'Direction', name: 'Old rule', brief: 'It is gone.' },
  ])
  const project = projectOf([task])
  expect(recheckingWords(project, task)).toBe('Rechecking · Name the report, Old rule')
})

test('a recheck with no changed criterion names a removed artifact', () => {
  const task = recheckTask(taskDirection, laterTaskDirection, 2)
  const project = projectOf([task])
  expect(recheckingWords(project, task)).toBe('Rechecking · artifact Report')
})

test('a recheck with no changed criterion or removed artifact names the direction version', () => {
  const task = recheckTask(laterTaskDirection, laterTaskDirection, 2)
  const project = projectOf([task])
  expect(recheckingWords(project, task)).toBe('Rechecking · direction version 2')
})

test('a task that is not rechecking has no recheck words', () => {
  const task = leaf('task:plain', 'Plain', taskSent)
  const project = projectOf([task])
  expect(recheckingWords(project, task)).toBeUndefined()
})

const fixProposal = (key: string, task: Of<typeof TaskKey>) =>
  Schema.decodeUnknownSync(Proposal)({
    key,
    subject: { _tag: 'Fix', task, value: taskDirection },
    questions: [], basis: { _tag: 'None' }, proposer: { _tag: 'Human' }, retryCount: 0,
    returnedAfterMajor: { _tag: 'None' },
    phase: { _tag: 'WaitingForOwner', queuedIn: 1, review: { _tag: 'None' } },
    changedIn: 2,
  })

test('a fix proposal waiting for the owner words its waiting state', () => {
  const workKey = TaskKey.make('task:fix')
  const task = leaf(workKey, 'Fix wait', budgetRaised)
  const project = projectOf([task], [fixProposal('proposal:fix', workKey)])
  expect(taskFixWords(project, task)).toBe('Fix proposal · Ready · waits for you')
})

test('an unassessed work raise says the pipeline is assessing', () => {
  const task = Schema.decodeUnknownSync(Task)({
    ...taskFields('task:assessed', 'Raised work'),
    work: { _tag: 'Leaf' },
    phase: {
      _tag: 'Raised', attempt: { _tag: 'None' },
      cause: { _tag: 'Work', reason: 'Tries', evidence: [taskQuote] },
      fix: { _tag: 'Unassessed' }, found: { _tag: 'None' },
      retained: { _tag: 'Retained', result: taskAttemptResult, outcomes: [], feedback: { _tag: 'None' } },
    },
  })
  const project = projectOf([task])
  expect(taskFixWords(project, task)).toBe('The pipeline is assessing the raise.')
})

test('a raised budget task has no fix words', () => {
  const task = leaf('task:budget', 'Budget work', budgetRaised)
  const project = projectOf([task])
  expect(taskFixWords(project, task)).toBeUndefined()
})

test('a raised root task waits for the owner', () => {
  const task = leaf('task:budget', 'Budget work', budgetRaised)
  const project = projectOf([task])
  expect(taskRaisedWaitsWords(project, task)).toBe('Waits for you')
})

test('a raised part waits for its parent role', () => {
  const part = leaf(partKey, 'Part', briefRaised)
  const root = parent(workerKey, 'Ticket', [partKey], {
    _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
  })
  const project = projectOf([root, part])
  expect(taskRaisedWaitsWords(project, part)).toBe('Waits for Worker')
})

test('a raised assessed task waits for the pipeline', () => {
  const task = Schema.decodeUnknownSync(Task)({
    ...taskFields('task:assessed', 'Raised work'),
    work: { _tag: 'Leaf' },
    phase: {
      _tag: 'Raised', attempt: { _tag: 'None' },
      cause: { _tag: 'Work', reason: 'Tries', evidence: [taskQuote] },
      fix: { _tag: 'Unassessed' }, found: { _tag: 'None' },
      retained: { _tag: 'Retained', result: taskAttemptResult, outcomes: [], feedback: { _tag: 'None' } },
    },
  })
  const project = projectOf([task])
  expect(taskRaisedWaitsWords(project, task)).toBe('Waits for Pipeline')
})

test('a task that is not raised has no raised waits', () => {
  const task = leaf('task:plain', 'Plain', taskSent)
  const project = projectOf([task])
  expect(taskRaisedWaitsWords(project, task)).toBeUndefined()
})

const taskEvent = (number: number, rest: Record<string, unknown>) =>
  Schema.decodeUnknownSync(TaskEvent)({
    number, actor: { _tag: 'Human' }, read: Math.max(0, number - 1),
    at: '2026-12-15T10:00:00.000Z', line: 'Task', key: historyKey,
    ...rest,
  })

const openInput = {
  _tag: 'Brief',
  name: 'Check the report',
  summary: { lead: 'Check the report.', points: ['It names the result.'] },
  brief: 'Check the report.',
  stage: 'Make',
  reviewer: pipelineRole.key,
  direction: { kind: 'Direction', name: 'Delivery', number: 1 },
  labels: [], artifact: { _tag: 'None' }, run: { _tag: 'None' },
}

test('history words an open brief as Sent', () => {
  const event = taskEvent(1, { from: null, move: 'open', input: openInput })
  expect(taskEventWords(event, 'Sent')).toBe('Sent')
})

test('history words a start from Sent as Started', () => {
  const event = taskEvent(2, {
    from: 'Sent', move: 'next', input: { staffedIn: 2, where: 'Session' },
  })
  expect(taskEventWords(event, 'Working')).toBe('Started')
})

test('history words a report from Working as Reported for review', () => {
  const event = taskEvent(3, {
    from: 'Working', move: 'next',
    input: { attempt: 1, answer: 'Result', files: [], found: { _tag: 'None' }, state: { _tag: 'None' } },
  })
  expect(taskEventWords(event, 'ReadyToReview')).toBe('Reported for review')
})

test('history words a review start as Review started', () => {
  const event = taskEvent(4, { from: 'ReadyToReview', move: 'next', input: { outcomes: [] } })
  expect(taskEventWords(event, 'Reviewing')).toBe('Review started')
})

test('history words a passed review as Done', () => {
  const event = taskEvent(5, {
    from: 'Reviewing', move: 'next',
    input: { findings: { outcomes: [], notes: [] }, queuedIn: 3 },
  })
  expect(taskEventWords(event, 'Done')).toBe('Done · passed review')
})

test('history words a settled drop finding in words, not its tag', () => {
  const event = taskEvent(2, {
    from: 'Dropped', move: 'drop',
    input: { why: 'Dropped.', found: { _tag: 'Finished', evidence: [taskQuote] } },
  })
  expect(taskEventWords(event, 'Dropped')).toBe('Drop settled · found finished')
})

test('history words a tracked operation status in words, not its tag', () => {
  const event = taskEvent(2, {
    from: 'Working', move: 'track',
    input: {
      kind: 'deploy', handle: 'release',
      status: { _tag: 'Succeeded' }, previous: { _tag: 'None' },
    },
  })
  expect(taskEventWords(event, 'Working')).toBe('Tracked operation · succeeded')
})

test('history words an assessment missed cause in words, not its tag', () => {
  const event = taskEvent(2, {
    from: 'Raised', move: 'assess',
    input: { missed: 'Staff', why: 'The staff missed it.' },
  })
  expect(taskEventWords(event, 'Raised')).toBe('Assessed · the staff missed it')
})

test('history words a raise reason in words, not its tag', () => {
  const event = taskEvent(2, {
    from: 'Working', move: 'raise',
    input: { attempt: 1, reason: 'TooBig', evidence: [taskQuote], found: { _tag: 'None' } },
  })
  expect(taskEventWords(event, 'Raised')).toBe('Raised · too big')
})

test('historyTimeWords formats an instant as HH:MM', () => {
  const at = Schema.decodeUnknownSync(Timestamp)(new Date(2026, 11, 15, 9, 5).toISOString())
  expect(historyTimeWords(at)).toBe('09:05')
})

test('session updates word a returned proposal with its reason', () => {
  const event = Schema.decodeUnknownSync(ProposalEvent)({
    number: 2, actor: { _tag: 'Human' }, read: 1, at: '2026-12-15T10:00:00.000Z',
    line: 'Proposal', key: ProposalKey.make('proposal:direction'),
    from: 'WaitingForOwner', move: 'sendBack', input: { why: 'Mention the local file.' },
  })
  expect(String(sessionUpdateWords(projectOf([]), session, event)))
    .toBe('Event 2 · Proposal proposal:direction returned\nMention the local file.')
})

test('session updates word an answer with the question address and answer text', () => {
  const owners = [
    [{ _tag: 'Project' }, 'project/question:example'],
    [{ _tag: 'Task', key: TaskKey.make('task:first') }, 'task:first/question:example'],
    [{ _tag: 'Proposal', key: ProposalKey.make('proposal:staffing') }, 'proposal:staffing/question:example'],
  ] as const
  for (const [owner, address] of owners) {
    const event = Schema.decodeUnknownSync(QuestionEvent)({
      number: 2, actor: { _tag: 'Human' }, read: 1, at: '2026-12-15T10:00:00.000Z',
      line: 'Question', owner, key: QuestionKey.make('question:example'),
      from: 'Open', move: 'answer', input: { answer: { _tag: 'ShortAnswer', text: 'Use the local wording.' } },
    })
    const words = String(sessionUpdateWords(projectOf([]), session, event))
    expect(words).toContain('Event 2 · Answer to ' + address)
    expect(words).toContain('Use the local wording.')
  }
})

for (const [reason, words] of [
  ['Interference', 'something interfered with the work'],
  ['Misses', 'the result missed the rule again'],
] as const)
  test('raised task problem words name ' + reason + ' in words', () => {
    const task = leaf('task:raised', 'Raised work',
      raisedTaskPhase({ _tag: 'Work', reason, evidence: [taskQuote] }))
    expect(taskProblemWords(task)).toEqual([Rationale.make(words)])
  })

test('canvas wait wording names the owner or the acting role', () => {
  expect(workCanvasWaitsForWords(null)).toBe('Waits for you')
  expect(workCanvasWaitsForWords('Checker')).toBe('Waits for Checker')
})

test('canvas working stack wording names the working count', () => {
  expect(workCanvasWorkingStackWords(3)).toBe('3 working')
})

test('canvas queued stack wording names the hidden queued count', () => {
  expect(workCanvasQueuedMoreWords(2)).toBe('+2 more queued')
})

test('canvas removed role wording names the finishing task count', () => {
  expect(workCanvasRemovedRoleWords(1)).toBe('Removed · finishing 1 task')
  expect(workCanvasRemovedRoleWords(3)).toBe('Removed · finishing 3 tasks')
})


test('staff liveness card words state the quiet warning', () => {
  const since = Schema.decodeUnknownSync(Timestamp)(new Date(2026, 11, 15, 9, 5).toISOString())
  expect(staffLivenessCardWords({ _tag: 'Quiet', since })).toBe('Quiet since 09:05 · check that staff')
})

test('staff liveness card words state the gone warning', () => {
  const since = Schema.decodeUnknownSync(Timestamp)(new Date(2026, 11, 15, 9, 5).toISOString())
  expect(staffLivenessCardWords({ _tag: 'Gone', since }))
    .toBe('Stops answering since 09:05 · check the pane or thread')
})

test('staff liveness card words are empty for an active staff', () => {
  const at = Schema.decodeUnknownSync(Timestamp)(new Date(2026, 11, 15, 9, 5).toISOString())
  expect(staffLivenessCardWords({ _tag: 'Active', at })).toBeUndefined()
})

// Relayed act effect-line wording (moved from the removed old-screen project-act test).
const why = (text: string) => Rationale.make(text)

const partition = PartitionDraft.make({
  why: why('The brief names two separate chores.'),
  reviewFit: why('Each chore has its own rule to check.'),
  parts: [
    PartDraft.make({
      task: TaskKey.make('task:draft'), name: Name.make('Draft the plan'),
      summary: Summary.make({ lead: Words.make('Write the plan for the change.'), points: [Words.make('It names every changed file.')] }),
      brief: Brief.make('Write the plan for the change.'), stage: Name.make('Build'), reviewer: RoleKey.make('role:pipeline'),
      order: PartOrder.make({ _tag: 'Independent' }), why: why('It needs no earlier part.'), labels: [], artifact: { _tag: 'None' },
    }),
    PartDraft.make({
      task: TaskKey.make('task:check'), name: Name.make('Check the plan'),
      summary: Summary.make({ lead: Words.make('Check the plan against the guide.'), points: [Words.make('It names any unmet rule.')] }),
      brief: Brief.make('Check the plan against the guide.'), stage: Name.make('Check'), reviewer: RoleKey.make('role:pipeline'),
      order: PartOrder.make({
        _tag: 'Serial', after: [TaskKey.make('task:draft')], needs: 'Result',
      }),
      why: why('It reads the plan the first part writes.'), labels: [], artifact: { _tag: 'None' },
    }),
  ],
})

describe('a split move', () => {
  test('names every part with its own summary, stage, order and why', () => {
    const lines = splitEffectLines(
      partition,
      (task: Of<typeof TaskKey>) => task === 'task:draft' ? 'Draft the plan' : task,
    )
    const text = lines.join('\n')

    expect(text).toContain('Why split: The brief names two separate chores.')
    expect(text).toContain('Fits the review: Each chore has its own rule to check.')
    expect(text).toContain('1. Draft the plan · Build · Independent · summary: Write the plan for the change. It names every changed file. · why: It needs no earlier part.')
    expect(text).toContain('2. Check the plan · Check · Serial · after Draft the plan · needs Result · summary: Check the plan against the guide. It names any unmet rule. · why: It reads the plan the first part writes.')
  })
})

const quote = Schema.decodeUnknownSync(Evidence)({
  source: { _tag: 'None' },
  observed: {
    _tag: 'Quote', file: FilePath.make('src/board.ts'),
    lines: Lines.make({ first: LineNumber.make(4), last: LineNumber.make(5) }),
    text: QuoteText.make('export const done = true'),
  },
})

describe('a drop move', () => {
  test('names the finding and the evidence the drop rests on', () => {
    const move = {
      _tag: 'Drop', task: TaskKey.make('task:draft'), why: why('The work moved to another task.'),
      found: Found.make({ _tag: 'Partly', evidence: [quote] }),
    } satisfies Extract<Of<typeof ActMove>, { readonly _tag: 'Drop' }>
    const text = dropEffectLines('Draft the plan', move).join('\n')

    expect(text).toContain('Drop Draft the plan: The work moved to another task.')
    expect(text).toContain('Found: Partly')
    expect(text).toContain('src/board.ts:4–5 · export const done = true')
  })

  test('says so when the drop reports no finding', () => {
    const move = {
      _tag: 'Drop', task: TaskKey.make('task:draft'), why: why('The task is no longer needed.'),
      found: { _tag: 'None' } as const,
    } satisfies Extract<Of<typeof ActMove>, { readonly _tag: 'Drop' }>

    expect(dropEffectLines('Draft the plan', move).join('\n')).toContain('Found: no finding reported.')
  })
})

const owner = Owner.make({ _tag: 'Human' })
const actHostRole = Schema.decodeUnknownSync(Role)({
  key: 'role:host', name: 'Host', icon: 'https://example.test/icons/host.svg',
})
const actPipelineRole = Schema.decodeUnknownSync(Role)({
  key: 'role:pipeline', name: 'Pipeline', icon: 'https://example.test/icons/pipeline.svg',
})
const project = Schema.decodeUnknownSync(Project)({
  owner, roles: { host: actHostRole, pipeline: actPipelineRole, work: [], removed: [] },
  openedIn: EventNumber.make(1),
  proposals: [], sessions: [], tasks: [], questions: [], acts: [],
  phase: { _tag: 'Onboarding' }, changedIn: EventNumber.make(4), read: 4,
})
const relayer = StaffSessionKey.make('session:' + '1'.repeat(32))
const applied = RelayedAct.make({
  key: RelayedActKey.make('act:remove'),
  move: {
    _tag: 'Remove', proposal: ProposalKey.make('proposal:waiting'), why: why('The owner withdrew it.'),
  },
  words: Markdown.make('Remove that draft, please.'),
  relayedBy: relayer, askedIn: EventNumber.make(3), changedIn: EventNumber.make(4),
  phase: { _tag: 'Applied', in: EventNumber.make(5) },
})

describe('an accepted new role', () => {
  test('names the role and the duties the project accepts with it', () => {
    const text = roleEffectLines({
      _tag: 'Role',
      change: {
        _tag: 'Added', name: Name.make('Writer'), icon: Address.Web.make('https://example.test/icons/writer.svg'),
        summary: Summary.make({ lead: Words.make('Write the release notes.'), points: [Words.make('The notes name what changed.')] }),
        introduction: Introduction.make('Own the notes from draft to release.'),
        duties: [DutyText.make('Draft the notes'), DutyText.make('Check the facts')],
      },
    }).join('\n')

    expect(text).toContain('Accept the role Writer')
    expect(text).toContain('Icon · https://example.test/icons/writer.svg')
    expect(text).toContain('Write the release notes.')
    expect(text).toContain('Own the notes from draft to release.')
    expect(text).toContain('- Draft the notes')
    expect(text).toContain('- Check the facts')
  })
})

describe('a back move', () => {
  test('shows the new summary lead and points and not the staff brief', () => {
    const move = {
      _tag: 'Back', task: TaskKey.make('task:draft'),
      summary: Summary.make({ lead: Words.make('Keep the report to one page.'), points: [Words.make('Cite one source.')] }),
      brief: Brief.make('Narrow the report to one page and cite the source.'),
      why: why('One page is enough.'),
    } satisfies Extract<ActMove, { _tag: 'Back' }>
    const text = backEffectLines('Draft the plan', move).join('\n')

    expect(text).toContain('Back Draft the plan to a corrected brief.')
    expect(text).toContain('New summary:')
    expect(text).toContain('Keep the report to one page.')
    expect(text).toContain('- Cite one source.')
    expect(text).toContain('Why: One page is enough.')
    expect(text).not.toContain('Narrow the report to one page and cite the source.')
  })
})

describe('relayed acts that apply at once', () => {
  test('names a relayed Remove, AddBudget and Start in the act effect lines', () => {
    const remove = actEffectLines(project, applied.move).join('\n')
    expect(remove).toContain('Remove the proposal proposal:waiting: The owner withdrew it.')
    const addBudget = actEffectLines(project, {
      _tag: 'AddBudget', task: TaskKey.make('task:draft'),
      value: { tokens: { _tag: 'Limited', max: TokenCount.make(100) }, minutes: { _tag: 'Unlimited' } },
    }).join('\n')
    expect(addBudget).toContain('Add budget to task:draft')
    expect(addBudget).toContain('Budget · 100 tokens · unlimited minutes')
    expect(actEffectLines(project, { _tag: 'Start' }).join('\n'))
      .toBe('Accept and activate the onboarding drafts.')
  })

  test('actMoveWords names a Usage move with its token count and session', () => {
    expect(actMoveWords({ _tag: 'Usage', session: relayer, tokens: TokenCount.make(250) }))
      .toBe(`Record 250 tokens for session ${relayer}`)
  })

  test('actMoveWords names an Activation move with its step', () => {
    expect(actMoveWords({ _tag: 'Activation', step: 'Resume' })).toBe('Resume activation')
    expect(actMoveWords({ _tag: 'Activation', step: 'Relaunch' })).toBe('Relaunch activation')
    expect(actMoveWords({ _tag: 'Activation', step: 'Rollback' })).toBe('Rollback activation')
  })

  test('actEffectLines names a Usage move with its token count and session', () => {
    expect(actEffectLines(project, { _tag: 'Usage', session: relayer, tokens: TokenCount.make(250) }).join('\n'))
      .toBe(`Record 250 tokens for session ${relayer}.`)
  })

  test('actEffectLines names an Activation move with its step', () => {
    expect(actEffectLines(project, { _tag: 'Activation', step: 'Resume' }).join('\n'))
      .toBe('Resume project activation.')
    expect(actEffectLines(project, { _tag: 'Activation', step: 'Relaunch' }).join('\n'))
      .toBe('Relaunch project activation.')
    expect(actEffectLines(project, { _tag: 'Activation', step: 'Rollback' }).join('\n'))
      .toBe('Rollback project activation.')
  })
})

const returnedPreviousResult = {
  _tag: 'Present' as const,
  result: {
    ...taskAttemptResult,
    answer: 'Checked result',
    files: [{
      path: 'b.txt',
      image: { _tag: 'Present' as const, contents: 'B1\nONLYINPRIORRESULT' },
      changed: [{ first: 1, last: 1 }],
    }],
  },
}

const returnedPromises = [
  ContractText.make('v1: the earlier part supplies its result to the later part before integration.'),
  ContractText.make('v1: the later part reports the integrated change to the parent review.'),
] as const

const returnedBrokenPromiseFeedback = {
  _tag: 'BrokenPromise' as const,
  promises: returnedPromises.map((text) => ({ text, evidence: taskQuote })),
}

test('projectTaskWords includes a returned Sent task’s previous result file contents', () => {
  const task = leaf(partKey, 'Returned part', {
    ...taskSent, previous: returnedPreviousResult,
  })
  const words = projectTaskWords(projectOf([task]), task)
  expect(words).toContain('Previous result: Checked result')
  expect(words).toContain('Previous b.txt:')
  expect(words).toContain('ONLYINPRIORRESULT')
})

test('projectTaskWords keeps a returned task’s previous result file contents after pickup in Working', () => {
  const task = leaf(partKey, 'Returned part', {
    _tag: 'Working', attempt: taskAttempt, previous: returnedPreviousResult,
  })
  const words = projectTaskWords(projectOf([task]), task)
  expect(words).toContain('Previous result: Checked result')
  expect(words).toContain('Previous b.txt:')
  expect(words).toContain('ONLYINPRIORRESULT')
})

test('projectTaskWords lists every broken promise on a returned Sent task', () => {
  const task = leaf(partKey, 'Returned part', {
    ...taskSent, feedback: returnedBrokenPromiseFeedback, previous: returnedPreviousResult,
  })
  const words = projectTaskWords(projectOf([task]), task)
  expect(words).toContain(`Broken promise: ${returnedPromises[0]}`)
  expect(words).toContain(`Broken promise: ${returnedPromises[1]}`)
})

test('projectTaskWords keeps every broken promise on a returned task after pickup in Working', () => {
  const task = leaf(partKey, 'Returned part', {
    _tag: 'Working',
    attempt: { ...taskAttempt, feedback: returnedBrokenPromiseFeedback },
    previous: returnedPreviousResult,
  })
  const words = projectTaskWords(projectOf([task]), task)
  expect(words).toContain(`Broken promise: ${returnedPromises[0]}`)
  expect(words).toContain(`Broken promise: ${returnedPromises[1]}`)
})

test('projectTaskWords lists every broken promise on a Split parent returned for broken promises', () => {
  const part = leaf(partKey, 'Returned part', taskSent)
  const root = parent(workerKey, 'Returned parent', [partKey], {
    _tag: 'Split', feedback: returnedBrokenPromiseFeedback, lastAttempt: { _tag: 'None' },
  })
  const words = projectTaskWords(projectOf([root, part]), root)
  expect(words).toContain(`Broken promise: ${returnedPromises[0]}`)
  expect(words).toContain(`Broken promise: ${returnedPromises[1]}`)
})

test('projectTaskWords shows the current owner’s rewritten quote on a returned Sent task without superseded text', () => {
  const rewrittenEvidence = {
    source: { _tag: 'Part' as const, task: partKey, doneIn: 5 },
    observed: { _tag: 'Quote' as const, file: 'shared.txt', lines: { first: 1, last: 1 }, text: 'NEW-TEXT' },
  }
  const returned = leaf(partKey, 'Current owner', {
    _tag: 'Sent',
    feedback: {
      _tag: 'Review',
      breaks: [{
        _tag: 'Breaks',
        criterion: { _tag: 'Direction', name: taskDirection.name, brief: taskDirection.brief },
        evidence: rewrittenEvidence,
      }],
    },
    previous: {
      _tag: 'Present',
      result: {
        ...taskAttemptResult,
        files: [{
          path: 'shared.txt',
          image: { _tag: 'Present', contents: 'NEW-TEXT\nFACT' },
          changed: [{ first: 1, last: 1 }],
        }],
      },
    },
    lastAttempt: { _tag: 'None' },
  })
  const prior = leaf('task:superseded', 'Superseded part', {
    _tag: 'Done',
    result: {
      ...taskAttemptResult,
      files: [{
        path: 'shared.txt',
        image: { _tag: 'Present', contents: 'OLD-TEXT\nFACT' },
        changed: [{ first: 1, last: 1 }],
      }],
    },
    outcomes: [],
    accepted: { _tag: 'Reviewed' },
  })
  if (prior.phase._tag !== 'Done') throw new Error('Expected a Done superseded part')
  const history = {
    ...noHistory,
    completed: new Map([[EventNumber.make(4), {
      task: prior.key,
      result: { result: prior.phase.result, outcomes: prior.phase.outcomes, accepted: prior.phase.accepted },
    }]]),
  }
  const words = projectTaskWords(projectOf([prior, returned]), returned, null, history)
  expect(words).toContain('shared.txt:1–1 NEW-TEXT (source task:part at 5)')
  expect(words).not.toContain('OLD-TEXT')
})

test('sessionUpdateWords names every broken promise on a Done.back BrokenPromise event', () => {
  const event = taskEvent(6, {
    from: 'Done', move: 'back', input: returnedBrokenPromiseFeedback,
  })
  const words = String(sessionUpdateWords(projectOf([]), session, event))
  expect(words).toContain(returnedPromises[0])
  expect(words).toContain(returnedPromises[1])
})
