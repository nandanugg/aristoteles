import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import {
  CommandOutcome, Direction, Proposal, ProposalKey, Rationale, RelayedAct, TokenCount, TaskKey, Staff,
  taskPromptCriteria, type Of, type Project,
} from '../../core/schema/project.ts'
import { journalGuidance, type Journal } from '../../core/services/project.ts'
import { Authority, submit } from '../../core/actions/project.ts'
import { readOpenProject, startChild } from '../../core/actions/staff-session.ts'
import { recordTaskCommands } from '../../core/actions/task.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, startFixtureSession, withJournal,
} from '../../src/store/project.probe.ts'
import {
  actMoveWords, proposalStateWords, projectIntroductionWords, projectTaskWords, relayedActWords, sessionUpdateWords,
  staffInstructionLabel, staffInstructionWords, tellHostWords, withStaffBrief,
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
    ...line, read: review.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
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
          facts: {
            outcomes: taskPromptCriteria(review, review.tasks.get(partKey)!).map((criterion) =>
              ({ _tag: 'Holds' as const, criterion, evidence: passingCommandOutcome.evidence })),
            findings: [],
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
