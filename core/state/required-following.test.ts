import { expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import { Authority, submit } from '../actions/project.ts'
import { assignProposalReview } from '../actions/proposal.ts'
import { startChild } from '../actions/staff-session.ts'
import { recordTaskCommands } from '../actions/task.ts'
import { questionsFor } from '../derived/project/next-step.ts'
import {
  Brief, Direction, ProposalKey, QuestionKey, Rationale, ReadPosition, RelayedActKey, TaskKey, boundHostSession, taskReviewCriteria, type Project,
} from '../schema/project.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../src/store/project.probe.ts'
import { acceptSettings, cliProposal, settingsValue } from '../../src/store/proposal.probe.ts'
import {
  activateTasks, artifactQuote, begin, commandOutcomes, draftFor, promptDirection, reportReview, resultInput, reviewAs, send, taskKey, taskLine,
} from '../../src/store/task.probe.ts'
import { fold } from './project.ts'

const firstKey = TaskKey.make('task:first')

const projectFor = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  return yield* activateTasks(journal, opened.state, promptDirection)
})

const part = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.',
  reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Write',
  order: { _tag: 'Independent' } as const,
  why: 'This work fits the assigned staff model.',
})

const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'Separate the work by purpose.', reviewFit: 'The handoff fits one review.', parts,
})

const evidence = {
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file: 'output', lines: { first: 1, last: 1 }, text: '7' },
}
const result = {
  path: 'output',
  image: { _tag: 'Present' as const, contents: '7' },
  changed: [{ first: 1, last: 1 }],
}

const heldFacts = (project: Project, key: typeof TaskKey.Type) => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(key)!).map((criterion) =>
    criterion._tag === 'Rule' ? { _tag: 'Holds' as const, criterion, evidence }
      : { _tag: 'Holds' as const, criterion, evidence }),
  findings: [],
})

const finish = (journal: Journal, project: Project, key: typeof TaskKey.Type) => Effect.gen(function* () {
  const working = (yield* staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })).state
  const phase = working.tasks.get(key)?.phase
  if (phase?._tag !== 'Working') throw new Error('Expected the part to be working')
  const written = (yield* staffInput(journal, { line: 'Task', key, read: working.read, move: 'next', input: {
    attempt: phase.attempt.number, answer: 'Checked result', files: [result],
  } })).state
  const ready = (yield* recordTaskCommands(journal, key, written.read, [])).state
  const reviewer = (yield* startChild(journal, ready, key, session, 'Review')).state
  return (yield* submit(journal, { line: 'Task', key, read: reviewer.read, move: 'review',
    input: { facts: heldFacts(reviewer, key) } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer, { line: 'Task', key })) }))).state
})

test("Dropping a waiting parent task drops a Done child's open question via an explicit Question.drop required following move in the same transaction", () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* projectFor(journal)
    const { key, ...draft } = draftFor(project)
    const split = yield* ownerInput(journal, { read: project.read, line: 'Task', key, move: 'open',
      input: { _tag: 'Partition', ...draft, partition: plan(part('first')) } })
    const done = yield* finish(journal, split.state, firstKey)
    expect(done.tasks.get(firstKey)?.phase._tag).toBe('Done')
    expect(done.tasks.get(key)?.phase._tag).toBe('Reviewing')
    const subject = { line: 'Question', owner: { _tag: 'Task', key: firstKey }, key: QuestionKey.make('question:child') } as const
    const asked = yield* staffInput(journal, { ...subject, read: done.read, move: 'open',
      input: { to: { _tag: 'Human' }, text: 'Should the parent finish?', expects: { _tag: 'ShortAnswer' } } })
    expect(questionsFor(asked.state, asked.state.owner)).toHaveLength(1)
    const why = 'The finished part is sufficient and the parent can be retired.'
    const dropped = yield* ownerInput(journal, { line: 'Task', key, read: asked.state.read, move: 'drop',
      input: { why } })
    expect(dropped.state.tasks.get(key)?.phase).toMatchObject({ _tag: 'Dropped', why })
    expect(dropped.following).toMatchObject([
      { ...subject, from: 'Open', move: 'drop', input: { why } },
    ])
    expect(dropped.state.tasks.get(firstKey)?.questions.get(subject.key)?.state).toMatchObject({ _tag: 'Dropped', why })
    expect(questionsFor(dropped.state, dropped.state.owner)).toEqual([])
    expect(questionsFor(dropped.state, session)).toEqual([])
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(dropped.state)
  })))))

test('A host-relayed Drop on a raised task with a pending fix proposal appends Act.relay, Task.drop, and Proposal.remove in one transaction, leaving the act Applied, task Dropped, and proposal Removed', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* projectFor(journal)
    const sent = yield* send(journal, project.read)
    const configured = yield* acceptSettings(journal, sent.state, settingsValue(0))
    const working = (yield* begin(journal, configured.read)).state
    const task = working.tasks.get(taskKey)
    if (task?.phase._tag !== 'Working') throw new Error('Expected an active attempt')
    const reported = yield* staffInput(journal, resultInput(working.read, 7, task.phase.attempt.number))
    const { state: queued } = yield* commandOutcomes(journal, reported.state.read)
    const { state: assigned } = yield* startChild(journal, queued, taskKey, session, 'Review')
    const raised = (yield* reportReview(journal, assigned, 'Breaks')).state
    const why = Rationale.make('The pending fix does not change the result.')
    const assessed = (yield* staffInput(journal, {
      ...taskLine, move: 'assess', read: raised.read, input: { missed: 'Guidance', why },
    })).state
    const proposalKey = ProposalKey.make('proposal:fix')
    const fixValue = Direction.make({
      ...promptDirection,
      standards: promptDirection.standards.map((standard) => ({
        ...standard,
        rules: standard.rules.map((rule) => ({ ...rule, brief: Brief.make('Use a clear result. Revision 1') })),
      })),
    })
    const submitted = (yield* cliProposal(journal, assessed, {
      line: 'Proposal', key: proposalKey, move: 'submit',
      input: { subject: { _tag: 'Fix', task: taskKey }, value: fixValue },
    }, { _tag: 'Staff', session })).state
    const proposal = submitted.proposals.get(proposalKey)
    const live = submitted.sessions.get(session.key)
    if (proposal?.phase._tag !== 'Reviewing' || proposal.phase.assignment._tag !== 'Waiting' || live?._tag !== 'Live')
      throw new Error('Expected the fix proposal to wait for a review')
    const reviewed = (yield* assignProposalReview(journal, proposal, live, submitted.read)).state
    const host = boundHostSession(reviewed)
    if (!host) throw new Error('Expected the bound host')
    const act = RelayedActKey.make('act:owner-drop')
    const relayed = yield* submit(journal, {
      read: Number(reviewed.read), line: 'Act', key: act, move: 'relay',
      input: {
        words: 'Drop it.',
        move: { _tag: 'Drop', task: taskKey, why, found: { _tag: 'Partly', evidence: [artifactQuote] } },
      },
    }).pipe(
      Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host' as const, session: host }) }),
    )
    expect(Number(relayed.state.read)).toBe(Number(reviewed.read) + 3)
    expect((yield* journal.eventsAfter(reviewed.read)).map(({ line, move }) => [line, move])).toEqual([
      ['Act', 'relay'], ['Task', 'drop'], ['Proposal', 'remove'],
    ])
    expect(relayed.following.map(({ line, move }) => [line, move])).toEqual([
      ['Task', 'drop'], ['Proposal', 'remove'],
    ])
    expect(relayed.state.acts.get(act)).toMatchObject({ phase: { _tag: 'Applied' } })
    expect(relayed.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Dropped', why })
    expect(relayed.state.proposals.get(proposalKey)?.phase).toEqual({ _tag: 'Removed' })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(relayed.state)
  })))))
