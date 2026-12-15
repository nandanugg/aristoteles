import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect, Result, Schema } from 'effect'
import { liveTaskCommands } from '../../adapters/live/task-commands.ts'
import { recordTaskCommands } from '../actions/task.ts'
import { observeSession, startChild } from '../actions/staff-session.ts'
import { Authority, submit } from '../actions/project.ts'
import { assignProposalReview } from '../actions/proposal.ts'
import { runTaskCommands } from '../effects/project-commands.ts'
import {
  CommandOutcome, ContractText, Direction, LiveSession, ProposalKey, ReadPosition, Staff, StaffKey, StaffSessionKey,
  SubagentCount, TaskKey, acceptedContract, applicableContract, staffedIn, taskPromptCriteria, taskReviewCriteria,
  type Of, type Project, type StaffingPlan, type Task,
} from '../schema/project.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import { applyEvent, fold, historyOf } from './project.ts'
import { reusable } from './parent-review.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, startSession, subscription, withJournal,
} from '../../src/store/project.probe.ts'
import { acceptStaffing, minorRisk, cliProposal, direction, evidence, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, promptDirection, reviewAs, taskKey, toWorking } from '../../src/store/task.probe.ts'
import { launchStaff, maker, sharedStaffing } from '../../src/store/staff-session.probe.ts'

const parentKey = TaskKey.make('task:sample')
const firstPart = TaskKey.make('task:contract-fix-first')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const
const makerSession = Schema.decodeUnknownSync(LiveSession)({
  ...session, key: StaffSessionKey.make('session:' + '2'.repeat(32)), staff: StaffKey.make('staff:other'),
})

const part = (key: string) => ({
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
type Part = ReturnType<typeof part>
const plan = (...parts: readonly Part[]) => ({
  why: 'Run the independent parts together.',
  reviewFit: 'The handoff fits one review.',
  parts,
})
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [],
    ...stagesAndRelations(direction, [
      ...stages.map((name) => ({ name, role: direction.stages[0]!.role })),
      { name: 'Maker', role: maker.key, reviewer: pipeline.key },
    ]),
  })
  const staffed = yield* sharedStaffing(journal)
  const active = yield* activateTasks(journal, staffed, selected)
  return (yield* startSession(journal, active, {
    key: makerSession.key, staff: makerSession.staff, address: makerSession.address, staffedIn: staffedIn(active),
  })).state
})
const openParent = (journal: Journal, project: Project, key: Of<typeof TaskKey>, partition: ReturnType<typeof plan>) =>
  Effect.gen(function* () {
    const { key: draftKey, ...draft } = draftFor(project, key, maker, pipeline)
    return (yield* ownerInput(journal, {
      line: 'Task', key: draftKey, read: project.read, move: 'open',
      input: { _tag: 'Partition', ...draft, partition },
    })).state
  })
const promises = (version: string) => [
  ContractText.make(`${version}: the first part supplies its result before integration.`),
  ContractText.make(`${version}: the later part reports the integrated change.`),
]
const acceptContract = (
  journal: Journal, project: Project, parent: Of<typeof TaskKey>, proposal: Of<typeof ProposalKey>, version: string,
  writer: LiveSession,
) => Effect.gen(function* () {
  const line = { line: 'Proposal', key: proposal } as const
  const value = { _tag: 'Contract', promises: promises(version), basis: { _tag: 'None' } }
  const subject = { _tag: 'Contract', parent } as const
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
  }, { _tag: 'Staff', session: writer })
  const submitted = yield* cliProposal(journal, drafted.state, {
    ...line, move: 'submit', input: { value },
  }, { _tag: 'Staff', session: writer })
  const proposalRecord = submitted.state.proposals.get(proposal)
  if (!proposalRecord) throw new Error('Missing contract proposal')
  const assigned = yield* assignProposalReview(journal, proposalRecord, session, submitted.state.read)
  const phase = assigned.state.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
  return (yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })).state
})
const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, file: string) =>
  Effect.gen(function* () {
    const working = project.tasks.get(key)?.phase._tag === 'Sent'
      ? (yield* staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })).state : project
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
      ...line, read: reviewer.state.read, move: 'review', input: { findings: { outcomes: [], notes: [] } },
    }).pipe(Effect.provideService(Authority, {
      actor: Effect.succeed(reviewAs(reviewer.state, line)),
    }))).state
  })

test('a recheck review on a Parallel leaf that breaks a Contract promise raises ContractWrong with retained BrokenPromise feedback naming the broken promise', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, plan(part('contract-fix-first'), part('contract-fix-second')))
    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1', makerSession)
    project = yield* finishPart(journal, project, firstPart, 'contract-fix-first.txt')
    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v2'), 'v2', makerSession)
    project = (yield* recordTaskCommands(journal, firstPart, project.read, [])).state
    const rechecked = project.tasks.get(firstPart)?.phase
    if (rechecked?._tag !== 'Reviewing' || rechecked.basis._tag !== 'Recheck')
      throw new Error('Expected the pinned part to recheck')
    const assigned = yield* startChild(journal, project, firstPart, session, 'Review')
    const line = { line: 'Task', key: firstPart } as const
    const quote = {
      source: { _tag: 'None' as const },
      observed: { _tag: 'Quote', file: 'contract-fix-first.txt', lines: { first: 1, last: 1 }, text: '7' },
    } as const
    const raised = yield* submit(journal, {
      ...line, read: assigned.state.read, move: 'review', input: {
        findings: {
          outcomes: taskPromptCriteria(assigned.state, assigned.state.tasks.get(firstPart)!).map((criterion, index) =>
            ({ _tag: index === 0 ? 'Breaks' as const : 'Holds' as const, criterion, evidence: quote })),
          notes: [],
        },
      },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, line)) }))
    expect(raised.state.tasks.get(firstPart)?.phase).toMatchObject({
      _tag: 'Raised',
      cause: { _tag: 'Work', reason: 'ContractWrong' },
      retained: { _tag: 'Retained', feedback: { _tag: 'BrokenPromise', promises: [{ text: promises('v2')[0] }] } },
    })
  })))))

const contractQuote = (file: string) => ({
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file, text: '7', lines: { first: 1, last: 1 } },
})
const contractFacts = (criteria: readonly { readonly _tag: string }[], file: string) =>
  criteria.filter(({ _tag }) => _tag === 'Contract').map((criterion) => ({
    _tag: 'Holds' as const, criterion, evidence: contractQuote(file),
  }))
const assignedContractRecheck = (journal: Journal, keyName: string) => Effect.gen(function* () {
  const partKey = TaskKey.make('task:' + keyName)
  const file = `${keyName}.txt`
  let project = yield* projectFor(journal)
  project = yield* openParent(journal, project, parentKey, plan(part(keyName), part(`${keyName}-sibling`)))
  project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1', makerSession)
  const previous = acceptedContract(project, parentKey)!
  project = yield* finishPart(journal, project, partKey, file)
  project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v2'), 'v2', makerSession)
  const current = acceptedContract(project, parentKey)!
  const ready = yield* recordTaskCommands(journal, partKey, project.read, [])
  const assigned = yield* startChild(journal, ready.state, partKey, session, 'Review')
  return { state: assigned.state, partKey, file, previous, current }
})

test('taskReviewCriteria on an assigned contract recheck returns only the current contract’s promises', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, partKey } = yield* assignedContractRecheck(journal, 'recheck-criteria')
    const criteria = taskReviewCriteria(state, state.tasks.get(partKey)!)
    expect(criteria.filter(({ _tag }) => _tag === 'Contract').map((criterion) =>
      criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v2')])
  })))))

test('submitting a contract recheck review with withdrawn contract promises is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, partKey, file } = yield* assignedContractRecheck(journal, 'recheck-withdrawn')
    const withdrawn = contractFacts(promises('v1').map((text) => ({ _tag: 'Contract' as const, text })), file)
    const refused = yield* Effect.result(submitReview(journal, state, partKey, { outcomes: withdrawn, notes: [] }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))))

test('submitting a contract recheck review with the current contract’s promises completes the part to Done with those outcomes', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, partKey, file } = yield* assignedContractRecheck(journal, 'recheck-complete')
    const current = contractFacts(taskReviewCriteria(state, state.tasks.get(partKey)!), file)
    const done = yield* submitReview(journal, state, partKey, { outcomes: current, notes: [] })
    const phase = done.state.tasks.get(partKey)?.phase
    expect(phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Reviewed' } })
    if (phase?._tag !== 'Done' || phase.result._tag !== 'Attempt')
      throw new Error('Expected the recheck to complete on the current contract')
    expect(phase.outcomes.flatMap((outcome) => 'criterion' in outcome && outcome.criterion._tag === 'Contract'
      ? [outcome.criterion.text] : [])).toEqual([...promises('v2')])
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(done.state)
  })))))

test('completing a contract recheck preserves the attempt’s original contract version without storing a reviewed pin', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, partKey, file, previous, current } = yield* assignedContractRecheck(journal, 'recheck-pin')
    const outcomes = contractFacts(taskReviewCriteria(state, state.tasks.get(partKey)!), file)
    const done = yield* submitReview(journal, state, partKey, { outcomes, notes: [] })
    const phase = done.state.tasks.get(partKey)?.phase
    if (phase?._tag !== 'Done' || phase.result._tag !== 'Attempt')
      throw new Error('Expected the recheck to complete on the current contract')
    expect(current.acceptedIn).toBeGreaterThan(previous.acceptedIn)
    expect(phase.result.attempt.contract).toMatchObject({
      _tag: 'Present', version: { acceptedIn: previous.acceptedIn },
    })
    expect(phase).not.toHaveProperty('reviewed')
  })))))

const assignedConcurrentContractRecheck = (journal: Journal, keyName: string) => Effect.gen(function* () {
  const partKey = TaskKey.make('task:' + keyName)
  const file = `${keyName}.txt`
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [],
    ...stagesAndRelations(direction, stages.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  let project = yield* activateTasks(journal, (yield* create(journal)).state, selected)
  const { key: draftKey, ...draft } = draftFor(project, parentKey)
  project = (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition: plan(part(keyName), part(`${keyName}-sibling`)) },
  })).state
  project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1', session)
  project = yield* finishPart(journal, project, partKey, file)
  project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v2'), 'v2', session)
  const ready = yield* recordTaskCommands(journal, partKey, project.read, [])
  const assigned = yield* startChild(journal, ready.state, partKey, session, 'Review')
  return { state: assigned.state, partKey, file }
})

test('accepting a newer contract while a contract recheck is assigned releases the review onto a Recheck with the newest promises', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: assigned, partKey } = yield* assignedConcurrentContractRecheck(journal, 'recheck-supersede-release')
    const before = assigned.read
    const state = yield* acceptContract(journal, assigned, parentKey, ProposalKey.make('proposal:contract-v3'), 'v3', session)
    const phase = state.tasks.get(partKey)?.phase
    if (phase?._tag !== 'ReadyToReview' || phase.basis._tag !== 'Recheck')
      throw new Error('Expected the released Recheck in ReadyToReview')
    expect(phase.basis.changed.map((criterion) =>
      criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v3')])
    expect((yield* journal.eventsAfter(before)).slice(-3).map((event) => [event.line, event.move])).toEqual([
      ['Proposal', 'next'], ['Task', 'release'], ['Task', 'recheck'],
    ])
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))))

test('a contract recheck child released by a newer contract acceptance is refused if it submits a late review', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: assigned, partKey, file } = yield* assignedConcurrentContractRecheck(journal, 'recheck-supersede-late')
    const line = taskLine(partKey)
    const child = reviewAs(assigned, line)
    const superseded = yield* acceptContract(journal, assigned, parentKey, ProposalKey.make('proposal:contract-v3'), 'v3', session)
    const late = yield* Effect.result(submit(journal, {
      ...line, read: superseded.read, move: 'review',
      input: { findings: { outcomes: contractFacts(taskReviewCriteria(superseded, superseded.tasks.get(partKey)!), file), notes: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(child) })))
    expect(late).toMatchObject({ _tag: 'Failure' })
    expect(yield* journal.eventsAfter(superseded.read)).toEqual([])
  })))))

const reportedAfterContractChange = (journal: Journal, keyName: string) => Effect.gen(function* () {
  const partKey = TaskKey.make('task:' + keyName)
  const file = `${keyName}.txt`
  let project = yield* projectFor(journal)
  project = yield* openParent(journal, project, parentKey, plan(part(keyName), part(`${keyName}-sibling`)))
  project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1', makerSession)
  project = (yield* staffInput(journal, { ...taskLine(partKey), read: project.read, move: 'next', input: {} })).state
  const working = project.tasks.get(partKey)?.phase
  if (working?._tag !== 'Working' || working.attempt.contract._tag !== 'Present')
    throw new Error('Expected the working attempt to pin the earlier contract')
  project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v2'), 'v2', makerSession)
  const reported = (yield* staffInput(journal, {
    ...taskLine(partKey), read: project.read, move: 'next',
    input: {
      attempt: 1, answer: 'Checked result',
      files: [{ path: file, image: { _tag: 'Present', contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }],
    },
  })).state
  return { state: reported, partKey, file }
})

test('reporting a part started under an earlier contract includes the newer contract promises accepted before it reports in taskReviewCriteria', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, partKey } = yield* reportedAfterContractChange(journal, 'report-v2-criteria')
    const phase = state.tasks.get(partKey)?.phase
    if (phase?._tag !== 'ReadyToReview') throw new Error('Expected the reported part in ReadyToReview')
    expect(taskReviewCriteria(state, state.tasks.get(partKey)!)
      .filter(({ _tag }) => _tag === 'Contract')
      .map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v2')])
  })))))

test('submitting the first review of a part started under an earlier contract without the newer accepted promises is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: reported, partKey } = yield* reportedAfterContractChange(journal, 'report-v2-review')
    const ready = (yield* recordTaskCommands(journal, partKey, reported.read, [])).state
    const reviewing = ready.tasks.get(partKey)?.phase
    if (reviewing?._tag !== 'Reviewing') throw new Error('Expected the reported part in Reviewing')
    const assigned = (yield* startChild(journal, ready, partKey, session, 'Review')).state
    const refused = yield* Effect.result(submitReview(journal, assigned, partKey, { outcomes: [], notes: [] }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(assigned.read)).toEqual([])
  })))))

const serialFirst = TaskKey.make('task:serial-overlap-first')
const serialSecond = TaskKey.make('task:serial-overlap-second')
const sharedFile = 'shared.txt'
const taskLine = (key: typeof TaskKey.Type) => ({ line: 'Task', key } as const)

const serialDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, ['Write the first part', 'Finish the second part'].map((name) => ({ name, role: host.key }))),
})

const serialPart = (
  task: typeof TaskKey.Type, after: readonly typeof TaskKey.Type[] = [], stage = 'Write the first part',
) => ({
  task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
  reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage, order: after.length
    ? { _tag: 'Serial' as const, after, needs: 'Result' as const }
    : { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
})
const serialSplit = (...parts: ReturnType<typeof serialPart>[]) => ({
  why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.', parts,
})
const wholeFile = (contents: string, changed: number, path = sharedFile) => ({
  path, image: { _tag: 'Present' as const, contents }, changed: [{ first: changed, last: changed }],
})
const lineQuote = (line: number, contents: string, path = sharedFile) => ({
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file: path, lines: { first: line, last: line }, text: contents },
})
const reportFile = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, result: ReturnType<typeof wholeFile>, attempt: number,
) => staffInput(journal, {
  ...taskLine(key), read: project.read, move: 'next', input: { attempt, answer: 'Checked result', files: [result] },
})
const assignedReview = (journal: Journal, project: Project, key: typeof TaskKey.Type) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag === 'Reviewing' && phase.assignment._tag === 'Assigned') return Effect.succeed(project)
  return Effect.map(startChild(journal, project, key, session, 'Review'), ({ state }) => state)
}
const submitReview = (journal: Journal, project: Project, key: typeof TaskKey.Type, findings: unknown) =>
  submit(journal, { ...taskLine(key), read: project.read, move: 'review', input: { findings } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, taskLine(key))) }),
  )
const finishSerialPart = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, result: ReturnType<typeof wholeFile>, cited: unknown,
) => Effect.gen(function* () {
  const phase = project.tasks.get(key)?.phase
  const working = phase?._tag === 'Working' ? project
    : (yield* staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {} })).state
  const current = working.tasks.get(key)?.phase
  if (current?._tag !== 'Working') throw new Error('Expected the part to be working')
  const written = yield* reportFile(journal, working, key, result, current.attempt.number)
  const ready = yield* recordTaskCommands(journal, key, written.state.read, [])
  const reviewer = yield* assignedReview(journal, ready.state, key)
  const findings = {
    outcomes: taskReviewCriteria(reviewer, reviewer.tasks.get(key)!).map((criterion) =>
      ({ _tag: 'Holds' as const, criterion, evidence: cited })),
    notes: [],
  }
  return yield* submitReview(journal, reviewer, key, findings)
})

test('submitting a parent review over a collection with an untraced partial serial overlap is refused with InvalidEvidence without appending events', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* activateTasks(journal, (yield* create(journal)).state, serialDirection)
    const { key, ...draft } = draftFor(active)
    const initial = (yield* ownerInput(journal, {
      ...taskLine(key), read: active.read, move: 'open',
      input: { ...draft, _tag: 'Partition', partition: serialSplit(serialPart(serialFirst), serialPart(serialSecond, [serialFirst])) },
    })).state
    const earlier = { ...wholeFile('OLD\nKEPT\nTHIRD', 1), changed: [{ first: 1, last: 2 }] }
    const a = yield* finishSerialPart(journal, initial, serialFirst, earlier, lineQuote(2, 'KEPT'))
    const b = yield* finishSerialPart(journal, a.state, serialSecond, wholeFile('NEW\nLOST\nTHIRD', 1), lineQuote(1, 'NEW'))
    const reviewer = yield* assignedReview(journal, b.state, taskKey)

    const cited = { ...lineQuote(1, 'NEW'), source: { _tag: 'Part', task: serialSecond, doneIn: b.event.number } }
    const findings = {
      outcomes: taskReviewCriteria(reviewer, reviewer.tasks.get(taskKey)!).map((criterion) =>
        ({ _tag: 'Holds' as const, criterion, evidence: cited })),
      notes: [],
    }
    const refused = yield* Effect.result(submitReview(journal, reviewer, taskKey, findings))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(reviewer.read)).toEqual([])
    expect(reviewer.tasks.get(taskKey)?.phase._tag).toBe('Reviewing')
  })))))

test('a leaf review whose prompt rule cites captured CommandOutput evidence from the same task completes the task to Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const promptRule = promptDirection.standards[0]!.rules[0]!
    const commandRule = direction.standards[0]!.rules[0]!
    const withBoth = Schema.decodeUnknownSync(Direction)({
      ...direction, standards: [{
        ...direction.standards[0], rules: [commandRule, promptRule],
      }],
    })
    const working = (yield* toWorking(journal, withBoth)).state
    const workingPhase = working.tasks.get(taskKey)?.phase
    if (workingPhase?._tag !== 'Working') throw new Error('Expected the leaf to be working')
    const written = yield* reportFile(journal, working, taskKey, wholeFile('7', 1, 'output'), workingPhase.attempt.number)
    // The task’s Rule set includes a command, so the captured outcome is available to the review.
    const outcome = Schema.decodeUnknownSync(CommandOutcome)({
      _tag: 'Holds', criterion: commandRule,
      evidence: { source: { _tag: 'None' }, observed: {
        _tag: 'CommandOutput', command: { _tag: 'Command', text: 'bun test' }, exit: 0, stdout: 'ok', stderr: '',
      } },
    })
    const ready = (yield* recordTaskCommands(journal, taskKey, written.state.read, [outcome])).state
    const reviewer = yield* assignedReview(journal, ready, taskKey)
    const directionValue = ready.tasks.get(taskKey)!.direction.value
    const findings = {
      outcomes: [
        { _tag: 'Holds', criterion: { _tag: 'Direction', name: directionValue.name, brief: directionValue.brief },
          evidence: { ...lineQuote(1, '7', 'output') } },
        { _tag: 'Holds', criterion: promptRule, evidence: outcome.evidence },
      ],
      notes: [],
    }
    const done = yield* submitReview(journal, reviewer, taskKey, findings)
    expect(done.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(done.state)
  })))))

const handoffFirst = TaskKey.make('task:handoff-first')
const handoffSecond = TaskKey.make('task:handoff-second')
const workerSessionKey = StaffSessionKey.make('session:2')
const pairedDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [
    { name: 'Write the first part', role: host.key },
    { name: 'Begin the handoff', role: maker.key },
    { name: 'Finish the handoff', role: maker.key },
  ]),
})

const handoffInReview = (journal: Journal, availability: 'Paused' | 'Ended') => Effect.gen(function* () {
  const staffed = yield* sharedStaffing(journal)
  const active = yield* activateTasks(journal, staffed, pairedDirection)
  const live = (yield* launchStaff(journal, active, 1, 2)).state
  const worker = live.sessions.get(workerSessionKey)
  if (worker?._tag !== 'Live') throw new Error('Expected the maker session')
  const { key, ...draft } = draftFor(active)
  const opened = (yield* ownerInput(journal, {
    ...taskLine(key), read: active.read, move: 'open',
    input: {
      ...draft, _tag: 'Partition',
      partition: serialSplit(serialPart(handoffFirst), serialPart(handoffSecond, [handoffFirst], 'Begin the handoff')),
    },
  })).state
  const forward = yield* finishSerialPart(journal, opened, handoffFirst, wholeFile('A1\nFACT', 1), lineQuote(1, 'A1'))
  const working = yield* staffInput(journal, {
    ...taskLine(handoffSecond), read: forward.state.read, move: 'next', input: {},
  }, worker)
  const written = yield* staffInput(journal, {
    ...taskLine(handoffSecond), read: working.state.read, move: 'next',
    input: { attempt: 1, answer: 'Checked result', files: [wholeFile('B1\nFACT', 1)] },
  }, worker)
  const ready = yield* recordTaskCommands(journal, handoffSecond, written.state.read, [])
  const reviewer = yield* assignedReview(journal, ready.state, handoffSecond)
  const observed = (yield* observeSession(journal, reviewer, worker.key, availability)).state
  const breaks = {
    outcomes: taskReviewCriteria(observed, observed.tasks.get(handoffSecond)!).map((criterion) =>
      ({ _tag: 'Breaks' as const, criterion, evidence: lineQuote(1, 'B1') })),
    notes: [],
  }
  return { state: observed, worker, breaks }
})

test('a direct review Breaks verdict while the worker session is Paused returns the task to Working on the paused attempt', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, worker, breaks } = yield* handoffInReview(journal, 'Paused')
    const returned = yield* submitReview(journal, state, handoffSecond, breaks)
    expect(returned.event).toMatchObject({ ...taskLine(handoffSecond), from: 'Reviewing', move: 'back' })
    expect(returned.state.tasks.get(handoffSecond)?.phase).toMatchObject({
      _tag: 'Working', attempt: { number: 1, actor: { key: worker.key } },
    })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(returned.state)
  })))))

test('a direct review Breaks verdict after the worker session has Ended returns the task to Sent with Review feedback', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, breaks } = yield* handoffInReview(journal, 'Ended')
    const returned = yield* submitReview(journal, state, handoffSecond, breaks)
    expect(returned.event).toMatchObject({ ...taskLine(handoffSecond), from: 'Reviewing', move: 'back' })
    expect(returned.state.tasks.get(handoffSecond)?.phase).toMatchObject({
      _tag: 'Sent', feedback: { _tag: 'Review' },
    })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(returned.state)
  })))))

test('starting a Parallel part via Task.next succeeds while a newer contract version is Drafting', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, plan(part('draft-first'), part('draft-second')))
    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1', makerSession)
    const draft = { line: 'Proposal', key: ProposalKey.make('proposal:contract-v2') } as const
    const value = { _tag: 'Contract' as const, promises: promises('v2'), basis: { _tag: 'None' as const } }
    project = (yield* cliProposal(journal, project, {
      ...draft, move: 'open', input: { subject: { _tag: 'Contract' as const, parent: parentKey }, previous: { _tag: 'None' }, value },
    }, { _tag: 'Staff', session: makerSession })).state
    const firstDraftPart = TaskKey.make('task:draft-first')
    const started = yield* staffInput(journal, {
      ...taskLine(firstDraftPart), read: project.read, move: 'next', input: {},
    })
    expect(started.state.tasks.get(firstDraftPart)?.phase).toMatchObject({
      _tag: 'Working',
      attempt: { contract: { _tag: 'Present', version: { value: { promises: promises('v1') } } } },
    })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(started.state)
  })))))

const breakFirst = TaskKey.make('task:break-first')
const breakSecond = TaskKey.make('task:break-second')
const brokenPromiseQuote = {
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file: 'break-second.txt', lines: { first: 1, last: 1 }, text: '7' },
} as const
const otherBrokenPromiseQuote = {
  ...brokenPromiseQuote,
  observed: { ...brokenPromiseQuote.observed, file: 'break-first.txt' },
} as const

const raiseBrokenPromises = (journal: Journal) => Effect.gen(function* () {
  let project = yield* projectFor(journal)
  project = yield* openParent(journal, project, parentKey, plan(part('break-first'), part('break-second')))
  project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1', makerSession)
  project = yield* finishPart(journal, project, breakFirst, 'break-first.txt')
  project = yield* finishPart(journal, project, breakSecond, 'break-second.txt')
  if (project.tasks.get(parentKey)?.phase._tag !== 'Reviewing') throw new Error('Expected parent to enter Reviewing')
  const assigned = yield* startChild(journal, project, parentKey, session, 'Review')
  const broken = promises('v1')[0]!
  const raised = yield* submitReview(journal, assigned.state, parentKey, {
    outcomes: taskReviewCriteria(assigned.state, assigned.state.tasks.get(parentKey)!).map((criterion) =>
      criterion._tag === 'Contract'
        ? { _tag: 'Breaks' as const, criterion, evidence: criterion.text === broken ? brokenPromiseQuote : otherBrokenPromiseQuote }
        : { _tag: 'Holds' as const, criterion, evidence: brokenPromiseQuote }),
    notes: [],
  })
  return { raised, broken }
})

const acceptReplacementContract = (journal: Journal) => Effect.gen(function* () {
  const { raised, broken } = yield* raiseBrokenPromises(journal)
  const assessed = yield* staffInput(journal, {
    ...taskLine(parentKey), read: raised.state.read, move: 'assess',
    input: { missed: 'Guidance', why: 'The first promise was not kept.' },
  })
  const line = { line: 'Proposal', key: ProposalKey.make('proposal:contract-fix') } as const
  const replacement = promises('replacement')
  const submitted = yield* cliProposal(journal, assessed.state, {
    ...line, move: 'submit', input: {
      subject: { _tag: 'Contract', parent: parentKey },
      value: { _tag: 'Contract', promises: replacement, basis: { _tag: 'None' } },
    },
  }, { _tag: 'Staff', session: makerSession })
  const proposal = submitted.state.proposals.get(line.key)
  if (!proposal) throw new Error('Missing replacement contract')
  const review = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
  const phase = review.state.proposals.get(line.key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing review')
  const accepted = yield* cliProposal(journal, review.state, {
    ...line, move: 'review', input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })
  return { review, accepted, broken, replacement }
})

test('a parent review breaking contract promises raises ContractWrong with retained BrokenPromise feedback', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { raised } = yield* raiseBrokenPromises(journal)
    expect(raised.state.tasks.get(parentKey)?.phase).toMatchObject({
      _tag: 'Raised', cause: { _tag: 'Work', reason: 'ContractWrong' },
      retained: { _tag: 'Retained', feedback: { _tag: 'BrokenPromise' } },
    })
  })))))

test('accepting a replacement contract on a raised parent appends Task.applyFix returning it to Split', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { accepted } = yield* acceptReplacementContract(journal)
    expect(accepted.following.map(({ line, from, move }) => [line, from, move]))
      .toContainEqual(['Task', 'Raised', 'applyFix'])
    expect(accepted.state.tasks.get(parentKey)?.phase).toMatchObject({
      _tag: 'Split', feedback: { _tag: 'BrokenPromise' },
    })
  })))))

test('folding a replacement contract acceptance without its required Task.applyFix companion is refused with WrongMove', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { review, accepted } = yield* acceptReplacementContract(journal)
    expect(Result.getOrThrow(Result.flip(fold([accepted.event], review.state, journalGuidance(journal).snapshot()))))
      .toMatchObject({ code: 'WrongMove' })
  })))))

test('applying a replacement contract returns each cited part via Done.back with its own broken promise text', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { accepted, broken } = yield* acceptReplacementContract(journal)
    expect(accepted.state.tasks.get(breakSecond)?.phase).toMatchObject({
      _tag: 'Sent', feedback: { _tag: 'BrokenPromise', promises: [{ text: broken }] },
    })
    expect(accepted.state.tasks.get(breakFirst)?.phase).toMatchObject({
      _tag: 'Sent', feedback: { _tag: 'BrokenPromise', promises: [{ text: promises('v1')[1] }] },
    })
    expect(accepted.following).toContainEqual(expect.objectContaining({
      key: breakFirst, from: 'Done', move: 'back', input: {
        _tag: 'BrokenPromise', promises: [{ text: promises('v1')[1], evidence: otherBrokenPromiseQuote }],
      },
    }))
    expect(accepted.following).toContainEqual(expect.objectContaining({
      key: breakSecond, from: 'Done', move: 'back', input: {
        _tag: 'BrokenPromise', promises: [{ text: broken, evidence: brokenPromiseQuote }],
      },
    }))
  })))))

test('accepting a replacement contract makes version 2 the parent’s applicable contract', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { accepted, replacement } = yield* acceptReplacementContract(journal)
    const parent = accepted.state.tasks.get(parentKey)!
    expect(Number(acceptedContract(accepted.state, parentKey)?.number)).toBe(2)
    expect(JSON.stringify(acceptedContract(accepted.state, parentKey)?.value.promises)).toBe(JSON.stringify(replacement))
    expect(JSON.stringify(applicableContract(accepted.state, parent, accepted.state.read)?.value.promises)).toBe(JSON.stringify(replacement))
  })))))

test('opening a replacement contract draft leaves acceptedContract on the previously accepted version', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, plan(part('pending-first'), part('pending-second')))
    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1', makerSession)
    const before = acceptedContract(project, parentKey)
    const drafted = yield* cliProposal(journal, project, {
      line: 'Proposal', key: ProposalKey.make('proposal:contract-v2'), move: 'open',
      input: {
        subject: { _tag: 'Contract', parent: parentKey }, previous: { _tag: 'None' },
        value: { _tag: 'Contract', promises: promises('v2'), basis: { _tag: 'None' } },
      },
    }, { _tag: 'Staff', session: makerSession })
    expect(acceptedContract(drafted.state, parentKey)).toEqual(before)
  })))))

const reusePiece = TaskKey.make('task:reuse-piece')
const reuseOtherPiece = TaskKey.make('task:reuse-other')
const reuseHistory = (journal: Journal) => Effect.map(
  journal.eventsAfter(ReadPosition.make(0)),
  (events) => Result.getOrThrow(historyOf(events, journalGuidance(journal).snapshot())),
)
const reuseCollection = (phase: Task['phase']) => phase._tag === 'ReadyToReview' && phase.result._tag === 'CollectedResults'
  ? phase.result : phase._tag === 'Reviewing' && phase.result._tag === 'CollectedResults' ? phase.result : undefined
const reuseFacts = (project: Project, key: Of<typeof TaskKey>, evidence: unknown, verdict: 'Holds' | 'Breaks' = 'Holds') => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(key)!).map((criterion) => ({
    _tag: verdict, criterion, evidence,
  })),
  notes: [],
})
const finishReusePart = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, result: ReturnType<typeof wholeFile>,
  evidence: unknown, live = session,
) => Effect.gen(function* () {
  const phase = project.tasks.get(key)?.phase
  const working = phase?._tag === 'Working' ? project
    : (yield* staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {} }, live)).state
  const current = working.tasks.get(key)?.phase
  if (current?._tag !== 'Working') throw new Error('Expected the part to be working')
  const written = yield* staffInput(journal, {
    ...taskLine(key), read: working.read, move: 'next',
    input: { attempt: current.attempt.number, answer: 'Checked result', files: [result] },
  }, live)
  const ready = yield* recordTaskCommands(journal, key, written.state.read, [])
  const reviewer = yield* assignedReview(journal, ready.state, key)
  const completed = yield* submitReview(journal, reviewer, key, reuseFacts(reviewer, key, evidence))
  return { ...completed, before: reviewer }
})
const openSerialSplit = (journal: Journal, after: readonly Of<typeof TaskKey>[]) => Effect.gen(function* () {
  const active = yield* activateTasks(journal, (yield* create(journal)).state, serialDirection)
  const { key, ...draft } = draftFor(active)
  return (yield* ownerInput(journal, {
    ...taskLine(key), read: active.read, move: 'open',
    input: { ...draft, _tag: 'Partition', partition: serialSplit(serialPart(serialFirst), serialPart(serialSecond, after)) },
  })).state
})
const openSerialHandoff = (journal: Journal, after: readonly Of<typeof TaskKey>[]) => Effect.gen(function* () {
  const staffed = yield* sharedStaffing(journal)
  const active = yield* activateTasks(journal, staffed, pairedDirection)
  const live = (yield* launchStaff(journal, active, 1, 2)).state
  const worker = live.sessions.get(workerSessionKey)
  if (worker?._tag !== 'Live') throw new Error('Expected the maker session')
  const { key, ...draft } = draftFor(active)
  const opened = (yield* ownerInput(journal, {
    ...taskLine(key), read: active.read, move: 'open',
    input: {
      ...draft, _tag: 'Partition',
      partition: serialSplit(serialPart(serialFirst), serialPart(serialSecond, after, 'Begin the handoff')),
    },
  })).state
  return { state: opened, worker }
})
const prepareSerialReturn = (journal: Journal, splitState: Project, live = session) => Effect.gen(function* () {
  const doneFirst = yield* finishReusePart(journal, splitState, serialFirst, wholeFile('A1\nFACT\nC1', 3), lineQuote(3, 'C1'))
  const firstReference = { task: serialFirst, doneIn: doneFirst.event.number }
  const doneLater = yield* finishReusePart(journal, doneFirst.state, serialSecond, wholeFile('B1\nFACT\nC1', 1), lineQuote(2, 'FACT'), live)
  const laterReference = { task: serialSecond, doneIn: doneLater.event.number }
  const reviewer = yield* assignedReview(journal, doneLater.state, taskKey)
  const returned = yield* submitReview(journal, reviewer, taskKey, reuseFacts(
    reviewer, taskKey, { ...lineQuote(3, 'C1'), source: { _tag: 'Part', ...firstReference } }, 'Breaks'))
  return { state: returned.state, firstReference, laterReference }
})
const reuseRepairs = {
  Unrelated: { file: wholeFile('B1\nFACT\nC1repair', 3), quote: lineQuote(1, 'B1') },
  SameLine: { file: wholeFile('A1rep\nFACT\nC1', 1), quote: lineQuote(1, 'A1rep') },
  ChangedFact: { file: wholeFile('B1\nOVER\nC1', 2), quote: lineQuote(1, 'B1') },
} as const
const repairSerialFirst = (journal: Journal, state: Project, repair: keyof typeof reuseRepairs) =>
  finishReusePart(journal, state, serialFirst, reuseRepairs[repair].file, reuseRepairs[repair].quote)
const returnDonePartOnBreak = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* openSerialHandoff(journal, [serialFirst])
  const doneFirst = yield* finishReusePart(journal, opened.state, serialFirst, wholeFile('A1\nFACT\nC1', 1), lineQuote(1, 'A1'))
  const doneSecond = yield* finishReusePart(journal, doneFirst.state, serialSecond, wholeFile('B1\nFACT\nC1', 1), lineQuote(1, 'B1'), opened.worker)
  const secondReference = { task: serialSecond, doneIn: doneSecond.event.number }
  const reviewer = yield* assignedReview(journal, doneSecond.state, taskKey)
  const paused = (yield* observeSession(journal, reviewer, workerSessionKey, 'Paused')).state
  const returned = yield* submitReview(journal, paused, taskKey, reuseFacts(
    paused, taskKey, { ...lineQuote(1, 'B1'), source: { _tag: 'Part', ...secondReference } }, 'Breaks'))
  return { returned, worker: opened.worker, secondReference }
})

test('reviewing a reassembled parent after an unrelated serial repair completes the parent to Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const prepared = yield* prepareSerialReturn(journal, yield* openSerialSplit(journal, [serialFirst]))
    const repeated = yield* repairSerialFirst(journal, prepared.state, 'Unrelated')
    const collection = reuseCollection(repeated.state.tasks.get(taskKey)!.phase)!
    const reviewer = yield* assignedReview(journal, repeated.state, taskKey)
    const evidence = { ...lineQuote(3, 'C1repair'), source: { _tag: 'Part', ...collection.results[0]! } }
    const closed = yield* submitReview(journal, reviewer, taskKey, reuseFacts(reviewer, taskKey, evidence))
    expect(closed.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(closed.state)
  })))))

test('a serial repair that leaves the later part’s changed line untouched reuses the later result', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const prepared = yield* prepareSerialReturn(journal, yield* openSerialSplit(journal, [serialFirst]))
    const repeated = yield* finishReusePart(journal, prepared.state, serialFirst, wholeFile('A1\nFACT\nC1repair', 3), lineQuote(3, 'C1repair'))
    expect(repeated.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[taskKey, 'Split', 'next'], [taskKey, 'ReadyToReview', 'next']])
    expect(repeated.state.tasks.get(serialSecond)?.phase._tag).toBe('Done')
    const history = yield* reuseHistory(journal)
    const decided = Result.getOrThrow(applyEvent(repeated.before, repeated.event, history))
    expect(reusable(decided, history, decided.tasks.get(taskKey)!, decided.tasks.get(serialSecond)!)).toBe('Reuse')
  })))))

test('returning a serial part on a Reuse invalidation leaves its retryCount unchanged', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const prepared = yield* prepareSerialReturn(journal, yield* openSerialSplit(journal, [serialFirst]))
    const retries = prepared.state.tasks.get(serialSecond)!.retryCount
    const repeated = yield* repairSerialFirst(journal, prepared.state, 'SameLine')
    const history = yield* reuseHistory(journal)
    const decided = Result.getOrThrow(applyEvent(repeated.before, repeated.event, history))
    expect(reusable(decided, history, decided.tasks.get(taskKey)!, decided.tasks.get(serialSecond)!)).toBe('ReviewAgain')
    expect(repeated.state.tasks.get(serialSecond)!.retryCount).toBe(retries)
  })))))

test('returning a serial part on a Reuse invalidation keeps its pinned direction', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const prepared = yield* prepareSerialReturn(journal, yield* openSerialSplit(journal, [serialFirst]))
    const pinned = prepared.state.tasks.get(taskKey)!.direction
    const repeated = yield* repairSerialFirst(journal, prepared.state, 'ChangedFact')
    const history = yield* reuseHistory(journal)
    const decided = Result.getOrThrow(applyEvent(repeated.before, repeated.event, history))
    expect(reusable(decided, history, decided.tasks.get(taskKey)!, decided.tasks.get(serialSecond)!)).toBe('ReviewAgain')
    expect(repeated.state.tasks.get(serialSecond)!.direction).toEqual(pinned)
  })))))

test('reworking a serial part returned after a SameLine repair re-collects the parent with both fresh Done references', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const prepared = yield* prepareSerialReturn(journal, yield* openSerialSplit(journal, [serialFirst]))
    const repeated = yield* repairSerialFirst(journal, prepared.state, 'SameLine')
    const fresh = yield* finishReusePart(journal, repeated.state, serialSecond, wholeFile('B2\nFACT\nC1', 1), lineQuote(2, 'FACT'))
    expect(fresh.state.tasks.get(serialSecond)?.phase).toMatchObject({ _tag: 'Done' })
    expect(Number(fresh.state.tasks.get(serialSecond)!.changedIn)).toBeGreaterThan(Number(repeated.event.number))
    expect(reuseCollection(fresh.state.tasks.get(taskKey)!.phase)!.results).toEqual([
      { task: serialFirst, doneIn: repeated.event.number },
      { task: serialSecond, doneIn: fresh.event.number },
    ])
    expect(reusable(fresh.state, yield* reuseHistory(journal), fresh.state.tasks.get(taskKey)!, fresh.state.tasks.get(serialSecond)!)).toBe('Reuse')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(fresh.state)
  })))))

test('reworking a serial part returned after a ChangedFact repair re-collects the parent with both fresh Done references', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const prepared = yield* prepareSerialReturn(journal, yield* openSerialSplit(journal, [serialFirst]))
    const repeated = yield* repairSerialFirst(journal, prepared.state, 'ChangedFact')
    const fresh = yield* finishReusePart(journal, repeated.state, serialSecond, wholeFile('B2\nOVER\nC1', 1), lineQuote(2, 'OVER'))
    expect(fresh.state.tasks.get(serialSecond)?.phase).toMatchObject({ _tag: 'Done' })
    expect(Number(fresh.state.tasks.get(serialSecond)!.changedIn)).toBeGreaterThan(Number(repeated.event.number))
    expect(reuseCollection(fresh.state.tasks.get(taskKey)!.phase)!.results).toEqual([
      { task: serialFirst, doneIn: repeated.event.number },
      { task: serialSecond, doneIn: fresh.event.number },
    ])
    expect(reusable(fresh.state, yield* reuseHistory(journal), fresh.state.tasks.get(taskKey)!, fresh.state.tasks.get(serialSecond)!)).toBe('Reuse')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(fresh.state)
  })))))

test('an independent later part is reused when an earlier part repairs the same line', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const prepared = yield* prepareSerialReturn(journal, yield* openSerialSplit(journal, []))
    const repeated = yield* repairSerialFirst(journal, prepared.state, 'SameLine')
    expect(repeated.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[taskKey, 'Split', 'next'], [taskKey, 'ReadyToReview', 'next']])
    expect(repeated.state.tasks.get(serialSecond)?.phase).toEqual(prepared.state.tasks.get(serialSecond)?.phase)
    expect(reuseCollection(repeated.state.tasks.get(taskKey)!.phase)!.results).toEqual([
      { task: serialFirst, doneIn: repeated.event.number }, prepared.laterReference,
    ])
    const history = yield* reuseHistory(journal)
    const decided = Result.getOrThrow(applyEvent(repeated.before, repeated.event, history))
    expect(reusable(decided, history, decided.tasks.get(taskKey)!, decided.tasks.get(serialSecond)!)).toBe('Reuse')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(repeated.state)
  })))))

test('a serial Reuse return for a part whose worker session has Ended moves it to Sent with no feedback', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openSerialHandoff(journal, [serialFirst])
    const prepared = yield* prepareSerialReturn(journal, opened.state, opened.worker)
    const retries = prepared.state.tasks.get(serialSecond)!.retryCount
    const pinned = prepared.state.tasks.get(taskKey)!.direction
    const ended = (yield* observeSession(journal, prepared.state, workerSessionKey, 'Ended')).state
    const repeated = yield* repairSerialFirst(journal, ended, 'SameLine')
    expect(repeated.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[serialSecond, 'Done', 'back']])
    expect(repeated.state.tasks.get(serialSecond)?.phase).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'None' } })
    expect(repeated.state.tasks.get(serialSecond)!.retryCount).toBe(retries)
    expect(repeated.state.tasks.get(serialSecond)!.direction).toEqual(pinned)
    const history = yield* reuseHistory(journal)
    const decided = Result.getOrThrow(applyEvent(repeated.before, repeated.event, history))
    expect(reusable(decided, history, decided.tasks.get(taskKey)!, decided.tasks.get(serialSecond)!)).toBe('ReviewAgain')
  })))))

test('a serial Reuse return on a split later part moves it through Split to Reviewing with its own collected parts', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openSerialHandoff(journal, [serialFirst])
    let state = (yield* staffInput(journal, {
      ...taskLine(serialSecond), read: opened.state.read, move: 'split',
      input: serialSplit(serialPart(reusePiece, [], 'Begin the handoff'), serialPart(reuseOtherPiece, [], 'Begin the handoff')),
    })).state
    const doneFirst = yield* finishReusePart(journal, state, serialFirst, wholeFile('A1\nFACT\nC1', 3), lineQuote(3, 'C1'))
    const firstReference = { task: serialFirst, doneIn: doneFirst.event.number }
    const donePiece = yield* finishReusePart(journal, doneFirst.state, reusePiece, wholeFile('P\nFACT\nC1', 1), lineQuote(2, 'FACT'), opened.worker)
    const pieceReference = { task: reusePiece, doneIn: donePiece.event.number }
    const doneOther = yield* finishReusePart(journal, donePiece.state, reuseOtherPiece, wholeFile('O\nFACT', 1, 'other.txt'), lineQuote(2, 'FACT', 'other.txt'), opened.worker)
    const otherReference = { task: reuseOtherPiece, doneIn: doneOther.event.number }
    const segment = yield* assignedReview(journal, doneOther.state, serialSecond)
    const segmentEvidence = { ...lineQuote(1, 'P'), source: { _tag: 'Part', ...pieceReference } }
    const segmentDone = yield* submitReview(journal, segment, serialSecond, reuseFacts(segment, serialSecond, segmentEvidence))
    const rootReviewer = yield* assignedReview(journal, segmentDone.state, taskKey)
    const returned = yield* submitReview(journal, rootReviewer, taskKey, reuseFacts(
      rootReviewer, taskKey, { ...lineQuote(3, 'C1'), source: { _tag: 'Part', ...firstReference } }, 'Breaks'))
    state = returned.state
    const repeated = yield* repairSerialFirst(journal, state, 'SameLine')
    expect(repeated.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move])).toEqual([
      [serialSecond, 'Done', 'back'],
      [serialSecond, 'Split', 'next'],
      [serialSecond, 'ReadyToReview', 'next'],
    ])
    expect(repeated.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Split' })
    const collection = repeated.state.tasks.get(serialSecond)?.phase
    expect(collection).toMatchObject({
      _tag: 'Reviewing', result: { _tag: 'CollectedResults', results: [pieceReference, otherReference], feedback: { _tag: 'None' } },
    })
    const history = yield* reuseHistory(journal)
    const decided = Result.getOrThrow(applyEvent(repeated.before, repeated.event, history))
    expect(reusable(decided, history, decided.tasks.get(taskKey)!, decided.tasks.get(serialSecond)!)).toBe('ReviewAgain')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(repeated.state)
  })))))

test('reporting a task with only empty file contents is refused with InvalidEvidence without appending events', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const splitState = yield* openSerialSplit(journal, [serialFirst])
    const working = yield* staffInput(journal, { ...taskLine(serialFirst), read: splitState.read, move: 'next', input: {} })
    const refused = yield* Effect.result(staffInput(journal, {
      ...taskLine(serialFirst), read: working.state.read, move: 'next',
      input: { attempt: 1, answer: 'Checked result', files: [{ path: sharedFile, image: { _tag: 'Present', contents: '' }, changed: [] }] },
    }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(working.state.tasks.get(serialFirst)?.phase).toMatchObject({ _tag: 'Working' })
    expect(yield* journal.eventsAfter(working.state.read)).toEqual([])
  })))))

test('returning a Done part on a parent review Break records the scoped part citation on its Done.back event', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { returned, secondReference } = yield* returnDonePartOnBreak(journal)
    const returnedEvent = returned.following[0]
    if (returnedEvent?.line !== 'Task' || returnedEvent.from !== 'Done' || returnedEvent.move !== 'back' ||
        !('_tag' in returnedEvent.input) || returnedEvent.input._tag !== 'Break')
      throw new Error('Expected the part’s own break event')
    expect(returnedEvent.input.breaks[0]).toMatchObject({ evidence: { source: { _tag: 'Part', ...secondReference } } })
  })))))

test('picking up a Done part returned after a Break starts attempt 2 on the resumed worker session', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { returned, worker } = yield* returnDonePartOnBreak(journal)
    const reset = (yield* observeSession(journal, returned.state, workerSessionKey, 'Live')).state
    const picked = (yield* staffInput(journal, { ...taskLine(serialSecond), read: reset.read, move: 'next', input: {} }, worker)).state
    expect(picked.tasks.get(serialSecond)?.phase).toMatchObject({
      _tag: 'Working', attempt: { number: 2, actor: { key: workerSessionKey } },
    })
  })))))

test('completing a resumed attempt after a Done Break records attempt 2 in the Done result', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { returned, worker } = yield* returnDonePartOnBreak(journal)
    const reset = (yield* observeSession(journal, returned.state, workerSessionKey, 'Live')).state
    const picked = (yield* staffInput(journal, { ...taskLine(serialSecond), read: reset.read, move: 'next', input: {} }, worker)).state
    const continued = yield* finishReusePart(journal, picked, serialSecond, wholeFile('B2\nFACT\nC1', 1), lineQuote(1, 'B2'), worker)
    const phase = continued.state.tasks.get(serialSecond)?.phase
    if (phase?._tag !== 'Done' || phase.result._tag !== 'Attempt') throw new Error('Expected the second result')
    expect(Number(phase.result.attempt.number)).toBe(2)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(continued.state)
  })))))

const markerObservedRule = {
  _tag: 'Rule' as const, name: 'Observed marker', brief: 'Observe the live artifact.',
  verification: { _tag: 'Command' as const, text: 'cat marker' },
  knownBreaks: [],
  examples: { holds: [{ _tag: 'MadeUp' as const, text: 'Observed.' }], breaks: [{ _tag: 'MadeUp' as const, text: 'Not observed.' }] },
}
const markerDirection: Direction = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard, rules: [{ ...standard.rules[0]! }, markerObservedRule],
  })),
})
const promptFactsFor = (project: Project, key: Of<typeof TaskKey>, cited: unknown, verdict: 'Holds' | 'Breaks' = 'Holds') => ({
  outcomes: taskPromptCriteria(project, project.tasks.get(key)!).map((criterion) => ({
    _tag: verdict, criterion, evidence: cited,
  })),
  notes: [],
})
const recordedObservation = (project: Project, key: Of<typeof TaskKey>) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || !phase.outcomes[0]) throw new Error('Expected a captured command outcome')
  return phase.outcomes[0]
}

const groupFirst = TaskKey.make('task:group-cmd-first')
const groupSecond = TaskKey.make('task:group-cmd-second')
const hostedHostStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, roles: [host.key], subagents: { _tag: 'Present', count: SubagentCount.make(2), model: staff.model, roles: [host.key] },
})
const hostedQueueReviewer = Schema.decodeUnknownSync(Staff)({
  ...staff, key: 'staff:queue', roles: [maker.key], subagents: { _tag: 'None' },
})
const hostedPipelineStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, key: 'staff:pipeline', roles: [pipeline.key],
  subagents: { _tag: 'Present', count: SubagentCount.make(1), model: staff.model, roles: [pipeline.key] },
})
const hostedPlan: StaffingPlan = {
  staff: new Map([[hostedHostStaff.key, hostedHostStaff], [hostedQueueReviewer.key, hostedQueueReviewer], [hostedPipelineStaff.key, hostedPipelineStaff]]),
  subscriptions: new Map([[subscription.key, subscription]]),
}
const hostedMarkerDirection: Direction = Schema.decodeUnknownSync(Direction)({
  ...markerDirection,
  ...stagesAndRelations(markerDirection, [1, 2, 3].map((index) => ({ name: 'Stage ' + index, role: host.key, reviewer: maker.key }))),
})
const reviewGroup = (
  journal: Journal, project: Project, head: Of<typeof TaskKey>, live: LiveSession,
  members: readonly { task: Of<typeof TaskKey>; findings: unknown }[],
) => {
  const phase = project.tasks.get(head)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Expected the group review')
  const actor = { _tag: 'Review', session: live, ...taskLine(head), queuedIn: phase.assignment.queuedIn } as const
  return Effect.map(submit(journal, { read: project.read, ...taskLine(head), move: 'review', input: { members } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(actor) })), (committed) => committed.state)
}
const workMarkerPart = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, marker: string, live: LiveSession = session,
) => Effect.gen(function* () {
  const started = project.tasks.get(key)?.phase._tag === 'Working' ? project
    : (yield* staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {} }, live)).state
  const phase = started.tasks.get(key)?.phase
  if (phase?._tag !== 'Working') throw new Error('Expected the work to be running')
  const directory = fileURLToPath(journal.directory)
  writeFileSync(join(directory, `${key}.txt`), '7')
  writeFileSync(join(directory, 'marker'), marker)
  yield* staffInput(journal, {
    ...taskLine(key), read: started.read, move: 'next',
    input: { attempt: Number(phase.attempt.number), answer: 'Observed the artifact', files: [wholeFile('7', 1, `${key}.txt`)] },
  }, live)
  return (yield* runTaskCommands(journal, key, liveTaskCommands(directory))).state
})
const prepareGroupedCommandReview = (journal: Journal) => Effect.gen(function* () {
  const created = yield* create(journal, [maker], hostedHostStaff)
  const staffed = yield* acceptStaffing(journal, created.state, hostedPlan)
  const active = yield* activateTasks(journal, staffed, hostedMarkerDirection)
  const live = active.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Expected the bound host session')
  const { key, ...draft } = draftFor(active, undefined, host, maker)
  const withReviewer = (item: ReturnType<typeof serialPart>) => ({ ...item, reviewer: maker.key })
  let state = (yield* ownerInput(journal, {
    ...taskLine(key), read: active.read, move: 'open',
    input: {
      ...draft, _tag: 'Partition',
      partition: serialSplit(withReviewer(serialPart(groupFirst, [], 'Stage 1')), withReviewer(serialPart(groupSecond, [], 'Stage 1'))),
    },
  })).state
  state = yield* workMarkerPart(journal, state, groupFirst, '3', live)
  state = yield* workMarkerPart(journal, state, groupSecond, '5', live)
  const firstSeen = recordedObservation(state, groupFirst).evidence
  const secondSeen = recordedObservation(state, groupSecond).evidence
  state = (yield* startChild(journal, state, groupFirst, live, 'Review')).state
  return { state, live, firstSeen, secondSeen }
})

test('a grouped review where one member cites another member’s recorded command observation is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, live, firstSeen, secondSeen } = yield* prepareGroupedCommandReview(journal)
    expect(firstSeen).not.toEqual(secondSeen)
    const copied = yield* Effect.result(reviewGroup(journal, state, groupFirst, live, [
      { task: groupFirst, findings: promptFactsFor(state, groupFirst, secondSeen) },
      { task: groupSecond, findings: promptFactsFor(state, groupSecond, secondSeen) },
    ]))
    expect(copied).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))), 30_000)

test('a grouped review where each member cites its own recorded command observation moves every member to Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, live, firstSeen, secondSeen } = yield* prepareGroupedCommandReview(journal)
    const done = yield* reviewGroup(journal, state, groupFirst, live, [
      { task: groupFirst, findings: promptFactsFor(state, groupFirst, firstSeen) },
      { task: groupSecond, findings: promptFactsFor(state, groupSecond, secondSeen) },
    ])
    expect(done.tasks.get(groupFirst)?.phase._tag).toBe('Done')
    expect(done.tasks.get(groupSecond)?.phase._tag).toBe('Done')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(done)
  })))), 30_000)

test('repairing an earlier serial part returns a later serial part via Reuse when the later image disagreed on an undeclared line', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* activateTasks(journal, (yield* create(journal)).state, promptDirection)
    const { key: root, ...draft } = draftFor(active)
    const opened = (yield* ownerInput(journal, {
      ...taskLine(root), read: active.read, move: 'open',
      input: {
        ...draft, _tag: 'Partition',
        partition: serialSplit(serialPart(serialFirst, [], 'Write'), serialPart(serialSecond, [serialFirst], 'Write')),
      },
    })).state
    const a = yield* finishSerialPart(journal, opened, serialFirst, wholeFile('A1\nFACT\nC1', 3, 'plan.txt'), lineQuote(3, 'C1', 'plan.txt'))
    const firstReference = { task: serialFirst, doneIn: a.event.number }
    // The later part reports a line it never declared, so it did not read the earlier image.
    const b = yield* finishSerialPart(journal, a.state, serialSecond, wholeFile('B1\nOTHER\nC1', 1, 'plan.txt'), lineQuote(1, 'B1', 'plan.txt'))
    const reviewer = yield* assignedReview(journal, b.state, root)
    const returned = yield* submitReview(journal, reviewer, root, promptFactsFor(
      reviewer, root, { ...lineQuote(3, 'C1', 'plan.txt'), source: { _tag: 'Part', ...firstReference } }, 'Breaks',
    ))
    const repaired = yield* finishSerialPart(journal, returned.state, serialFirst, wholeFile('A1\nFACT\nC1repair', 3, 'plan.txt'), lineQuote(3, 'C1repair', 'plan.txt'))
    expect(repaired.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toContainEqual([serialSecond, 'Done', 'back'])
    const back = repaired.following.find((event) => event.line === 'Task' && event.key === serialSecond)
    expect(back?.line === 'Task' && back.from === 'Done' && back.move === 'back' && back.input)
      .toMatchObject({ _tag: 'Reuse', repaired: serialFirst })
  })))), 30_000)

const filelessStandard = TaskKey.make('task:fileless-serial-standard')
const filelessParent = TaskKey.make('task:fileless-serial-parent')
const filelessFirst = TaskKey.make('task:fileless-serial-first')
const filelessSecond = TaskKey.make('task:fileless-serial-second')

const finishFilelessPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, marker = '3') => Effect.gen(function* () {
  const working = project.tasks.get(key)?.phase._tag === 'Working' ? project
    : (yield* staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {} })).state
  const phase = working.tasks.get(key)?.phase
  if (phase?._tag !== 'Working') throw new Error('Expected the part to be working')
  const directory = fileURLToPath(journal.directory)
  writeFileSync(join(directory, 'marker'), marker)
  yield* staffInput(journal, {
    ...taskLine(key), read: working.read, move: 'next',
    input: { attempt: Number(phase.attempt.number), answer: 'Observed the artifact' },
  })
  const ready = (yield* runTaskCommands(journal, key, liveTaskCommands(directory))).state
  const seen = recordedObservation(ready, key).evidence
  const reviewer = yield* assignedReview(journal, ready, key)
  return yield* submitReview(journal, reviewer, key, promptFactsFor(reviewer, key, seen))
})

test('repairing a fileless earlier serial part returns a fileless later serial part via Reuse', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* activateTasks(journal, (yield* create(journal)).state, markerDirection)
    const { key: root, ...draft } = draftFor(active)
    let state = (yield* ownerInput(journal, {
      ...taskLine(root), read: active.read, move: 'open',
      input: { ...draft, _tag: 'Partition', partition: serialSplit(serialPart(filelessStandard, [], 'Write')) },
    })).state
    state = (yield* staffInput(journal, {
      ...taskLine(filelessStandard), read: state.read, move: 'split', input: serialSplit(serialPart(filelessParent, [], 'Write')),
    })).state
    state = (yield* staffInput(journal, {
      ...taskLine(filelessParent), read: state.read, move: 'split',
      input: serialSplit(serialPart(filelessFirst, [], 'Write'), serialPart(filelessSecond, [filelessFirst], 'Write')),
    })).state
    const a = yield* finishFilelessPart(journal, state, filelessFirst, '3')
    yield* finishFilelessPart(journal, a.state, filelessSecond, '5')
    const directory = fileURLToPath(journal.directory)
    writeFileSync(join(directory, 'marker'), '3')
    const observed = (yield* runTaskCommands(journal, filelessParent, liveTaskCommands(directory))).state
    const seen = recordedObservation(observed, filelessParent).evidence
    const reviewer = yield* assignedReview(journal, observed, filelessParent)
    const returned = yield* submitReview(journal, reviewer, filelessParent, promptFactsFor(
      reviewer, filelessParent,
      { ...seen, source: { _tag: 'Part', task: filelessFirst, doneIn: observed.tasks.get(filelessFirst)!.changedIn } },
      'Breaks',
    ))
    const repaired = yield* finishFilelessPart(journal, returned.state, filelessFirst, '3')
    const back = repaired.following.find((event) => event.line === 'Task' && event.key === filelessSecond)
    expect(back?.line === 'Task' && back.from === 'Done' && back.move === 'back' && back.input)
      .toMatchObject({ _tag: 'Reuse', repaired: filelessFirst })
  })))), 30_000)
