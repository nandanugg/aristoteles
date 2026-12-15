import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../src/store/project.probe.ts'
import { cliProposal, direction, evidence, majorRisk, minorRisk, settingsValue, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import {
  activateTasks, commandOutcomes, draftFor, promptDirection, reportReview, resultInput, reviewAs, taskKey, taskLine,
  toWorking,
} from '../../src/store/task.probe.ts'
import { Authority, submit } from '../actions/project.ts'
import { assignProposalReview } from '../actions/proposal.ts'
import { startChild } from '../actions/staff-session.ts'
import { recordTaskCommands } from '../actions/task.ts'
import {
  Brief, ContractText, Direction, ModelName, ProposalEvent, ProposalKey, Rationale, ReadPosition, StaffingPlan,
  TaskKey, acceptedContract, applicableContract, copyProjectGuidance, staffingVersion, taskAdmission,
  taskReviewCriteria, type Of, type Project,
} from '../schema/project.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import { noHistory } from './history.ts'
import { fold } from './project.ts'
import { applyProposalMove } from './proposal.ts'

const proposalLine = { line: 'Proposal', key: ProposalKey.make('proposal:fix') } as const
const byPipeline = { _tag: 'Staff', session } as const
const why = Rationale.make('The review evidence identifies the cause.')

const fixDirection = (revision: number) => Direction.make({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: standard.rules.map((rule) => ({ ...rule, brief: Brief.make('Use a clear result. Revision ' + revision) })),
  })),
})

const fixStaffing = (project: Project) => {
  const version = staffingVersion(project)
  if (version?.value._tag !== 'Staffing') throw new Error('Expected accepted staffing')
  const plan = version.value
  const staff = new Map([...plan.staff].map(([key, row]) => [key, { ...row, model: ModelName.make('stronger-model') }]))
  return { _tag: 'Staffing', ...Schema.encodeSync(StaffingPlan)({ staff, subscriptions: plan.subscriptions }) } as const
}

const assessedGuidanceTask = (journal: Journal) => Effect.gen(function* () {
  const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
  const task = working.tasks.get(taskKey)
  if (task?.phase._tag !== 'Working') throw new Error('Expected an active attempt')
  const reported = yield* staffInput(journal, resultInput(working.read, 7, task.phase.attempt.number))
  const { state: queued } = yield* commandOutcomes(journal, reported.state.read)
  const { state: assigned } = yield* startChild(journal, queued, taskKey, session, 'Review')
  const raised = (yield* reportReview(journal, assigned, 'Breaks')).state
  return (yield* staffInput(journal, { ...taskLine, move: 'assess', read: raised.read, input: { missed: 'Guidance', why } })).state
})

const assignedFixReview = (journal: Journal) => Effect.gen(function* () {
  const assessed = yield* assessedGuidanceTask(journal)
  const submitted = (yield* cliProposal(journal, assessed, {
    ...proposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: taskKey }, value: fixDirection(1) },
  }, byPipeline)).state
  const draft = submitted.proposals.get(proposalLine.key)
  const live = submitted.sessions.get(session.key)
  if (!draft || draft.phase._tag !== 'Reviewing' || draft.phase.assignment._tag !== 'Waiting' || live?._tag !== 'Live')
    throw new Error('Expected the waiting fix review')
  const assigned = yield* assignProposalReview(journal, draft, live, submitted.read)
  const phase = assigned.state.proposals.get(proposalLine.key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected the assigned fix review')
  return { state: assigned.state, live, queuedIn: phase.assignment.queuedIn }
})

test('submitting a fix whose value kind mismatches the task assessment is refused WrongMove', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const assessed = yield* assessedGuidanceTask(journal)
    const wrongKind = yield* Effect.result(cliProposal(journal, assessed, {
      ...proposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: taskKey }, value: fixStaffing(assessed) },
    }, byPipeline))
    expect(Result.getOrThrow(Result.flip(wrongKind)).code).toBe('WrongMove')
    expect(yield* journal.eventsAfter(assessed.read)).toEqual([])
  })))))

test('submitting a leaf direction fix that rewrites the direction brief is refused InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const assessed = yield* assessedGuidanceTask(journal)
    const wrongTier = yield* Effect.result(cliProposal(journal, assessed, {
      ...proposalLine, move: 'submit',
      input: { subject: { _tag: 'Fix', task: taskKey }, value: { ...fixDirection(1), brief: 'Changed the whole direction.' } },
    }, byPipeline))
    expect(Result.getOrThrow(Result.flip(wrongTier)).code).toBe('InvalidInput')
    expect(yield* journal.eventsAfter(assessed.read)).toEqual([])
  })))))

test('a fix review reporting Breaks returns the proposal to Drafting with review feedback', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, live, queuedIn } = yield* assignedFixReview(journal)
    const returned = yield* cliProposal(journal, state, {
      ...proposalLine, move: 'review',
      input: { findings: evidence('Breaks', 'Direction'), risk: majorRisk('The fix does not hold.') },
    }, { _tag: 'Review', session: live, ...proposalLine, queuedIn })
    expect(returned.state.proposals.get(proposalLine.key)?.phase).toMatchObject({
      _tag: 'Drafting', feedback: { _tag: 'Review' },
    })
  })))))

test('a fix returned by review may be resubmitted directly to Reviewing', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, live, queuedIn } = yield* assignedFixReview(journal)
    const returned = yield* cliProposal(journal, state, {
      ...proposalLine, move: 'review',
      input: { findings: evidence('Breaks', 'Direction'), risk: majorRisk('The fix does not hold.') },
    }, { _tag: 'Review', session: live, ...proposalLine, queuedIn })
    const again = yield* cliProposal(journal, returned.state, {
      ...proposalLine, move: 'submit', input: { value: fixDirection(2) },
    }, byPipeline)
    expect(again.state.proposals.get(proposalLine.key)?.phase._tag).toBe('Reviewing')
  })))))

test('a Minor fix review is refused WrongMove when its task left Assessed', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, live, queuedIn } = yield* assignedFixReview(journal)
    const task = state.tasks.get(taskKey)
    if (task?.phase._tag !== 'Raised') throw new Error('Expected the raised task')
    const obsoleteState = copyProjectGuidance(state, {
      ...state,
      tasks: new Map(state.tasks).set(taskKey,
        { ...task, phase: { ...task.phase, fix: { _tag: 'Unassessed' as const } } } as typeof task),
    })
    const event = Schema.decodeUnknownSync(ProposalEvent)({
      line: 'Proposal', key: proposalLine.key, from: 'Reviewing', move: 'next',
      input: { findings: evidence('Holds', 'Direction'), risk: minorRisk, queuedIn },
      actor: { _tag: 'Session', key: live.key },
      number: obsoleteState.read + 1, read: obsoleteState.read, at: new Date().toISOString(),
    })
    const snapshot = journalGuidance(journal).snapshot()
    const reviewed = applyProposalMove(obsoleteState, event, { ...noHistory, guidance: snapshot, snapshot })
    expect(reviewed).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    expect(obsoleteState.proposals.get(proposalLine.key)?.phase._tag).toBe('Reviewing')
  })))))

const contractParentKey = TaskKey.make('task:contract-parent')
const otherContractParentKey = TaskKey.make('task:contract-other')
const contractStages = ['Plan the change', 'Make the change', 'Check the result'] as const

type ContractPart = {
  readonly task: Of<typeof TaskKey>
  readonly name: string
  readonly summary: { readonly lead: string; readonly points: readonly string[] }
  readonly brief: string
  readonly reviewer: string
  readonly labels: readonly []
  readonly artifact: { readonly _tag: 'None' }
  readonly stage: string
  readonly order: { readonly _tag: 'Parallel' } | {
    readonly _tag: 'Serial'; readonly after: readonly Of<typeof TaskKey>[]; readonly needs: 'Result'
  } | { readonly _tag: 'Independent' }
  readonly why: string
}

const partBase = (key: string) => ({
  task: TaskKey.make('task:' + key),
  name: 'Part ' + key,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.',
  reviewer: 'role:pipeline',
  labels: [] as const,
  artifact: { _tag: 'None' as const },
  stage: 'Plan the change',
  why: 'This part runs beside its sibling under the parent’s contract.',
})
const parallelPart = (key: string): ContractPart => ({ ...partBase(key), order: { _tag: 'Parallel' } })
const independentPart = (key: string): ContractPart => ({ ...partBase(key), order: { _tag: 'Independent' } })
const serialPart = (key: string, after: readonly Of<typeof TaskKey>[]): ContractPart => ({
  ...partBase(key), order: { _tag: 'Serial', after, needs: 'Result' }, why: 'This part waits for the named result.',
})
const contractPlan = (...parts: readonly ContractPart[]) => ({
  why: 'Run the parts under the parent.', reviewFit: 'The handoff fits one review.', parts,
})
const parallelPartition = (prefix: string) => contractPlan(parallelPart(prefix + '-first'), parallelPart(prefix + '-second'))

const contractProject = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [],
    ...stagesAndRelations(direction, contractStages.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  return yield* activateTasks(journal, opened.state, selected)
})

const openContractParent = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, partition: ReturnType<typeof contractPlan>,
) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, key)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
})

const contractPromises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
  ContractText.make(`${version}: the later part reports the integrated change to the parent review.`),
]

const acceptParentContract = (
  journal: Journal, project: Project, parent: Of<typeof TaskKey>, key: Of<typeof ProposalKey>, version: string,
) => Effect.gen(function* () {
  const line = { line: 'Proposal', key } as const
  const value = { _tag: 'Contract', promises: contractPromises(version), basis: { _tag: 'None' } }
  const subject = { _tag: 'Contract', parent } as const
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
  }, byPipeline)
  const submitted = yield* cliProposal(journal, drafted.state, {
    ...line, move: 'submit', input: { value },
  }, byPipeline)
  const record = submitted.state.proposals.get(key)
  if (!record) throw new Error('Missing contract proposal')
  const assigned = yield* assignProposalReview(journal, record, session, submitted.state.read)
  const phase = assigned.state.proposals.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
  return (yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })).state
})

const beginPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  staffInput(journal, { line: 'Task', key, move: 'next', read: project.read, input: {} })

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
      ...line, read: reviewer.state.read, move: 'review', input: { findings: { outcomes: [], notes: [] } },
    }).pipe(Effect.provideService(Authority, {
      actor: Effect.succeed(reviewAs(reviewer.state, line)),
    }))).state
  })

const admissionOf = (project: Project, key: Of<typeof TaskKey>) =>
  taskAdmission(project, project.tasks.get(key)!, project.read)

test('taskAdmission returns Contract for a Parallel part when its parent has no accepted contract', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* contractProject(journal)
    project = yield* openContractParent(journal, project, contractParentKey, parallelPartition('missing'))
    expect(admissionOf(project, TaskKey.make('task:missing-second'))).toBe('Contract')
  })))))

test('taskAdmission returns Contract for a Parallel part when only another parent has an accepted contract', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* contractProject(journal)
    project = yield* openContractParent(journal, project, contractParentKey, parallelPartition('scoped'))
    project = yield* openContractParent(journal, project, otherContractParentKey, parallelPartition('elsewhere'))
    project = yield* acceptParentContract(
      journal, project, otherContractParentKey, ProposalKey.make('proposal:contract-other'), 'other',
    )
    expect(admissionOf(project, TaskKey.make('task:scoped-second'))).toBe('Contract')
  })))))

test('taskAdmission returns Ready for a Parallel part once its parent has an accepted contract', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* contractProject(journal)
    project = yield* openContractParent(journal, project, contractParentKey, parallelPartition('admitted'))
    project = yield* acceptParentContract(
      journal, project, contractParentKey, ProposalKey.make('proposal:contract-v1'), 'v1',
    )
    expect(admissionOf(project, TaskKey.make('task:admitted-second'))).toBe('Ready')
  })))))

test('redistributing a parent makes its prior contract stale for dependent part admission', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* contractProject(journal)
    project = yield* openContractParent(journal, project, contractParentKey, parallelPartition('before'))
    project = yield* acceptParentContract(
      journal, project, contractParentKey, ProposalKey.make('proposal:contract-v1'), 'v1',
    )
    project = (yield* ownerInput(journal, {
      line: 'Task', key: contractParentKey, read: project.read, move: 'redistribute',
      input: contractPlan(parallelPart('revision-left'), parallelPart('revision-right')),
    })).state
    expect(admissionOf(project, TaskKey.make('task:revision-right'))).toBe('Contract')
    expect(applicableContract(project, project.tasks.get(contractParentKey)!, project.read)).toBeUndefined()
  })))))

test('accepting a contract after redistribute admits the revised Parallel part as version 2', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* contractProject(journal)
    project = yield* openContractParent(journal, project, contractParentKey, parallelPartition('before'))
    project = yield* acceptParentContract(
      journal, project, contractParentKey, ProposalKey.make('proposal:contract-v1'), 'v1',
    )
    project = (yield* ownerInput(journal, {
      line: 'Task', key: contractParentKey, read: project.read, move: 'redistribute',
      input: contractPlan(parallelPart('revision-left'), parallelPart('revision-right')),
    })).state
    project = yield* acceptParentContract(
      journal, project, contractParentKey, ProposalKey.make('proposal:contract-v2'), 'v2',
    )
    expect(admissionOf(project, TaskKey.make('task:revision-right'))).toBe('Ready')
    expect(Number(acceptedContract(project, contractParentKey)?.number)).toBe(2)
  })))))

test('taskAdmission returns Ready for Independent parts with no accepted contract', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* contractProject(journal)
    project = yield* openContractParent(
      journal, project, contractParentKey, contractPlan(independentPart('free-left'), independentPart('free-right')),
    )
    expect(admissionOf(project, TaskKey.make('task:free-left'))).toBe('Ready')
    expect(admissionOf(project, TaskKey.make('task:free-right'))).toBe('Ready')
    expect(acceptedContract(project, contractParentKey)).toBeUndefined()
  })))))

test('Independent parts enter Working via Task.next without an accepted contract', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* contractProject(journal)
    project = yield* openContractParent(
      journal, project, contractParentKey, contractPlan(independentPart('free-left'), independentPart('free-right')),
    )
    project = (yield* beginPart(journal, project, TaskKey.make('task:free-left'))).state
    project = (yield* beginPart(journal, project, TaskKey.make('task:free-right'))).state
    expect(project.tasks.get(TaskKey.make('task:free-left'))?.phase._tag).toBe('Working')
    expect(project.tasks.get(TaskKey.make('task:free-right'))?.phase._tag).toBe('Working')
  })))))

test('a Serial part whose predecessor is still Sent refuses Task.next with WrongMove', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* contractProject(journal)
    const serialParent = TaskKey.make('task:serial')
    const left = TaskKey.make('task:waiting-left')
    const waiting = TaskKey.make('task:waiting-right')
    project = yield* openContractParent(
      journal, project, serialParent, contractPlan(independentPart('waiting-left'), serialPart('waiting-right', [left])),
    )
    expect(admissionOf(project, waiting)).toBe('Predecessor')
    const refused = yield* Effect.result(beginPart(journal, project, waiting))
    expect(Result.getOrThrow(Result.flip(refused)).code).toBe('WrongMove')
  })))))

test('a Serial part whose predecessor is Done enters Working via Task.next', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* contractProject(journal)
    const serialParent = TaskKey.make('task:serial')
    const left = TaskKey.make('task:waiting-left')
    const waiting = TaskKey.make('task:waiting-right')
    project = yield* openContractParent(
      journal, project, serialParent, contractPlan(independentPart('waiting-left'), serialPart('waiting-right', [left])),
    )
    project = yield* finishPart(journal, project, left, 'waiting-left.txt')
    expect(admissionOf(project, waiting)).toBe('Ready')
    project = (yield* beginPart(journal, project, waiting)).state
    expect(project.tasks.get(waiting)?.phase._tag).toBe('Working')
  })))))

test('accepting a replacement contract leaves an uncited sibling part in Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* contractProject(journal)
    project = yield* openContractParent(journal, project, contractParentKey, parallelPartition('uncited'))
    project = yield* acceptParentContract(
      journal, project, contractParentKey, ProposalKey.make('proposal:contract-v1'), 'v1',
    )
    const firstPart = TaskKey.make('task:uncited-first')
    const secondPart = TaskKey.make('task:uncited-second')
    project = yield* finishPart(journal, project, firstPart, 'uncited-first.txt')
    project = yield* finishPart(journal, project, secondPart, 'uncited-second.txt')
    const parentLine = { line: 'Task', key: contractParentKey } as const
    const assigned = yield* startChild(journal, project, contractParentKey, session, 'Review')
    const quote = {
      source: { _tag: 'None' as const },
      observed: { _tag: 'Quote' as const, file: 'uncited-second.txt', lines: { first: 1, last: 1 }, text: '7' },
    }
    const broken = contractPromises('v1')[0]!
    const raised = yield* submit(journal, {
      ...parentLine, read: assigned.state.read, move: 'review', input: {
        findings: {
          outcomes: taskReviewCriteria(assigned.state, assigned.state.tasks.get(contractParentKey)!).map((criterion) =>
            criterion._tag === 'Contract'
              ? { _tag: criterion.text === broken ? 'Breaks' as const : 'Holds' as const, criterion, evidence: quote }
              : { _tag: 'Holds' as const, criterion, evidence: quote }),
          notes: [],
        },
      },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, parentLine)) }))
    const assessed = yield* staffInput(journal, {
      ...parentLine, read: raised.state.read, move: 'assess',
      input: { missed: 'Guidance', why: 'The first promise was not kept.' },
    })
    const line = { line: 'Proposal', key: ProposalKey.make('proposal:contract-fix') } as const
    const submitted = yield* cliProposal(journal, assessed.state, {
      ...line, move: 'submit', input: {
        subject: { _tag: 'Contract', parent: contractParentKey },
        value: { _tag: 'Contract', promises: contractPromises('replacement'), basis: { _tag: 'None' } },
      },
    }, byPipeline)
    const record = submitted.state.proposals.get(line.key)
    if (!record) throw new Error('Missing replacement contract')
    const review = yield* assignProposalReview(journal, record, session, submitted.state.read)
    const phase = review.state.proposals.get(line.key)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing review')
    const accepted = yield* cliProposal(journal, review.state, {
      ...line, move: 'review', input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
    }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })
    expect(accepted.state.tasks.get(secondPart)?.phase).toMatchObject({
      _tag: 'Sent', feedback: { _tag: 'BrokenPromise', promises: [{ text: broken }] },
    })
    expect(accepted.state.tasks.get(firstPart)?.phase._tag).toBe('Done')
  })))))

test('dropping a parent with terminal parts removes its assigned contract review', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* contractProject(journal)
    project = yield* openContractParent(journal, project, contractParentKey, parallelPartition('terminal'))
    const line = { line: 'Proposal', key: ProposalKey.make('proposal:contract-terminal') } as const
    const value = { _tag: 'Contract', promises: contractPromises('terminal'), basis: { _tag: 'None' } } as const
    const draft = yield* cliProposal(journal, project, {
      ...line, move: 'open', input: { subject: { _tag: 'Contract', parent: contractParentKey }, previous: { _tag: 'None' }, value },
    }, byPipeline)
    const submitted = yield* cliProposal(journal, draft.state, { ...line, move: 'submit', input: { value } }, byPipeline)
    const record = submitted.state.proposals.get(line.key)
    if (!record) throw new Error('Missing contract proposal')
    const assigned = yield* assignProposalReview(journal, record, session, submitted.state.read)
    let state = assigned.state
    for (const part of [TaskKey.make('task:terminal-first'), TaskKey.make('task:terminal-second')]) {
      state = (yield* staffInput(journal, {
        line: 'Task', key: part, read: state.read, move: 'drop', input: { why: 'The sender retired this part.' },
      })).state
    }
    const dropped = yield* ownerInput(journal, {
      line: 'Task', key: contractParentKey, read: state.read, move: 'drop', input: { why: 'The sender retired the parent.' },
    })
    expect(dropped.following.map(({ line: eventLine, move, input }) => [eventLine, move, input])).toContainEqual(
      ['Proposal', 'remove', {}],
    )
    expect(dropped.state.tasks.get(contractParentKey)?.phase._tag).toBe('Dropped')
    expect(dropped.state.proposals.get(line.key)?.phase._tag).toBe('Removed')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot())))
      .toEqual(dropped.state)
  })))))
