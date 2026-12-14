import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { Effect, Result, Schema } from 'effect'
import { projectBriefCommand } from '../../../../adapters/cli/commands/project.ts'
import { projectTaskWords } from '../../../../adapters/words/project.ts'
import { brokenPromises, previousResult } from '../../../../adapters/web/app/task.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  ContractText, Direction, ProposalKey, ReadPosition, TaskKey, taskReviewCriteria,
  type Of, type Project, type Task,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold, historyOf } from '../../../state/project.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { create, host, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { cliProposal, direction, evidence, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, promptDirection, reviewAs, taskKey } from '../../../../src/store/task.probe.ts'

// Brief 2b G4: returns carry the whole reason and the previous result, and their
// evidence is read from the part the review returns to.
const historyAt = (journal: Journal) =>
  Effect.map(journal.eventsAfter(ReadPosition.make(0)), (events) => Result.getOrThrow(historyOf(events, journalGuidance(journal).snapshot())))

const first = TaskKey.make('task:serial-first')
const second = TaskKey.make('task:serial-second')
const shared = 'shared.txt'
const taskLine = (key: typeof TaskKey.Type) => ({ line: 'Task', key } as const)

const serialDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, ['Write the first part', 'Finish the second part'].map((name) => ({ name, role: host.key }))),
})
const serialPart = (
  task: typeof TaskKey.Type, after: readonly typeof TaskKey.Type[] = [],
) => ({
  task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Write the first part',
  order: after.length
    ? { _tag: 'Serial' as const, after, needs: 'Result' as const }
    : { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
})
const serialSplit = (...parts: ReturnType<typeof serialPart>[]) => ({
  why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.', parts,
})
const file = (contents: string, changed: number, path = shared) => ({
  path, image: { _tag: 'Present' as const, contents }, changed: [{ first: changed, last: changed }],
})
const quote = (line: number, contents: string, path = shared) => ({
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file: path, lines: { first: line, last: line }, text: contents },
})

const begin = (journal: Journal, project: Project, key: typeof TaskKey.Type) =>
  staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {} })
const report = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, result: ReturnType<typeof file>, attempt: number,
) => staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {
  attempt, answer: 'Checked result', files: [result],
} })
const assigned = (journal: Journal, project: Project, key: typeof TaskKey.Type) => {
  const phase = project.tasks.get(key)?.phase
  // A hosted reviewer with subagents may already have the review dispatch it collected.
  if (phase?._tag === 'Reviewing' && phase.assignment._tag === 'Assigned') return Effect.succeed(project)
  return Effect.map(startChild(journal, project, key, session, 'Review'), ({ state }) => state)
}
const brief = (journal: Journal, key: typeof TaskKey.Type) =>
  projectBriefCommand(journal, key).pipe(Effect.provideService(Authority, {
    actor: Effect.succeed({ _tag: 'Human', actor: { _tag: 'Human' } } as const),
  }))
const reviewed = (journal: Journal, project: Project, key: typeof TaskKey.Type, facts: unknown) =>
  submit(journal, { ...taskLine(key), read: project.read, move: 'review', input: { facts } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, taskLine(key))) }),
  )
const quoted = (project: Project, key: typeof TaskKey.Type, cited: unknown) => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(key)!).map((criterion) =>
    criterion._tag === 'Rule' ? { _tag: 'Holds' as const, criterion, evidence: cited }
      : { _tag: 'Holds' as const, criterion, evidence: cited }),
  findings: [],
})
const rootFacts = (project: Project, cited: unknown, verdict: 'Holds' | 'Breaks' = 'Holds') => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(taskKey)!).map((criterion) => ({
    _tag: verdict, ...(criterion._tag === 'Rule' ? { criterion } : { criterion }), evidence: cited,
  })),
  findings: [],
})
const finish = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, result: ReturnType<typeof file>, cited: unknown,
) => Effect.gen(function* () {
  const phase = project.tasks.get(key)?.phase
  const working = phase?._tag === 'Working' ? project : (yield* begin(journal, project, key)).state
  const current = working.tasks.get(key)?.phase
  if (current?._tag !== 'Working') throw new Error('Expected the part to be working')
  const written = yield* report(journal, working, key, result, current.attempt.number)
  const ready = yield* recordTaskCommands(journal, key, written.state.read, [])
  const reviewer = yield* assigned(journal, ready.state, key)
  const completed = yield* reviewed(journal, reviewer, key, quoted(reviewer, key, cited))
  return { ...completed, before: reviewer }
})
const openSerial = (journal: Journal, after: readonly typeof TaskKey.Type[]) => Effect.gen(function* () {
  const active = (yield* startWork(journal, yield* activateTasks(journal, (yield* create(journal)).state, serialDirection))).state
  const { key, ...draft } = draftFor(active)
  const root = yield* ownerInput(journal, { ...taskLine(key), read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition', partition: serialSplit(serialPart(first), serialPart(second, after)),
  } })
  return root.state
})
const collectionOf = (phase: Task['phase']) => phase._tag === 'ReadyToReview' && phase.result._tag === 'CollectedResults'
  ? phase.result : phase._tag === 'Reviewing' && phase.result._tag === 'CollectedResults' ? phase.result : undefined

// A page view renders a component tree; this reads the text a reader would see.
type VNode = { readonly type?: unknown; readonly props?: { readonly children?: unknown } }
const rendered = (node: unknown): string => {
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(rendered).join('')
  if (node && typeof node === 'object') {
    const vnode = node as VNode
    if (typeof vnode.type === 'function' && vnode.props)
      return rendered((vnode.type as (props: unknown) => unknown)(vnode.props))
    if (vnode.props) return rendered(vnode.props.children)
  }
  return ''
}

test('B10: a returned result shows in the brief and wait words and survives pickup', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const initial = yield* openSerial(journal, [first])
    const a = yield* finish(journal, initial, first, file('A1', 1, 'a.txt'), quote(1, 'A1', 'a.txt'))
    const b = yield* finish(journal, a.state, second, file('B1\nONLYINPRIORRESULT', 1, 'b.txt'),
      quote(1, 'B1', 'b.txt'))
    const reviewer = yield* assigned(journal, b.state, taskKey)
    const returned = yield* reviewed(journal, reviewer, taskKey, rootFacts(reviewer,
      { ...quote(1, 'B1', 'b.txt'), source: { _tag: 'Part', task: second, doneIn: b.event.number } }, 'Breaks'))

    const sent = returned.state.tasks.get(second)!
    if (sent.phase._tag !== 'Sent') throw new Error('Expected the returned task to wait in Sent')
    expect(sent.phase.previous).toMatchObject({
      _tag: 'Present', result: { answer: 'Checked result', files: [{ path: 'b.txt' }] },
    })
    const history = yield* historyAt(journal)
    // The brief and the words `work wait` print come from the same text.
    expect(projectTaskWords(returned.state, sent, null, history)).toContain('ONLYINPRIORRESULT')
    expect(yield* brief(journal, second)).toContain('ONLYINPRIORRESULT')

    const picked = yield* begin(journal, returned.state, second)
    const working = picked.state.tasks.get(second)!
    if (working.phase._tag !== 'Working') throw new Error('Expected the returned task to start work')
    expect(working.phase.previous).toMatchObject({ _tag: 'Present', result: { answer: 'Checked result' } })
    expect(projectTaskWords(picked.state, working, null, history)).toContain('ONLYINPRIORRESULT')
    expect(yield* brief(journal, second)).toContain('ONLYINPRIORRESULT')

    // A reload rebuilds the same Working state from the journal.
    const replayed = Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))
    if (!replayed) throw new Error('Expected the journal to rebuild the project')
    const reloaded = replayed.tasks.get(second)!
    if (reloaded.phase._tag !== 'Working') throw new Error('Expected the reloaded task to be working')
    expect(reloaded.phase.previous).toMatchObject({ _tag: 'Present' })
    expect(projectTaskWords(replayed, reloaded, null, yield* historyAt(journal))).toContain('ONLYINPRIORRESULT')
    // The task panel shows the same prior result.
    expect(rendered(previousResult({ previous: reloaded.phase.previous }))).toContain('ONLYINPRIORRESULT')
  })))))

// The contract probe copied from the Brief-2 review: one part is cited for both
// promises it broke, and the return must keep both in the event and the feedback.
const parentKey = TaskKey.make('task:sample')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const
const promises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
  ContractText.make(`${version}: the later part reports the integrated change to the parent review.`),
]
const parallelPart = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Plan the change',
  order: { _tag: 'Parallel' as const }, why: 'This part runs beside its sibling under the parent’s contract.',
})
const contractPlan = (...parts: ReturnType<typeof parallelPart>[]) => ({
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
const openParent = (journal: Journal, project: Project, partition: ReturnType<typeof contractPlan>) => Effect.gen(function* () {
  const { key, ...draft } = draftFor(project, parentKey)
  return (yield* ownerInput(journal, {
    line: 'Task', key, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
})
const acceptContract = (
  journal: Journal, project: Project, proposal: Of<typeof ProposalKey>, version: string,
) => Effect.gen(function* () {
  const line = { line: 'Proposal', key: proposal } as const
  const value = { _tag: 'Contract', promises: promises(version), basis: { _tag: 'None' } }
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject: { _tag: 'Contract', parent: parentKey }, previous: { _tag: 'None' }, value },
  }, { _tag: 'Staff', session })
  const submitted = yield* cliProposal(journal, drafted.state, {
    ...line, move: 'submit', input: { value, risk: { _tag: 'None' } },
  }, { _tag: 'Staff', session })
  const proposalRecord = submitted.state.proposals.get(proposal)
  if (!proposalRecord) throw new Error('Missing contract proposal')
  const assignedReview = yield* assignProposalReview(journal, proposalRecord, session, submitted.state.read)
  const phase = assignedReview.state.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
  return (yield* cliProposal(journal, assignedReview.state, {
    ...line, move: 'review', input: { facts: evidence('Holds', 'Contract') },
  }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })).state
})
const beginPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  staffInput(journal, { line: 'Task', key, move: 'next', read: project.read, input: {} })
const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, path: string) =>
  Effect.gen(function* () {
    const working = project.tasks.get(key)?.phase._tag === 'Sent'
      ? (yield* beginPart(journal, project, key)).state : project
    const reported = yield* staffInput(journal, {
      line: 'Task', key, read: working.read, move: 'next',
      input: {
        attempt: 1, answer: 'Checked result',
        files: [{ path, image: { _tag: 'Present', contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }],
      },
    })
    const ready = yield* recordTaskCommands(journal, key, reported.state.read, [])
    const reviewer = yield* startChild(journal, ready.state, key, session, 'Review')
    const line = { line: 'Task', key } as const
    return (yield* submit(journal, {
      ...line, read: reviewer.state.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
    }).pipe(Effect.provideService(Authority, {
      actor: Effect.succeed(reviewAs(reviewer.state, line)),
    }))).state
  })

test('a single returned part keeps every broken promise in its event, feedback and brief', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, contractPlan(parallelPart('break-first'), parallelPart('break-second')))
    project = yield* acceptContract(journal, project, ProposalKey.make('proposal:contract-v1'), 'v1')
    const firstPart = TaskKey.make('task:break-first')
    const secondPart = TaskKey.make('task:break-second')
    project = yield* finishPart(journal, project, firstPart, 'break-first.txt')
    project = yield* finishPart(journal, project, secondPart, 'break-second.txt')
    expect(project.tasks.get(parentKey)?.phase._tag).toBe('Reviewing')

    const parentLine = { line: 'Task', key: parentKey } as const
    const assignedReview = yield* startChild(journal, project, parentKey, session, 'Review')
    const cite = { source: { _tag: 'None' as const }, observed: { _tag: 'Quote' as const, file: 'break-second.txt', lines: { first: 1, last: 1 }, text: '7' } }
    const [firstPromise, secondPromise] = promises('v1') as [Of<typeof ContractText>, Of<typeof ContractText>]
    const raised = yield* submit(journal, {
      ...parentLine, read: assignedReview.state.read, move: 'review', input: { facts: {
        outcomes: taskReviewCriteria(assignedReview.state, assignedReview.state.tasks.get(parentKey)!).map((criterion) =>
          criterion._tag === 'Contract'
            ? { _tag: 'Breaks' as const, criterion, evidence: cite }
            : { _tag: 'Holds' as const, criterion, evidence: cite }),
        findings: [],
      } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assignedReview.state, parentLine)) }))
    expect(raised.state.tasks.get(parentKey)?.phase).toMatchObject({
      _tag: 'Raised', cause: { _tag: 'Work', reason: 'ContractWrong' },
      retained: { feedback: { _tag: 'BrokenPromise',
        promises: [{ text: firstPromise }, { text: secondPromise }] } },
    })

    const assessed = yield* staffInput(journal, {
      line: 'Task', key: parentKey, read: raised.state.read, move: 'assess',
      input: { missed: 'Guidance', why: 'Both promises were not kept.' },
    })
    const line = { line: 'Proposal', key: ProposalKey.make('proposal:contract-fix') } as const
    const submitted = yield* cliProposal(journal, assessed.state, {
      ...line, move: 'submit', input: {
        subject: { _tag: 'Contract', parent: parentKey },
        value: { _tag: 'Contract', promises: promises('replacement'), basis: { _tag: 'None' } },
        risk: { _tag: 'None' },
      },
    }, { _tag: 'Staff', session })
    const proposal = submitted.state.proposals.get(line.key)
    if (!proposal) throw new Error('Missing replacement contract')
    const review = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
    const phase = review.state.proposals.get(line.key)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing review')
    const accepted = yield* cliProposal(journal, review.state, {
      ...line, move: 'review', input: { facts: evidence('Holds', 'Contract') },
    }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })

    // Both promises are routed to the one part that broke them, in its return event.
    expect(accepted.following).toContainEqual(expect.objectContaining({
      key: secondPart, from: 'Done', move: 'back',
      input: { _tag: 'BrokenPromise', promises: [
        { text: firstPromise, evidence: cite }, { text: secondPromise, evidence: cite },
      ] },
    }))
    const sent = accepted.state.tasks.get(secondPart)!
    expect(sent.phase).toMatchObject({
      _tag: 'Sent',
      feedback: { _tag: 'BrokenPromise', promises: [
        { text: firstPromise, evidence: cite }, { text: secondPromise, evidence: cite },
      ] },
      previous: { _tag: 'Present' },
    })
    const sentBrief = projectTaskWords(accepted.state, sent, null, yield* historyAt(journal))
    expect(sentBrief).toContain(firstPromise)
    expect(sentBrief).toContain(secondPromise)
    if (sent.phase._tag !== 'Sent' || sent.phase.feedback._tag !== 'BrokenPromise')
      throw new Error('Expected the returned part to show a broken promise')
    const page = rendered(brokenPromises({
      promises: sent.phase.feedback.promises, current: () => undefined,
    }))
    expect(page).toContain(firstPromise)
    expect(page).toContain(secondPromise)
    expect(accepted.state.tasks.get(parentKey)?.phase).toMatchObject({
      _tag: 'Split',
      feedback: { _tag: 'BrokenPromise',
        promises: [{ text: firstPromise }, { text: secondPromise }] },
    })

    const picked = yield* begin(journal, accepted.state, secondPart)
    const working = picked.state.tasks.get(secondPart)!
    expect(working.phase).toMatchObject({
      _tag: 'Working',
      attempt: { feedback: { _tag: 'BrokenPromise', promises: [{ text: firstPromise }, { text: secondPromise }] } },
      previous: { _tag: 'Present' },
    })
    const workingBrief = projectTaskWords(picked.state, working, null, yield* historyAt(journal))
    expect(workingBrief).toContain(secondPromise)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(picked.state)
  })))))

test('a superseded quote is returned as the current owner’s text', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const initial = yield* openSerial(journal, [first])
    const a = yield* finish(journal, initial, first, file('OLD-TEXT\nFACT', 1), quote(1, 'OLD-TEXT'))
    const b = yield* finish(journal, a.state, second, file('NEW-TEXT\nFACT', 1), quote(1, 'NEW-TEXT'))
    const reviewer = yield* assigned(journal, b.state, taskKey)
    const collection = collectionOf(reviewer.tasks.get(taskKey)!.phase)!
    expect(collection).toBeDefined()
    const evidence = { ...quote(1, 'OLD-TEXT'), source: { _tag: 'Part', task: first, doneIn: a.event.number } }
    const returned = yield* reviewed(journal, reviewer, taskKey, rootFacts(reviewer, evidence, 'Breaks'))

    const current = { source: { _tag: 'Part' as const, task: second, doneIn: b.event.number },
      observed: { _tag: 'Quote' as const, file: shared, lines: { first: 1, last: 1 }, text: 'NEW-TEXT' } }
    expect(returned.following).toContainEqual(expect.objectContaining({
      key: second, from: 'Done', move: 'back',
      input: expect.objectContaining({
        _tag: 'Break', breaks: [expect.objectContaining({ evidence: current })],
      }),
    }))
    const sent = returned.state.tasks.get(second)!
    expect(sent.phase).toMatchObject({
      _tag: 'Sent', feedback: { _tag: 'Review', breaks: [{ evidence: current }] }, previous: { _tag: 'Present' },
    })
    const brief = projectTaskWords(returned.state, sent, null, yield* historyAt(journal))
    expect(brief).toContain('NEW-TEXT')
    expect(brief).not.toContain('OLD-TEXT')
    expect(returned.state.tasks.get(first)?.phase._tag).toBe('Done')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(returned.state)
  })))))
