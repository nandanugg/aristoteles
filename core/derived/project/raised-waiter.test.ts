import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { recordTaskCommands, sendTask } from '../../actions/task.ts'
import { observeSession, readOpenProject, startChild } from '../../actions/staff-session.ts'
import { Authority, submit } from '../../actions/project.ts'
import { assignProposalReview } from '../../actions/proposal.ts'
import {
  Brief, ConcurrencyLimit, ContractText, Direction, LiveSession, ProposalKey, Rationale, StaffKey,
  StaffSessionKey, TaskKey, TokenCount, staffedIn, taskPromptCriteria,
  type Of, type Project, type RoleKey, type Task,
} from '../../schema/project.ts'
import type { Journal } from '../../services/project.ts'
import {
  create, open, ownerInput, pipeline, session, staffInput, startFixtureSession, startSession, withJournal,
} from '../../../src/store/project.probe.ts'
import {
  cliProposal, direction, evidence, majorRisk, minorRisk, settingsValue, stagesAndRelations,
} from '../../../src/store/proposal.probe.ts'
import {
  activateTasks, artifactQuote, draftFor, promptDirection, reportReview, reportSessionUsage, resultInput,
  reviewAs, taskKey, taskLine, toWorking,
} from '../../../src/store/task.probe.ts'
import { sharedStaffing, maker } from '../../../src/store/staff-session.probe.ts'
import { raisedWaiter, type RaisedWaiter } from './raises.ts'

const human: RaisedWaiter = { _tag: 'Human' }
const asRole = (key: Of<typeof RoleKey>): RaisedWaiter => ({ _tag: 'Role', key })
const task = (project: Project, key = taskKey): Task => {
  const found = project.tasks.get(key)
  if (!found) throw new Error('Missing task ' + key)
  return found
}

// A root task raised from Working. A brief raise and a work raise share the TooBig reason;
// WrongTask and Interference are work raises only.
const raiseRoot = (journal: Journal, reason: 'TooBig' | 'WrongTask' | 'Interference') =>
  Effect.gen(function* () {
    const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
    return (yield* staffInput(journal, {
      read: working.read, ...taskLine, move: 'raise',
      input: { attempt: 1, reason, evidence: [artifactQuote] },
    })).state
  })

// A root run with a 5-token limit that spends its budget and is raised by the engine.
const budgetRaised = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const started = yield* activateTasks(journal, opened.state)
  const active = (yield* startFixtureSession(journal, started)).state
  const runKey = TaskKey.make('task:run-budget-waiter')
  const { key: _key, ...baseDraft } = draftFor(active, runKey)
  const draft = {
    ...baseDraft,
    run: {
      _tag: 'Run' as const, basis: { _tag: 'None' as const },
      budget: {
        tokens: { _tag: 'Limited' as const, max: TokenCount.make(5) },
        minutes: { _tag: 'Unlimited' as const },
      },
      concurrency: ConcurrencyLimit.make(1),
    },
  }
  const sent = yield* sendTask(journal, runKey, active.read, draft).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host' as const, session }) }),
  )
  yield* staffInput(journal, { read: sent.state.read, line: 'Task', key: runKey, move: 'next', input: {} })
  yield* reportSessionUsage(journal, TokenCount.make(5))
  const requested = yield* readOpenProject(journal)
  yield* observeSession(journal, requested, session.key, 'Ended')
  return { project: yield* readOpenProject(journal), key: runKey }
})

// A root task raised at review for Tries, optionally assessed with the chosen missed cause.
const raisedAfterReview = (journal: Journal, missed?: 'Guidance' | 'Staff') => Effect.gen(function* () {
  const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
  const current = task(working)
  if (current.phase._tag !== 'Working') throw new Error('Expected a Working task')
  const reported = yield* staffInput(journal, resultInput(working.read, 7, current.phase.attempt.number))
  const queued = (yield* recordTaskCommands(journal, taskKey, reported.state.read, [])).state
  const assigned = yield* startChild(journal, queued, taskKey, session, 'Review')
  const raised = (yield* reportReview(journal, assigned.state, 'Breaks')).state
  if (missed === undefined) return raised
  return (yield* staffInput(journal, {
    read: raised.read, ...taskLine, move: 'assess',
    input: { missed, why: Rationale.make('The pipeline judged the raise.') },
  })).state
})

const fixProposalLine = { line: 'Proposal', key: ProposalKey.make('proposal:fix-waiter') } as const
const fixDirection = (revision: number): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: standard.rules.map((rule) => ({ ...rule, brief: Brief.make('Use a clear result. Revision ' + revision) })),
  })),
})
const submitFixProposal = (journal: Journal, assessed: Project) => cliProposal(journal, assessed, {
  ...fixProposalLine, move: 'submit',
  input: { subject: { _tag: 'Fix', task: taskKey }, value: fixDirection(1) },
}, { _tag: 'Staff', session }).pipe(Effect.map(({ state }) => state))

const reviewFixProposal = (
  journal: Journal, project: Project, verdict: 'Holds' | 'Breaks', risk: ReturnType<typeof majorRisk>,
) => Effect.gen(function* () {
  const draft = project.proposals.get(fixProposalLine.key)
  const live = project.sessions.get(session.key)
  if (!draft || live?._tag !== 'Live') throw new Error('Expected a pending Fix proposal and live session')
  const assigned = yield* assignProposalReview(journal, draft, live, project.read)
  const phase = assigned.state.proposals.get(fixProposalLine.key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected an assigned Fix review')
  return (yield* cliProposal(journal, assigned.state, {
    ...fixProposalLine, move: 'review',
    input: { findings: evidence(verdict, 'Direction'), risk },
  }, { _tag: 'Review', session: live, ...fixProposalLine, queuedIn: phase.assignment.queuedIn })).state
})

test('a Budget raise waits for the owner', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, key } = yield* budgetRaised(journal)
    expect(task(project, key).phase).toMatchObject({ _tag: 'Raised', cause: { _tag: 'Budget' } })
    expect(raisedWaiter(project, task(project, key))).toEqual(human)
  })))))

test('a root TooBig raise waits for the owner', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* raiseRoot(journal, 'TooBig')
    expect(task(project).phase).toMatchObject({ _tag: 'Raised', cause: { _tag: 'Work', reason: 'TooBig' } })
    expect(raisedWaiter(project, task(project))).toEqual(human)
  })))))

test('a root WrongTask raise waits for the owner', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* raiseRoot(journal, 'WrongTask')
    expect(raisedWaiter(project, task(project))).toEqual(human)
  })))))

test('a root Interference raise waits for the owner', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* raiseRoot(journal, 'Interference')
    expect(raisedWaiter(project, task(project))).toEqual(human)
  })))))

// A parent task owned by the maker role, with two parts worked by the host role. The
// parent's role differs from the part's role so a sender answer must name the parent role.
const parentKey = TaskKey.make('task:parent-waiter')
const partKey = (name: string) => TaskKey.make('task:' + name)
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const
const makerSession = Schema.decodeUnknownSync(LiveSession)({
  ...session, key: StaffSessionKey.make('session:' + '2'.repeat(32)), staff: StaffKey.make('staff:other'),
})
const partDraft = (
  name: string, order: { readonly _tag: 'Parallel' } | { readonly _tag: 'Independent' } = { _tag: 'Independent' },
) => ({
  task: partKey(name), name: 'Part ' + name,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
  reviewer: pipeline.key, labels: [], artifact: { _tag: 'None' as const },
  stage: 'Plan the change', order,
  why: 'This part runs beside its sibling under the parent’s contract.',
})
const plan = (...parts: readonly ReturnType<typeof partDraft>[]) => ({
  why: 'Run the independent parts together.', reviewFit: 'The handoff fits one review.', parts,
})
const parentProject = (journal: Journal) => Effect.gen(function* () {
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
const openParent = (journal: Journal, project: Project, partition: ReturnType<typeof plan>) => Effect.gen(function* () {
  const { key, ...draft } = draftFor(project, parentKey, maker, pipeline)
  return (yield* ownerInput(journal, {
    line: 'Task', key, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
})

test('a part TooBig raise waits for the parent task role', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* parentProject(journal)
    project = yield* openParent(journal, project, plan(partDraft('one'), partDraft('two')))
    const raised = (yield* staffInput(journal, {
      read: project.read, line: 'Task', key: partKey('one'), move: 'tooBig',
      input: { reason: 'TooBig', why: Rationale.make('One attempt is too much.'), found: { _tag: 'None' } },
    })).state
    expect(task(raised, partKey('one')).phase).toMatchObject({ _tag: 'Raised', cause: { _tag: 'Brief' } })
    expect(raisedWaiter(raised, task(raised, partKey('one')))).toEqual(asRole(maker.key))
  })))))

test('a part Interference raise waits for the parent task role', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* parentProject(journal)
    project = yield* openParent(journal, project, plan(partDraft('one'), partDraft('two')))
    const working = (yield* staffInput(journal, {
      read: project.read, line: 'Task', key: partKey('one'), move: 'next', input: {},
    })).state
    const raised = (yield* staffInput(journal, {
      read: working.read, line: 'Task', key: partKey('one'), move: 'raise',
      input: { attempt: 1, reason: 'Interference', evidence: [artifactQuote] },
    })).state
    expect(task(raised, partKey('one')).phase).toMatchObject({ _tag: 'Raised', cause: { _tag: 'Work', reason: 'Interference' } })
    expect(raisedWaiter(raised, task(raised, partKey('one')))).toEqual(asRole(maker.key))
  })))))

test('an unassessed raise waits for the pipeline to assess', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* raisedAfterReview(journal)
    expect(task(raised).phase).toMatchObject({ _tag: 'Raised', fix: { _tag: 'Unassessed' } })
    expect(raisedWaiter(raised, task(raised))).toEqual(asRole(pipeline.key))
  })))))

test('an assessed guidance fix without a proposal waits for the pipeline', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const assessed = yield* raisedAfterReview(journal, 'Guidance')
    expect(raisedWaiter(assessed, task(assessed))).toEqual(asRole(pipeline.key))
  })))))

test('an assessed staff miss with an automatic retry waits for the pipeline', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const assessed = yield* raisedAfterReview(journal, 'Staff')
    expect(raisedWaiter(assessed, task(assessed))).toEqual(asRole(pipeline.key))
  })))))

test('a Reviewing fix proposal waits for the host role', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const assessed = yield* raisedAfterReview(journal, 'Guidance')
    const submitted = yield* submitFixProposal(journal, assessed)
    expect(submitted.proposals.get(fixProposalLine.key)?.phase._tag).toBe('Reviewing')
    expect(raisedWaiter(submitted, task(submitted))).toEqual(asRole(submitted.roles.host.key))
  })))))

test('a Drafting fix proposal waits for the pipeline', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const assessed = yield* raisedAfterReview(journal, 'Guidance')
    const submitted = yield* submitFixProposal(journal, assessed)
    const returned = yield* reviewFixProposal(journal, submitted, 'Breaks', majorRisk('The fix does not hold.'))
    expect(returned.proposals.get(fixProposalLine.key)?.phase).toMatchObject({
      _tag: 'Drafting', feedback: { _tag: 'Review' },
    })
    expect(raisedWaiter(returned, task(returned))).toEqual(asRole(returned.roles.pipeline.key))
  })))))

test('a WaitingForOwner fix proposal waits for the owner', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const assessed = yield* raisedAfterReview(journal, 'Guidance')
    const submitted = yield* submitFixProposal(journal, assessed)
    const reviewed = yield* reviewFixProposal(journal, submitted, 'Holds', majorRisk('The change is Major.'))
    expect(reviewed.proposals.get(fixProposalLine.key)?.phase._tag).toBe('WaitingForOwner')
    expect(raisedWaiter(reviewed, task(reviewed))).toEqual(human)
  })))))

// A contract-fix leaf: the parent role is the maker, the pipeline is the other staff, and the
// part's role is host. The fixture follows op-11 M2: finish a part under a contract, replace
// the contract, and let the recheck break the first old promise.
const contractParentKey = TaskKey.make('task:contract-parent-waiter')
const contractPartKey = TaskKey.make('task:contract-part-waiter')
const contractPromises = (version: string) => [
  ContractText.make(`${version}: the first part supplies its result before integration.`),
  ContractText.make(`${version}: the later part reports the integrated change.`),
]
const acceptContract = (
  journal: Journal, project: Project, parent: Of<typeof TaskKey>,
  proposal: Of<typeof ProposalKey>, version: string,
) => Effect.gen(function* () {
  const line = { line: 'Proposal', key: proposal } as const
  const value = { _tag: 'Contract', promises: contractPromises(version), basis: { _tag: 'None' } }
  const subject = { _tag: 'Contract', parent } as const
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
  }, { _tag: 'Staff', session: makerSession })
  const submitted = yield* cliProposal(journal, drafted.state, {
    ...line, move: 'submit', input: { value },
  }, { _tag: 'Staff', session: makerSession })
  const record = submitted.state.proposals.get(proposal)
  if (!record) throw new Error('Missing contract proposal')
  const assigned = yield* assignProposalReview(journal, record, session, submitted.state.read)
  const phase = assigned.state.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Missing contract review')
  return (yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })).state
})
const finishContractPart = (journal: Journal, project: Project, file: string) =>
  Effect.gen(function* () {
    const working = project.tasks.get(contractPartKey)?.phase._tag === 'Sent'
      ? (yield* staffInput(journal, {
        read: project.read, line: 'Task', key: contractPartKey, move: 'next', input: {},
      })).state : project
    const reported = yield* staffInput(journal, {
      read: working.read, line: 'Task', key: contractPartKey, move: 'next',
      input: {
        attempt: 1, answer: 'Checked result',
        files: [{ path: file, image: { _tag: 'Present', contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }],
      },
    })
    const ready = (yield* recordTaskCommands(journal, contractPartKey, reported.state.read, [])).state
    const reviewer = yield* startChild(journal, ready, contractPartKey, session, 'Review')
    const line = { line: 'Task', key: contractPartKey } as const
    return (yield* submit(journal, {
      ...line, read: reviewer.state.read, move: 'review', input: { findings: { outcomes: [], notes: [] } },
    }).pipe(Effect.provideService(Authority, {
      actor: Effect.succeed(reviewAs(reviewer.state, line)),
    }))).state
  })
const assessedContractLeaf = (journal: Journal) => Effect.gen(function* () {
  let project = yield* parentProject(journal)
  const { key, ...draft } = draftFor(project, contractParentKey, maker, pipeline)
  project = (yield* ownerInput(journal, {
    line: 'Task', key, read: project.read, move: 'open',
    input: {
      _tag: 'Partition', ...draft,
      partition: plan(
        partDraft('contract-part-waiter', { _tag: 'Parallel' }),
        partDraft('contract-part-two', { _tag: 'Parallel' }),
      ),
    },
  })).state
  // The part draft's stage must be a stage of the parent direction; Plan the change is host.
  project = yield* acceptContract(journal, project, contractParentKey, ProposalKey.make('proposal:contract-waiter-v1'), 'v1')
  project = yield* finishContractPart(journal, project, 'contract-waiter.txt')
  project = yield* acceptContract(journal, project, contractParentKey, ProposalKey.make('proposal:contract-waiter-v2'), 'v2')
  project = (yield* recordTaskCommands(journal, contractPartKey, project.read, [])).state
  const rechecked = project.tasks.get(contractPartKey)?.phase
  if (rechecked?._tag !== 'Reviewing' || rechecked.basis._tag !== 'Recheck')
    throw new Error('Expected the pinned part to recheck')
  const assigned = yield* startChild(journal, project, contractPartKey, session, 'Review')
  const line = { line: 'Task', key: contractPartKey } as const
  const quote = {
    source: { _tag: 'None' as const },
    observed: { _tag: 'Quote' as const, file: 'contract-waiter.txt', lines: { first: 1, last: 1 }, text: '7' },
  } as const
  const raised = (yield* submit(journal, {
    ...line, read: assigned.state.read, move: 'review', input: { findings: {
      outcomes: taskPromptCriteria(assigned.state, assigned.state.tasks.get(contractPartKey)!).map((criterion, index) =>
        ({ _tag: index === 0 ? 'Breaks' as const : 'Holds' as const, criterion, evidence: quote })),
      notes: [],
    } },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, line)) }))).state
  expect(task(raised, contractPartKey).phase).toMatchObject({
    _tag: 'Raised', cause: { _tag: 'Work', reason: 'ContractWrong' },
    retained: { _tag: 'Retained', feedback: { _tag: 'BrokenPromise', promises: [{ text: contractPromises('v2')[0] }] } },
  })
  return (yield* staffInput(journal, {
    read: raised.read, line: 'Task', key: contractPartKey, move: 'assess',
    input: { missed: 'Guidance', why: Rationale.make('The first promise was wrong, not the part’s work.') },
  })).state
})

test('a contract-fix leaf waits for the parent task role', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const assessed = yield* assessedContractLeaf(journal)
    expect(raisedWaiter(assessed, task(assessed, contractPartKey))).toEqual(asRole(maker.key))
  })))))

test('a Drafting contract replacement waits for the parent task role', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const assessed = yield* assessedContractLeaf(journal)
    const line = { line: 'Proposal', key: ProposalKey.make('proposal:contract-waiter-fix') } as const
    const value = {
      _tag: 'Contract' as const, promises: contractPromises('fixed'), basis: { _tag: 'None' as const },
    }
    const opened = (yield* cliProposal(journal, assessed, {
      ...line, move: 'open', input: {
        subject: { _tag: 'Contract', parent: contractParentKey }, previous: { _tag: 'None' }, value,
      },
    }, { _tag: 'Staff', session: makerSession })).state
    expect(opened.proposals.get(line.key)?.phase._tag).toBe('Drafting')
    expect(raisedWaiter(opened, task(opened, contractPartKey))).toEqual(asRole(maker.key))
  })))))

test('a task that is not Raised waits for nobody', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
    expect(task(working).phase._tag).toBe('Working')
    expect(raisedWaiter(working, task(working))).toBeNull()
  })))))

test('a replaced Raised part waits for nobody', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* parentProject(journal)
    project = yield* openParent(journal, project, plan(partDraft('one'), partDraft('two')))
    const raised = (yield* staffInput(journal, {
      read: project.read, line: 'Task', key: partKey('one'), move: 'tooBig',
      input: { reason: 'TooBig', why: Rationale.make('One attempt is too much.'), found: { _tag: 'None' } },
    })).state
    const replaced = (yield* ownerInput(journal, {
      read: raised.read, line: 'Task', key: parentKey, move: 'redistribute',
      input: plan(partDraft('one-new'), partDraft('two')),
    })).state
    expect(task(replaced, partKey('one')).phase._tag).toBe('Raised')
    expect(raisedWaiter(replaced, task(replaced, partKey('one')))).toBeNull()
  })))))
