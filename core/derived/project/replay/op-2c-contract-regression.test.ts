import { dirname } from 'node:path'
import { journalGuidance } from '../../../services/project.ts'
import { recheckUnaffected } from '../guidance-changes.ts'
import { chromium } from 'playwright'
import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { recordTaskCommands } from '../../../actions/task.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { reviewAs } from '../../../../src/store/task.probe.ts'
import { cliProposal, direction, evidence, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor } from '../../../../src/store/task.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import {
  ContractText, Direction, ProposalKey, ReadPosition, TaskKey, taskReviewCriteria,
  type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold, foldWithHistory } from '../../../state/project.ts'
import { create, open, ownerInput, session, staffInput, withJournal, startTestServer } from '../../../../src/store/project.probe.ts'
import { taskReviewWaitText } from '../../../../adapters/cli/project.ts'

// Codex review 4 · Brief 2C findings 4 and 5. B18's diff matches promise content, so an
// unchanged promise survives a version change; a parent review and the CLI wait show only
// the current criteria as what this review checks and label earlier pins as history.

const parentKey = TaskKey.make('task:sample')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const

type Part = {
  readonly task: Of<typeof TaskKey>
  readonly name: string
  readonly summary: { readonly lead: string; readonly points: readonly string[] }
  readonly brief: string
  readonly labels: readonly unknown[]
  readonly artifact: { readonly _tag: 'None' }
  readonly stage: string
  readonly reviewer: string
  readonly order: { readonly _tag: 'Parallel' }
  readonly why: string
}
const part = (key: string): Part => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Plan the change',
  order: { _tag: 'Parallel' },
  why: 'This part runs beside its sibling under the parent’s contract.',
})
const plan = (...parts: readonly Part[]) => ({
  why: 'Run the independent parts together.', reviewFit: 'The handoff fits one review.', parts,
})
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], ...stagesAndRelations(direction, stages.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  const active = yield* activateTasks(journal, opened.state, selected)
  return (yield* startWork(journal, active)).state
})
const openParent = (journal: Journal, project: Project, key: Of<typeof TaskKey>, partition: ReturnType<typeof plan>) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, key)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
})
// Only the first promise changes between versions; the second text is the same everywhere.
const promises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
  ContractText.make('The later part reports the integrated change to the parent review.'),
]
const acceptContract = (
  journal: Journal, project: Project, parent: Of<typeof TaskKey>, proposal: Of<typeof ProposalKey>, version: string,
) => Effect.gen(function* () {
  const line = { line: 'Proposal', key: proposal } as const
  const value = { _tag: 'Contract', promises: promises(version), basis: { _tag: 'None' } }
  const subject = { _tag: 'Contract', parent } as const
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
  }, { _tag: 'Staff', session })
  const submitted = yield* cliProposal(journal, drafted.state, {
    ...line, move: 'submit', input: { value, risk: { _tag: 'None' } },
  }, { _tag: 'Staff', session })
  const proposalRecord = submitted.state.proposals.get(proposal)
  if (!proposalRecord) throw new Error('Missing contract proposal')
  const assigned = yield* assignProposalReview(journal, proposalRecord, session, submitted.state.read)
  const phase = assigned.state.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
  return (yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { facts: evidence('Holds', 'Contract') },
  }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })).state
})
const beginPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  staffInput(journal, { line: 'Task', key, move: 'next', read: project.read, input: {} })
const quoted = (criteria: readonly { readonly _tag: string }[], file: string) => criteria
  .filter(({ _tag }) => _tag === 'Contract')
  .map((criterion) => ({
    _tag: 'Holds' as const, criterion,
    evidence: { source: { _tag: 'None' as const }, observed: { _tag: 'Quote' as const, file, text: '7', lines: { first: 1, last: 1 } } },
  }))
const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, file: string) =>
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
      input: { facts: { outcomes: quoted(taskReviewCriteria(reviewer.state, reviewer.state.tasks.get(key)!), file), findings: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer.state, line)) }))).state
  })

test('B18 treats an unchanged promise as unchanged across contract versions and checks only the rewrite', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let state = yield* projectFor(journal)
    const first = TaskKey.make('task:stable-first')
    state = yield* openParent(journal, state, parentKey, plan(part('stable-first'), part('stable-second')))
    state = yield* acceptContract(journal, state, parentKey, ProposalKey.make('proposal:stable-v1'), 'v1')
    state = yield* finishPart(journal, state, first, 'first.txt')
    state = yield* acceptContract(journal, state, parentKey, ProposalKey.make('proposal:stable-v2'), 'v2')
    // Finish the V2 review with both V2 promises as its proof, then accept V3, which rewrites
    // only the first promise.
    const ready = yield* recordTaskCommands(journal, first, state.read, [])
    const assigned = yield* startChild(journal, ready.state, first, session, 'Review')
    const line = { line: 'Task', key: first } as const
    const criteria = taskReviewCriteria(assigned.state, assigned.state.tasks.get(first)!)
    state = (yield* submit(journal, { ...line, read: assigned.state.read, move: 'review',
      input: { facts: { outcomes: quoted(criteria, 'first.txt'), findings: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, line)) }))).state
    state = yield* acceptContract(journal, state, parentKey, ProposalKey.make('proposal:stable-v3'), 'v3')
    const rechecked = state.tasks.get(first)?.phase
    if (rechecked?._tag !== 'ReadyToReview' || rechecked.basis._tag !== 'Recheck') throw new Error('No recheck')
    expect(rechecked.basis.changed.map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([promises('v3')[0]!])
    expect(rechecked.basis.removed.map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([promises('v2')[0]!])
    expect(recheckUnaffected(state, state.tasks.get(first)!, rechecked.basis).flatMap((outcome) =>
      'criterion' in outcome && outcome.criterion._tag === 'Contract' ? [outcome.criterion.text] : []))
      .toEqual([promises('v2')[1]!])
    // The carried outcome needs no re-supply; the rewritten promise alone completes the check.
    const recheckReady = yield* recordTaskCommands(journal, first, state.read, [])
    const recheckAssigned = yield* startChild(journal, recheckReady.state, first, session, 'Review')
    const current = taskReviewCriteria(recheckAssigned.state, recheckAssigned.state.tasks.get(first)!)
    expect(current.filter(({ _tag }) => _tag === 'Contract').map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([promises('v3')[0]!])
    const done = (yield* submit(journal, { ...line, read: recheckAssigned.state.read, move: 'review',
      input: { facts: { outcomes: quoted(current, 'first.txt'), findings: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(recheckAssigned.state, line)) }))).state
    const phase = done.tasks.get(first)?.phase
    if (phase?._tag !== 'Done') throw new Error('Expected the recheck to complete')
    expect(phase.outcomes.flatMap((outcome) =>
      'criterion' in outcome && outcome.criterion._tag === 'Contract' ? [outcome.criterion.text] : []))
      .toEqual([promises('v2')[1]!, promises('v3')[0]!])
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(done)
  })))))

// One part finishes under V1 and rechecks under V2; its sibling finishes under V2. The
// parent enters Reviewing with only V2 current, while the part still pins V1 as history.
const reviewedParent = (journal: Journal) => Effect.gen(function* () {
  let state = yield* projectFor(journal)
  const first = TaskKey.make('task:check-first')
  const second = TaskKey.make('task:check-second')
  state = yield* openParent(journal, state, parentKey, plan(part('check-first'), part('check-second')))
  state = yield* acceptContract(journal, state, parentKey, ProposalKey.make('proposal:page-v1'), 'v1')
  state = yield* finishPart(journal, state, first, 'first.txt')
  state = yield* acceptContract(journal, state, parentKey, ProposalKey.make('proposal:page-v2'), 'v2')
  const ready = yield* recordTaskCommands(journal, first, state.read, [])
  const assigned = yield* startChild(journal, ready.state, first, session, 'Review')
  const line = { line: 'Task', key: first } as const
  state = (yield* submit(journal, { ...line, read: assigned.state.read, move: 'review',
    input: { facts: {
      outcomes: quoted(taskReviewCriteria(assigned.state, assigned.state.tasks.get(first)!), 'first.txt'), findings: [],
    } },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, line)) }))).state
  state = yield* finishPart(journal, state, second, 'second.txt')
  return state
})

test('the CLI wait lists the current criteria and labels earlier execution contracts as history', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = yield* reviewedParent(journal)
    const parent = state.tasks.get(parentKey)!
    expect(parent.phase._tag).toBe('Reviewing')
    const oldPromise = promises('v1')[0]!
    const currentPromise = promises('v2')[0]!
    expect(taskReviewCriteria(state, parent).filter(({ _tag }) => _tag === 'Contract').map((criterion) => criterion._tag === 'Contract' ? criterion.text : ''))
      .toEqual([...promises('v2')])
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const { history } = Result.getOrThrow(foldWithHistory(events, null, journalGuidance(journal).snapshot()))
    const words = String(taskReviewWaitText(state, history, events, [parent], parentKey, state.read))
    const [current, earlier] = words.split('Earlier execution contracts (history):')
    expect(current).toContain('Criteria this review checks:')
    expect(current).toContain(currentPromise)
    expect(current).not.toContain(oldPromise)
    expect(earlier).toContain(oldPromise)
  })))))

test('the served Project page shows the current contract as checked and the old pin as history', () =>
  withJournal(async (path) => {
    const { oldPromise, currentPromise } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const state = yield* reviewedParent(journal)
      expect(state.tasks.get(parentKey)?.phase._tag).toBe('Reviewing')
      const oldPromise = promises('v1')[0]!
      const currentPromise = promises('v2')[0]!
      expect(oldPromise).not.toBe(currentPromise)
      return { oldPromise, currentPromise }
    })))
    const dir = dirname(dirname(path))
    expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
    const server = await startTestServer(path, {}, 0)
    const browser = await chromium.launch({ headless: true })
    try {
      const page = await browser.newPage()
      await page.goto(server.url.href)
      await page.locator('[id="task:sample"] .task-open').click()
      const panel = page.locator('[id="task:sample"]')
      const current = panel.getByRole('region', { name: 'Contracts this review checks' })
      await current.getByText('Contracts this review checks').waitFor({ timeout: 5000 })
      expect(await current.innerText()).toContain(currentPromise)
      expect(await current.innerText()).not.toContain(oldPromise)
      const history = panel.getByRole('region', { name: 'Earlier execution contracts' })
      await history.getByText('Earlier execution contracts · history').waitFor({ timeout: 5000 })
      expect(await history.innerText()).toContain(oldPromise)
    } finally {
      await browser.close()
      server.stop()
    }
  }))
