import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { openPageProject, receiveProjectPayload } from '../../../../adapters/web/app/project-state.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { create, host, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { cliProposal, direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, artifactQuote, draftFor, promptDirection, resultInput, reviewAs, send, toWorking } from '../../../../src/store/task.probe.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { observeSession, readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { Direction, EventNumber, Projection, ProposalKey, ProposalValue, ReadPosition, StoredEvents, TaskKey, taskReviewCriteria, type Project } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { readTrace } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'
import { picked } from './itf.probe.ts'

const partition = (journal: Journal) => Effect.gen(function* () {
  const value = Schema.decodeUnknownSync(Direction)({ ...direction, standards: [],
    ...stagesAndRelations(direction, ['First', 'Second'].map((name) => ({ name, role: direction.stages[0]!.role }))) })
  const before = (yield* startWork(journal, yield* activateTasks(journal, (yield* create(journal)).state, value))).state
  const { key, ...draft } = draftFor(before)
  const parts = ['left', 'right'].map((name) => ({
    task: 'task:' + name, name, summary: { lead: 'Do this part.', points: ['Do this part.'] }, brief: 'Do this part.', reviewer: 'role:pipeline',
    labels: [], artifact: { _tag: 'None' as const }, stage: 'First',
    order: { _tag: 'Independent' }, why: 'Fits one attempt.',
  }))
  const committed = yield* ownerInput(journal, { line: 'Task', key, read: before.read, move: 'open', input: {
    ...draft, _tag: 'Partition', partition: { why: 'Split by purpose.', reviewFit: 'Fits one review.', parts },
  } })
  expectConsistent(committed.state)
  expect(committed.following.map(({ move }) => move)).toEqual(['open', 'open'])
  return { before, committed }
})

const retirement = (journal: Journal) => Effect.gen(function* () {
  const working = (yield* toWorking(journal, promptDirection)).state
  const task = TaskKey.make('task:review')
  const sent = (yield* send(journal, working.read, task)).state
  const started = yield* staffInput(journal, { line: 'Task', key: task, read: sent.read, move: 'next', input: {} })
  const reported = yield* staffInput(journal, { ...resultInput(started.state.read), key: task })
  const ready = yield* recordTaskCommands(journal, task, reported.state.read, [])
  const reviewed = yield* startChild(journal, ready.state, task, session, 'Review')
  expectConsistent(reviewed.state)
  const line = { line: 'Proposal', key: ProposalKey.make('proposal:release') } as const
  const drafted = yield* cliProposal(journal, reviewed.state, { ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' },
    previous: { _tag: 'None' }, value: direction,
  } })
  const queued = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value: direction, risk: { _tag: 'None' } } })
  const proposal = queued.state.proposals.get(line.key)
  if (!proposal) throw new Error('Expected a queued proposal')
  const before = (yield* assignProposalReview(journal, proposal, session, queued.state.read)).state
  const committed = yield* observeSession(journal, before, session.key, 'Ended')
  expectConsistent(committed.state)
  expect(committed.following.map(({ line, move }) => [line, move])).toEqual([
    ['Task', 'restart'], ['Task', 'release'], ['Proposal', 'release'],
  ])
  return { before, committed }
})

const staged = (...names: readonly string[]) => Schema.decodeUnknownSync(Direction)({
  ...promptDirection, ...stagesAndRelations(promptDirection, names.map((name) => ({ name, role: host.key }))),
})
const part = (name: string) => ({
  task: TaskKey.make('task:' + name), name, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'First',
  order: { _tag: 'Independent' }, why: 'This part fits one attempt.',
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.', parts,
})
const openParent = (journal: Journal, value: Direction, parts: ReturnType<typeof part>[]) => Effect.gen(function* () {
  const active = (yield* startWork(journal, yield* activateTasks(journal, (yield* create(journal)).state, value))).state
  const { key, ...draft } = draftFor(active)
  const opened = yield* ownerInput(journal, { line: 'Task', key, read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition', partition: plan(...parts),
  } })
  return opened.state
})
const line = (key: typeof TaskKey.Type) => ({ line: 'Task', key } as const)
const quote = (file: string) => ({ source: { _tag: 'None' as const }, observed: { _tag: 'Quote', file, lines: { first: 1, last: 1 }, text: '7' } }) as const
const facts = (project: Project, key: typeof TaskKey.Type, file: string) => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(key)!).map((criterion) =>
    criterion._tag === 'Rule' ? { _tag: 'Holds', criterion, evidence: quote(file) }
      : { _tag: 'Holds', criterion, evidence: quote(file) }),
  findings: [],
})
const finish = (journal: Journal, state: Project, key: typeof TaskKey.Type, file: string, attempt = 1) => Effect.gen(function* () {
  const started = yield* staffInput(journal, { ...line(key), read: state.read, move: 'next', input: {} })
  const reported = yield* staffInput(journal, { ...line(key), read: started.state.read, move: 'next', input: {
    attempt, answer: 'Checked result', files: [{
      path: file, image: { _tag: 'Present', contents: '7\n8' }, changed: [{ first: 1, last: 1 }],
    }],
  } })
  const ready = yield* recordTaskCommands(journal, key, reported.state.read, [])
  const reviewer = yield* startChild(journal, ready.state, key, session, 'Review')
  const committed = yield* submit(journal, { ...line(key), read: reviewer.state.read, move: 'review', input: {
    facts: facts(reviewer.state, key, file),
  } }).pipe(Effect.provideService(Authority, {
    actor: Effect.succeed(reviewAs(reviewer.state, line(key))),
  }))
  return { before: reviewer.state, committed }
})
const lastPart = (journal: Journal) => Effect.gen(function* () {
  const parent = yield* openParent(journal, staged('First', 'Second'), [part('left'), part('right')])
  expectConsistent(parent)
  const first = yield* finish(journal, parent, part('left').task, 'left.txt')
  expectConsistent(first.committed.state)
  const committed = yield* finish(journal, first.committed.state, part('right').task, 'right.txt')
  expectConsistent(committed.committed.state)
  return { before: committed.before, committed: committed.committed }
})
const confirmedClose = (journal: Journal) => Effect.gen(function* () {
  const parent = yield* openParent(journal, staged('First', 'Second'), [part('left'), part('right')])
  expectConsistent(parent)
  const first = yield* finish(journal, parent, part('left').task, 'left.txt')
  expectConsistent(first.committed.state)
  const working = (yield* staffInput(journal, {
    ...line(part('right').task), read: first.committed.state.read, move: 'next', input: {},
  })).state
  expectConsistent(working)
  const requested = (yield* staffInput(journal, {
    ...line(part('right').task), read: working.read, move: 'drop',
    input: { why: 'The remaining part has no work.' },
  })).state
  expectConsistent(requested)
  const committed = yield* staffInput(journal, {
    ...line(part('right').task), read: requested.read, move: 'stopped',
    input: { _tag: 'Work', attempt: 1, found: { _tag: 'NotStarted', evidence: [artifactQuote] } },
  })
  expectConsistent(committed.state)
  return { before: requested, committed }
})

type Setup = (journal: Journal) => ReturnType<typeof partition>
const replayWitness = (setup: Setup, kind: 'success' | 'fault' | 'mutant') =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const check = 'requiredFollowing'
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const journal = yield* open(path)
    const { before, committed: { event, following, state } } = yield* setup(journal)
    const events = (yield* journal.eventsAfter(ReadPosition.make(0))).filter((event) => event.number <= before.read)
    const page = Result.getOrThrow(openPageProject({
      ...Schema.encodeSync(Schema.Struct({ project: Projection, events: StoredEvents }))({ project: before, events }),
      guidance: [...journalGuidance(journal).snapshot()].map(([key, value]) => ({
        key, value: Schema.encodeSync(ProposalValue)(value),
      })),
    }, () => {}))
    const observed = new Set()
    for (const step of trace.states.slice(1)) {
      if (!step.action) continue
      const delivery = picked(step.picks.delivery)
      const [first, second, ...rest] = following
      if (!first || !second) throw new Error('Expected at least two companions')
      const sequence = delivery === 'Full' ? following : delivery === 'Short' ? [first]
        : delivery === 'Extra' ? [...following, first] : delivery === 'Swapped' ? [second, first, ...rest]
        : delivery === 'Substituted' ? [first, { ...second, actor: { _tag: 'Session', key: session.key } } as const, ...rest]
        : null
      if (!sequence) throw new Error('Unexpected modeled delivery')
      const batch = [event, ...sequence.map((move, index) => ({
        ...move, number: EventNumber.make(event.number + index + 1), read: ReadPosition.make(event.number + index),
      }))]
      const replayed = fold(batch, before, journalGuidance(journal).snapshot())
      const browser = receiveProjectPayload(page, encode(batch))
      if (delivery === 'Full') {
        expect(Result.getOrThrow(replayed)).toEqual(state)
        expect(Result.getOrThrow(browser)).toEqual(state)
        expectConsistent(Result.getOrThrow(replayed)!)
      } else {
        expect(replayed).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
        expect(browser).toEqual(replayed)
        expect(page.current()).toEqual(before)
        expectConsistent(before)
        observed.add(delivery)
      }
      if (kind === 'mutant' && step.state.accepted === true) expect(delivery).toBe('Short')
    }
    if (kind === 'fault') expect(observed).toEqual(new Set(['Extra', 'Short', 'Swapped', 'Substituted']))
    if (kind === 'mutant') expect(observed.has('Short')).toBe(true)
    const reopened = yield* open(path, 'Read')
    expect(yield* readOpenProject(reopened)).toEqual(state)
  }))))

const encode = Schema.encodeSync(StoredEvents)
for (const [cause, setups] of [
  ['partition and session end', [partition, retirement]],
  ['terminal part and close', [lastPart, confirmedClose]],
] as const) {
  for (const kind of ['success', 'fault', 'mutant'] as const) test(cause + ' required companion witness — ' + kind, async () => {
    for (const setup of setups) await replayWitness(setup, kind)
  })
}
