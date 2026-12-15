import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { journalGuidance } from '../../../services/project.ts'
import { dirname, join } from 'node:path'
import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { bootstrapSocket, observeBootstrap } from '../../../../adapters/live/bootstrap.ts'
import { projectRuns } from '../../../../adapters/live/project-runs.ts'
import { withStaffBrief } from '../../../../adapters/words/project.ts'
import { create, host, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { Authority, CommitSubmission, submit } from '../../../actions/project.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  ContractText, Direction, ProposalKey, ReadPosition, TaskKey,
  type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { digest } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { minorRisk, cliProposal, evidence, stagesAndRelations, direction } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, reviewAs } from '../../../../src/store/task.probe.ts'

// Brief 3 review finding 13. The live acceptance hook stops an assigned recheck's fresh child
// and confirms its process ended before the append; the acceptance then releases the review and
// dispatches the newest to-check list in the same flow, and the released child's report is
// refused. `commitSubmission` is the hook both the installed CLI and the page provide.

const parentKey = TaskKey.make('task:sample')
const first = TaskKey.make('task:first')
const selected = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction', name: 'Write a document', summary: { lead: 'Show the evidence', points: ['Each result names its evidence.'] },
  brief: 'A direction with a scoped rule.',
  source: { _tag: 'Company', repository: 'https://example.test/directions', commit: 'a'.repeat(40), folder: 'docs' },
  ...stagesAndRelations(direction, [{ name: 'Write', role: host.key }]),
  standards: [],
})
const part = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Write',
  order: { _tag: 'Parallel' as const }, why: 'This part runs beside its sibling under the parent’s contract.',
})
const promises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
  ContractText.make(`${version}: the later part reports the integrated change to the parent review.`),
]
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const active = yield* activateTasks(journal, opened.state, selected)
  return active
})
const openParent = (journal: Journal, project: Project) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, parentKey)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition: {
      why: 'Run the independent parts together.', reviewFit: 'The handoff fits one review.',
      parts: [part('first'), part('second')],
    } },
  })).state
})
// Open, submit and assign a contract proposal without reviewing it: the review is a separate act.
const pendingContract = (journal: Journal, project: Project, proposal: Of<typeof ProposalKey>, version: string) =>
  Effect.gen(function* () {
    const line = { line: 'Proposal', key: proposal } as const
    const value = { _tag: 'Contract' as const, promises: promises(version), basis: { _tag: 'None' as const } }
    const subject = { _tag: 'Contract' as const, parent: parentKey }
    const drafted = yield* cliProposal(journal, project, {
      ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
    }, { _tag: 'Staff' as const, session })
    const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value } },
      { _tag: 'Staff' as const, session })
    const record = submitted.state.proposals.get(proposal)
    if (!record) throw new Error('Missing contract proposal')
    return (yield* assignProposalReview(journal, record, session, submitted.state.read)).state
  })
const reviewContract = (journal: Journal, project: Project, proposal: Of<typeof ProposalKey>) => {
  const phase = project.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected the contract review')
  return cliProposal(journal, project, {
    read: project.read, line: 'Proposal', key: proposal, move: 'review', input: { facts: evidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review' as const, session, line: 'Proposal', key: proposal, queuedIn: phase.assignment.queuedIn })
}
const finishPart = (journal: Journal, project: Project) => Effect.gen(function* () {
  let state = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'next', input: {} })).state
  state = (yield* staffInput(journal, {
    line: 'Task', key: first, read: state.read, move: 'next',
    input: { attempt: 1, answer: 'Checked result', files: [{ path: 'first.txt',
      image: { _tag: 'Present' as const, contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }] },
  })).state
  state = (yield* recordTaskCommands(journal, first, state.read, [])).state
  const child = yield* startChild(journal, state, first, session, 'Review')
  return (yield* submit(journal, {
    line: 'Task', key: first, read: child.state.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(child.state, { line: 'Task', key: first })) }))).state
})
// A run record and pane with the lifetime a fresh review child has.
const launchRun = (dir: string, _journal: Journal, _path: string, key: string, record: object) => {
  const area = join(dir, '.work', 'test', 'project-runs')
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, key + '.json'), JSON.stringify(record))
  const socket = bootstrapSocket(dir)
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', socket, ...args])
  for (const name of ['boot-' + key, 'boot-' + session.key.slice('session:'.length)]) {
    if (mux('has-session', '-t', '=' + name).exitCode === 0) continue
    const running = mux('new-session', '-d', '-s', name, 'sleep 90')
    if (running.exitCode !== 0) throw new Error('Could not start the fake pane ' + name)
  }
  return () => mux('kill-server')
}

test('a contract acceptance stops the assigned recheck child and releases it in one flow', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    let state = yield* projectFor(journal)
    state = yield* openParent(journal, state)
    // V1 is accepted; part one finishes Done under it.
    state = yield* pendingContract(journal, state, ProposalKey.make('proposal:v1'), 'v1')
    state = (yield* reviewContract(journal, state, ProposalKey.make('proposal:v1'))).state
    state = yield* finishPart(journal, state)
    expect(state.tasks.get(first)?.phase._tag).toBe('Done')
    // V2 reopens the Done part on the new promises; its review takes a fresh child.
    state = yield* pendingContract(journal, state, ProposalKey.make('proposal:v2'), 'v2')
    state = (yield* reviewContract(journal, state, ProposalKey.make('proposal:v2'))).state
    state = (yield* recordTaskCommands(journal, first, state.read, [])).state
    state = (yield* startChild(journal, state, first, session, 'Review')).state
    const assigned = state.tasks.get(first)?.phase
    if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned recheck child')

    // V3 is reviewed while the V2 recheck child is assigned. Only the acceptance hook runs,
    // as on the page: no review dispatch or reconciliation follows it.
    state = yield* pendingContract(journal, state, ProposalKey.make('proposal:v3'), 'v3')
    const pending = state.proposals.get(ProposalKey.make('proposal:v3'))
    if (pending?.phase._tag !== 'Reviewing' || pending.phase.assignment._tag !== 'Assigned')
      throw new Error('Expected the v3 contract review')
    const childRun = '7'.repeat(32)
    const childToken = 'run.' + childRun + '.' + '8'.repeat(64)
    const killPanes = launchRun(directory, journal, path, childRun, {
      _tag: 'Review', session: { _tag: 'Session', key: session.key }, verifier: digest(childToken),
      queuedIn: assigned.assignment.queuedIn,
      line: { _tag: 'Task', key: first },
    })
    try {
      const runs = projectRuns(directory, journal, undefined, undefined, withStaffBrief)
      const before = state.read
      const accepted = yield* submit(journal, {
        read: before, line: 'Proposal', key: pending.key, move: 'review',
        input: { facts: evidence('Holds', 'Contract'), risk: minorRisk },
      }).pipe(
        Effect.provideService(Authority, {
          actor: Effect.succeed({ _tag: 'Review' as const, session, line: 'Proposal' as const,
            key: pending.key, queuedIn: pending.phase.assignment.queuedIn }),
        }),
        Effect.provideService(CommitSubmission, runs.commitSubmission),
      )
      // The acceptance stopped the child's process and confirmed it before the append.
      expect(observeBootstrap(directory, childRun)).toBe('ended')
      expect(existsSync(join(directory, '.work', 'project-runs',
        digest(journal.directory.href + '\0' + path), childRun + '.json'))).toBe(false)
      // The acceptance then released the review and dispatched the newest list in one append.
      expect((yield* journal.eventsAfter(before)).slice(-3).map((event) => [event.line, event.move])).toEqual([
        ['Proposal', 'next'], ['Task', 'release'], ['Task', 'recheck'],
      ])
      const phase = accepted.state.tasks.get(first)?.phase
      if (phase?._tag !== 'ReadyToReview' || phase.basis._tag !== 'Recheck')
        throw new Error('Expected the released recheck')
      expect(phase.basis.changed.map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v3')])
      // The staff session keeps its other work: only the review child stopped.
      expect(accepted.state.sessions.get(session.key)?._tag).toBe('Live')
      // The released child's credential is retired, never merged into the new basis.
      const late = yield* Effect.result(submit(journal, {
        line: 'Task', key: first, read: accepted.state.read, move: 'review',
        input: { facts: { outcomes: [], findings: [] } },
      }).pipe(Effect.provideService(Authority, {
        actor: Effect.succeed({ _tag: 'Review' as const, session, line: 'Task' as const, key: first,
          queuedIn: assigned.assignment.queuedIn }),
      }), Effect.provideService(CommitSubmission, runs.commitSubmission)))
      expect(late).toMatchObject({ _tag: 'Failure' })
      expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(accepted.state)
    } finally { killPanes() }
  })))), 60_000)
