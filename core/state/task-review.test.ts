import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { recordTaskCommands } from '../actions/task.ts'
import { observeSession, startChild } from '../actions/staff-session.ts'
import { Authority, submit } from '../actions/project.ts'
import { assignProposalReview } from '../actions/proposal.ts'
import {
  CommandOutcome, ContractText, Direction, LiveSession, ProposalKey, ReadPosition, StaffKey, StaffSessionKey, TaskKey,
  acceptedContract, staffedIn, taskPromptCriteria, taskReviewCriteria, type Of, type Project,
} from '../schema/project.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import { fold } from './project.ts'
import {
  create, host, open, ownerInput, pipeline, session, staffInput, startSession, withJournal,
} from '../../src/store/project.probe.ts'
import { minorRisk, cliProposal, direction, evidence, stagesAndRelations } from '../../src/store/proposal.probe.ts'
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
    ...line, move: 'review', input: { facts: evidence('Holds', 'Contract'), risk: minorRisk },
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
      ...line, read: reviewer.state.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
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
        facts: {
          outcomes: taskPromptCriteria(assigned.state, assigned.state.tasks.get(firstPart)!).map((criterion, index) =>
            ({ _tag: index === 0 ? 'Breaks' as const : 'Holds' as const, criterion, evidence: quote })),
          findings: [],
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
    const refused = yield* Effect.result(submitReview(journal, state, partKey, { outcomes: withdrawn, findings: [] }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))))

test('submitting a contract recheck review with the current contract’s promises completes the part to Done with those outcomes', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, partKey, file } = yield* assignedContractRecheck(journal, 'recheck-complete')
    const current = contractFacts(taskReviewCriteria(state, state.tasks.get(partKey)!), file)
    const done = yield* submitReview(journal, state, partKey, { outcomes: current, findings: [] })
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
    const done = yield* submitReview(journal, state, partKey, { outcomes, findings: [] })
    const phase = done.state.tasks.get(partKey)?.phase
    if (phase?._tag !== 'Done' || phase.result._tag !== 'Attempt')
      throw new Error('Expected the recheck to complete on the current contract')
    expect(current.acceptedIn).toBeGreaterThan(previous.acceptedIn)
    expect(phase.result.attempt.contract).toMatchObject({
      _tag: 'Present', version: { acceptedIn: previous.acceptedIn },
    })
    expect(phase).not.toHaveProperty('reviewed')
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
const submitReview = (journal: Journal, project: Project, key: typeof TaskKey.Type, facts: unknown) =>
  submit(journal, { ...taskLine(key), read: project.read, move: 'review', input: { facts } }).pipe(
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
  const facts = {
    outcomes: taskReviewCriteria(reviewer, reviewer.tasks.get(key)!).map((criterion) =>
      ({ _tag: 'Holds' as const, criterion, evidence: cited })),
    findings: [],
  }
  return yield* submitReview(journal, reviewer, key, facts)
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
    const facts = {
      outcomes: taskReviewCriteria(reviewer, reviewer.tasks.get(taskKey)!).map((criterion) =>
        ({ _tag: 'Holds' as const, criterion, evidence: cited })),
      findings: [],
    }
    const refused = yield* Effect.result(submitReview(journal, reviewer, taskKey, facts))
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
    const facts = {
      outcomes: [
        { _tag: 'Holds', criterion: { _tag: 'Direction', name: directionValue.name, brief: directionValue.brief },
          evidence: { ...lineQuote(1, '7', 'output') } },
        { _tag: 'Holds', criterion: promptRule, evidence: outcome.evidence },
      ],
      findings: [],
    }
    const done = yield* submitReview(journal, reviewer, taskKey, facts)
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
    findings: [],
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
