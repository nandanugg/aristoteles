import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { openPageProject, receiveProjectPayload } from '../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot } from '../../adapters/web/project.ts'
import { recordTaskCommands } from '../actions/task.ts'
import { observeSession, readOpenProject, startChild } from '../actions/staff-session.ts'
import { Authority, submit } from '../actions/project.ts'
import { assignProposalReview } from '../actions/proposal.ts'
import {
  AttemptNumber, ConcurrencyLimit, ContractText, Direction, Label, LiveSession, PartOrder, ProposalKey, ProposalValue, Rationale,
  ShortAnswer, StaffKey, StaffSessionKey, TaskKey, TokenCount,
  hostRole, responsibilityOf, staffOf, staffedIn, taskCommandRules, taskPromptCriteria, taskReviewCriteria,
  taskReviewer, unsettledAttempt, type Of, type Project,
} from '../schema/project.ts'
import type { Journal } from '../services/project.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, startSession, withJournal,
} from '../../src/store/project.probe.ts'
import { minorRisk, cliProposal, direction, evidence, settingsValue, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import {
  activateTasks, artifactQuote, draftFor, promptDirection, reportReview, resultInput, reviewAs, send, taskKey, taskLine, toWorking,
} from '../../src/store/task.probe.ts'
import { sharedStaffing, maker } from '../../src/store/staff-session.probe.ts'

const parentKey = TaskKey.make('task:sample')
const firstPart = TaskKey.make('task:contract-fix-first')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const
const makerSession = Schema.decodeUnknownSync(LiveSession)({
  ...session, key: StaffSessionKey.make('session:' + '2'.repeat(32)), staff: StaffKey.make('staff:other'),
})
const finding = (tag: 'Finished' | 'NotStarted' | 'Partly') => ({ _tag: tag, evidence: [artifactQuote] }) as const
const hostDirection = Schema.decodeUnknownSync(Direction)({
  ...direction, standards: [],
  ...stagesAndRelations(direction, stages.map((name) => ({ name, role: direction.stages[0]!.role }))),
})
const liveSessionOf = (project: Project, key: Of<typeof StaffSessionKey>) => {
  const found = project.sessions.get(key)
  if (found?._tag !== 'Live') throw new Error('Expected a live session')
  return found
}

const part = (key: string, order: Of<typeof PartOrder> = { _tag: 'Parallel' }) => ({
  task: TaskKey.make('task:' + key),
  name: 'Part ' + key,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.',
  reviewer: 'role:pipeline',
  labels: [],
  artifact: { _tag: 'None' as const },
  stage: 'Plan the change',
  order,
  why: 'This part runs beside its sibling under the parent’s contract.',
})
type Part = ReturnType<typeof part>
const plan = (...parts: readonly Part[]) => ({
  why: 'Run the independent parts together.',
  reviewFit: 'The handoff fits one review.',
  parts,
})
const hostProject = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  return yield* activateTasks(journal, opened.state, hostDirection)
})
const openHostParent = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, partition: ReturnType<typeof plan>,
) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, key, host, pipeline)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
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

test('after the parent’s replacement contract is accepted, the owner can settle the ContractWrong leaf’s retained result via takeAsIs', () =>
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
    const raised = (yield* submit(journal, {
      ...line, read: assigned.state.read, move: 'review', input: {
        findings: {
          outcomes: taskPromptCriteria(assigned.state, assigned.state.tasks.get(firstPart)!).map((criterion, index) =>
            ({ _tag: index === 0 ? 'Breaks' as const : 'Holds' as const, criterion, evidence: quote })),
          notes: [],
        },
      },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, line)) }))).state
    const assessed = (yield* staffInput(journal, {
      line: 'Task', key: firstPart, read: raised.read, move: 'assess',
      input: { missed: 'Guidance', why: 'The first promise was wrong, not the part’s work.' },
    })).state
    const replaced = yield* acceptContract(
      journal, assessed, parentKey, ProposalKey.make('proposal:contract-fix'), 'fixed', makerSession,
    )
    const taken = yield* ownerInput(journal, {
      line: 'Task', key: firstPart, read: replaced.read, move: 'takeAsIs',
      input: { why: Rationale.make('The replaced contract no longer promises the broken text.') },
    })
    expect(taken.state.tasks.get(firstPart)?.phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Owner' } })
  })))))

const inheritedSentChild = (journal: Journal) => Effect.gen(function* () {
  let project = yield* hostProject(journal)
  const live = liveSessionOf(project, session.key)
  const first = TaskKey.make('task:inh-first')
  project = yield* openHostParent(journal, project, TaskKey.make('task:inh-parent'), plan(
    part('inh-first', { _tag: 'Independent' }),
    part('inh-second', { _tag: 'Serial', after: [first], needs: 'Finished' }),
  ))
  project = (yield* staffInput(journal, { read: project.read, line: 'Task', key: first, move: 'next', input: {} }, live)).state
  project = (yield* staffInput(journal, {
    read: project.read, line: 'Task', key: first, move: 'raise',
    input: { attempt: 1, reason: 'TooBig', evidence: [artifactQuote] },
  }, live)).state
  project = (yield* staffInput(journal, {
    read: project.read, line: 'Task', key: first, move: 'split',
    input: plan(part('inh-left', { _tag: 'Independent' }), part('inh-right', { _tag: 'Independent' })),
  }, live)).state
  return { project, live, left: TaskKey.make('task:inh-left') }
})

const assignedParentReview = (journal: Journal) => Effect.gen(function* () {
  let project = yield* hostProject(journal)
  const reviewParent = TaskKey.make('task:review-parent')
  project = yield* openHostParent(journal, project, reviewParent, plan(
    part('review-first', { _tag: 'Independent' }),
    part('review-second', { _tag: 'Independent' }),
  ))
  project = yield* finishPart(journal, project, TaskKey.make('task:review-first'), 'review-first.txt')
  project = yield* finishPart(journal, project, TaskKey.make('task:review-second'), 'review-second.txt')
  const collected = project.tasks.get(reviewParent)?.phase
  if (collected?._tag !== 'Reviewing') throw new Error('Expected the collected parent review')
  const live = liveSessionOf(project, session.key)
  if (collected.assignment._tag !== 'Assigned')
    project = (yield* startChild(journal, project, reviewParent, live, 'Review')).state
  const actor = reviewAs(project, { line: 'Task', key: reviewParent }, live)
  return { project, reviewParent, actor }
})

const assignedLeafReview = (journal: Journal) => Effect.gen(function* () {
  const working = (yield* toWorking(journal)).state
  const live = liveSessionOf(working, session.key)
  const reported = (yield* staffInput(journal, resultInput(working.read))).state
  const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
  return (yield* startChild(journal, ready, taskKey, live, 'Review')).state
})

const briefRaisedWithFinding = (journal: Journal) => Effect.gen(function* () {
  let project = yield* hostProject(journal)
  const live = liveSessionOf(project, session.key)
  const task = TaskKey.make('task:brief-raise')
  project = yield* openHostParent(journal, project, TaskKey.make('task:brief-parent'), plan(
    part('brief-raise', { _tag: 'Independent' }),
    part('brief-other', { _tag: 'Independent' }),
  ))
  project = (yield* staffInput(journal, { read: project.read, line: 'Task', key: task, move: 'next', input: {} }, live)).state
  project = (yield* observeSession(journal, project, live.key, 'Ended')).state
  const replacementKey = StaffSessionKey.make('session:' + '2'.repeat(32))
  project = (yield* startSession(journal, project, {
    key: replacementKey, staff: staff.key, address: session.address, staffedIn: staffedIn(project),
  })).state
  const replacement = liveSessionOf(project, replacementKey)
  project = (yield* staffInput(journal, {
    read: project.read, line: 'Task', key: task, move: 'tooBig',
    input: { reason: 'TooBig', why: 'Too big for one attempt.', found: finding('Partly') },
  }, replacement)).state
  return { project, replacement, task }
})

test('dropping a Sent task with an inherited unsettled attempt without a finding fails with InvalidEvidence naming the attempt', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, live, left } = yield* inheritedSentChild(journal)
    const refused = yield* Effect.result(staffInput(journal, {
      read: project.read, line: 'Task', key: left, move: 'drop',
      input: { why: 'Drop the first part.' },
    }, live))
    expect(refused).toMatchObject({
      _tag: 'Failure',
      failure: { code: 'InvalidEvidence', why: expect.stringContaining('Report what attempt 1 found') },
    })
    expect((yield* readOpenProject(journal)).tasks.get(left)?.phase._tag).toBe('Sent')
  })))),
)

test('dropping a Sent task with an inherited unsettled attempt settles it to Dropped when a finding is reported', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, live, left } = yield* inheritedSentChild(journal)
    const committed = yield* staffInput(journal, {
      read: project.read, line: 'Task', key: left, move: 'drop',
      input: { why: 'Drop the first part.', found: finding('Partly') },
    }, live)
    const dropped = committed.state.tasks.get(left)!
    expect(dropped.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'Partly' } })
    expect(unsettledAttempt(dropped)).toBeUndefined()
  })))),
)

test('dropping a parent task in Reviewing with an assigned review enters Requested for that review', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, reviewParent } = yield* assignedParentReview(journal)
    const requested = yield* ownerInput(journal, {
      read: project.read, line: 'Task', key: reviewParent, move: 'drop',
      input: { why: 'The parent review is no longer needed.' },
    })
    expect(requested.state.tasks.get(reviewParent)?.phase).toMatchObject({
      _tag: 'Requested', reason: { _tag: 'Drop' }, work: { _tag: 'Review' },
    })
  })))),
)

test('confirming stopped on a parent task Requested for a review drop transitions it to Dropped', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, reviewParent, actor } = yield* assignedParentReview(journal)
    const requested = (yield* ownerInput(journal, {
      read: project.read, line: 'Task', key: reviewParent, move: 'drop',
      input: { why: 'The parent review is no longer needed.' },
    })).state
    const stopped = yield* submit(journal, {
      read: requested.read, line: 'Task', key: reviewParent, move: 'stopped',
      input: { _tag: 'Review', queuedIn: actor.queuedIn, found: finding('Finished') },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))
    expect(stopped.state.tasks.get(reviewParent)?.phase).toMatchObject({
      _tag: 'Dropped', found: { _tag: 'Finished' },
    })
  })))),
)

test('dropping a leaf task in Reviewing with an assigned review transitions it directly to Dropped', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const assigned = yield* assignedLeafReview(journal)
    const dropped = yield* ownerInput(journal, {
      read: assigned.read, line: 'Task', key: taskKey, move: 'drop',
      input: { why: 'The leaf review is no longer needed.', found: finding('Finished') },
    })
    expect(dropped.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Dropped', found: { _tag: 'Finished' },
    })
  })))),
)

test('dropping a Brief-raised task whose raise carried a finding preserves that finding on Dropped without a second one', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, replacement, task } = yield* briefRaisedWithFinding(journal)
    const committed = yield* staffInput(journal, {
      read: project.read, line: 'Task', key: task, move: 'drop',
      input: { why: 'Abandon the raised task.' },
    }, replacement)
    const settled = committed.state.tasks.get(task)!
    expect(settled.phase).toMatchObject({
      _tag: 'Dropped', found: { _tag: 'Partly' }, lastAttempt: { _tag: 'Attempted', number: 1 },
    })
    expect(unsettledAttempt(settled)).toBeUndefined()
  })))),
)

const crashedToSent = (journal: Journal) => Effect.gen(function* () {
  const working = (yield* toWorking(journal)).state
  const ended = (yield* observeSession(journal, working, session.key, 'Ended')).state
  const replacementKey = StaffSessionKey.make('session:' + '2'.repeat(32))
  const started = (yield* startSession(journal, ended, {
    key: replacementKey, staff: session.staff, address: session.address, staffedIn: staffedIn(ended),
  })).state
  return { project: started, replacement: liveSessionOf(started, replacementKey) }
})

const crashedThenPickedUp = (journal: Journal) => Effect.gen(function* () {
  const { project, replacement } = yield* crashedToSent(journal)
  const picked = (yield* staffInput(journal, {
    line: 'Task', key: taskKey, read: project.read, move: 'next', input: {},
  }, replacement)).state
  return { project: picked, replacement }
})

const readyToReviewTask = (journal: Journal) => Effect.gen(function* () {
  const working = (yield* toWorking(journal)).state
  return (yield* staffInput(journal, {
    line: 'Task', key: taskKey, read: working.read, move: 'next',
    input: { attempt: 1, answer: 'The artifact already stands.' },
  })).state
})

const unassignedReviewingTask = (journal: Journal) => Effect.gen(function* () {
  const working = (yield* toWorking(journal)).state
  const reported = (yield* staffInput(journal, resultInput(working.read))).state
  return (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
})

const raisedNoResultTask = (journal: Journal) => Effect.gen(function* () {
  const working = (yield* toWorking(journal, promptDirection, settingsValue(0))).state
  return (yield* staffInput(journal, {
    line: 'Task', key: taskKey, read: working.read, move: 'raise',
    input: { attempt: 1, reason: 'TooBig', evidence: [artifactQuote] },
  })).state
})

const hostPart = (key: string) => ({
  ...part(key, { _tag: 'Independent' }),
  stage: 'host',
  why: 'This part fits one attempt.',
})

const workingGrandchildWithInheritedAttempt = (journal: Journal) => Effect.gen(function* () {
  const working = (yield* toWorking(journal)).state
  const raised = (yield* staffInput(journal, {
    line: 'Task', key: taskKey, read: working.read, move: 'raise',
    input: { attempt: 1, reason: 'TooBig', evidence: [artifactQuote] },
  })).state
  const first = (yield* ownerInput(journal, {
    line: 'Task', key: taskKey, read: raised.read, move: 'split',
    input: plan(hostPart('left'), hostPart('right')),
  })).state
  const live = liveSessionOf(first, session.key)
  const nested = (yield* staffInput(journal, {
    line: 'Task', key: TaskKey.make('task:left'), read: first.read, move: 'split',
    input: plan(hostPart('deep-left'), hostPart('deep-right')),
  }, live)).state
  const deep = TaskKey.make('task:deep-left')
  const picked = (yield* staffInput(journal, {
    line: 'Task', key: deep, read: nested.read, move: 'next', input: {},
  }, live)).state
  return { project: picked, live, deep }
})

test('reporting a Working task after a crashed attempt with a valid finding commits result.found', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, replacement } = yield* crashedThenPickedUp(journal)
    const committed = yield* staffInput(journal, {
      line: 'Task', key: taskKey, read: project.read, move: 'next',
      input: { attempt: 2, answer: 'Observed the earlier attempt.', found: finding('Finished') },
    }, replacement)
    expect(committed.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'ReadyToReview', result: { found: { _tag: 'Finished', evidence: [artifactQuote] } },
    })
  })))),
)

test('raising a Working task after a crashed attempt with a valid finding commits Raised with that finding', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, replacement } = yield* crashedThenPickedUp(journal)
    const committed = yield* staffInput(journal, {
      line: 'Task', key: taskKey, read: project.read, move: 'raise',
      input: { attempt: 2, reason: 'TooBig', evidence: [artifactQuote], found: finding('Partly') },
    }, replacement)
    expect(committed.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Raised', cause: { _tag: 'Work', reason: 'TooBig' }, found: { _tag: 'Partly', evidence: [artifactQuote] },
    })
  })))),
)

test('raising a Sent task after an unsettled attempt without a finding fails with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, replacement } = yield* crashedToSent(journal)
    const refused = yield* Effect.result(staffInput(journal, {
      line: 'Task', key: taskKey, read: project.read, move: 'tooBig',
      input: { reason: 'TooBig', why: 'This scope should be split.' },
    }, replacement))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect((yield* readOpenProject(journal)).tasks.get(taskKey)?.phase._tag).toBe('Sent')
  })))),
)

test('dropping a started ReadyToReview task without a finding fails with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const ready = yield* readyToReviewTask(journal)
    const refused = yield* Effect.result(ownerInput(journal, {
      line: 'Task', key: taskKey, read: ready.read, move: 'drop',
      input: { why: 'The result is enough.' },
    }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
  })))),
)

test('dropping a started ReadyToReview task with a finding commits Dropped with observed Present', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const ready = yield* readyToReviewTask(journal)
    const committed = yield* ownerInput(journal, {
      line: 'Task', key: taskKey, read: ready.read, move: 'drop',
      input: { why: 'The result is enough.', found: finding('Finished') },
    })
    expect(committed.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Dropped', observed: { _tag: 'Present' }, found: { _tag: 'Finished', evidence: [artifactQuote] },
    })
  })))),
)

test('dropping a started Reviewing task without a finding fails with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const reviewing = yield* unassignedReviewingTask(journal)
    const refused = yield* Effect.result(ownerInput(journal, {
      line: 'Task', key: taskKey, read: reviewing.read, move: 'drop',
      input: { why: 'The result is enough.' },
    }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
  })))),
)

test('dropping an unassigned Reviewing task with a finding commits Dropped with that finding', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const reviewing = yield* unassignedReviewingTask(journal)
    const committed = yield* ownerInput(journal, {
      line: 'Task', key: taskKey, read: reviewing.read, move: 'drop',
      input: { why: 'The result is enough.', found: finding('NotStarted') },
    })
    expect(committed.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Dropped', found: { _tag: 'NotStarted', evidence: [artifactQuote] },
    })
  })))),
)

test('dropping a Raised task with NoResult without a finding fails with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* raisedNoResultTask(journal)
    const refused = yield* Effect.result(ownerInput(journal, {
      line: 'Task', key: taskKey, read: raised.read, move: 'drop',
      input: { why: 'This work is no longer needed.' },
    }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
  })))),
)

test('dropping a Raised task that retained NoResult with a finding commits Dropped with observed None', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* raisedNoResultTask(journal)
    const committed = yield* ownerInput(journal, {
      line: 'Task', key: taskKey, read: raised.read, move: 'drop',
      input: { why: 'This work is no longer needed.', found: finding('Partly') },
    })
    expect(committed.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Dropped', observed: { _tag: 'None' }, found: { _tag: 'Partly', evidence: [artifactQuote] },
    })
  })))),
)

test('reporting a grandchild task under an inherited unsettled attempt without a finding fails with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, live, deep } = yield* workingGrandchildWithInheritedAttempt(journal)
    const refused = yield* Effect.result(staffInput(journal, {
      line: 'Task', key: deep, read: project.read, move: 'next',
      input: { attempt: 1, answer: 'Looks done.' },
    }, live))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
  })))),
)

test('reporting a grandchild task under an inherited unsettled attempt with a finding commits result.found', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, live, deep } = yield* workingGrandchildWithInheritedAttempt(journal)
    const committed = yield* staffInput(journal, {
      line: 'Task', key: deep, read: project.read, move: 'next',
      input: { attempt: 1, answer: 'Looks done.', found: finding('Finished') },
    }, live)
    expect(committed.state.tasks.get(deep)?.phase).toMatchObject({
      _tag: 'ReadyToReview', result: { found: { _tag: 'Finished', evidence: [artifactQuote] } },
    })
  })))),
)

const itemLabel = (item: string) => Schema.decodeUnknownSync(Label)({ name: 'Item', value: item })
const modeLabel = Schema.decodeUnknownSync(Label)({ name: 'mode', value: 'incremental' })
const runBudget = { tokens: { _tag: 'Limited' as const, max: TokenCount.make(1000) }, minutes: { _tag: 'Unlimited' as const } }
const runPart = (task: Of<typeof TaskKey>, item: string) => ({
  task, name: 'Item ' + item, summary: { lead: 'Do ' + item + '.', points: ['Do ' + item + '.'] }, brief: 'Do ' + item + '.',
  stage: 'Work', reviewer: 'role:pipeline', labels: [itemLabel(item)], artifact: { _tag: 'None' as const },
  order: { _tag: 'Independent' as const }, why: 'One item.',
})
const runPlan = (...parts: readonly ReturnType<typeof runPart>[]) => ({
  why: 'The change set names each item once.',
  reviewFit: 'One review reads the changed and carried items together.',
  parts,
})
const runProject = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, name: 'Refresh the deliverable',
    summary: { lead: 'Refresh each item and report it.', points: ['Each item is reported with its evidence.'] },
    brief: 'Work the item the change set names.', standards: [], labels: ['Item', 'mode'],
    ...stagesAndRelations(direction, [
      { name: 'Change set', role: direction.stages[0]!.role, brief: 'Compute the change set and report each item.' },
      { name: 'Work', role: direction.stages[0]!.role, brief: 'Do the changed item.' },
    ]),
  })
  const opened = yield* create(journal)
  return yield* activateTasks(journal, opened.state, selected)
})
const openRun = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, basis: string | undefined,
  ...parts: readonly ReturnType<typeof runPart>[]
) => Effect.gen(function* () {
  const { key: _ignored, ...draft } = draftFor(project, key)
  return yield* ownerInput(journal, {
    line: 'Task', key, read: project.read, move: 'open',
    input: {
      _tag: 'Partition', ...draft, name: 'Run',
      summary: { lead: 'Refresh the changed items.', points: ['Refresh the changed items.'] },
      brief: 'Refresh the changed items.', labels: [modeLabel], artifact: { _tag: 'None' },
      run: {
        _tag: 'Run', basis: basis === undefined ? { _tag: 'None' } : { _tag: 'Previous', task: basis },
        budget: runBudget, concurrency: ConcurrencyLimit.make(2),
      },
      partition: runPlan(...parts),
    },
  })
})
const revision = (ref: string) => ({ _tag: 'Revision' as const, ref: ShortAnswer.make(ref) })
const snapshot = (file: string, text: string) => ({
  _tag: 'Snapshot' as const,
  evidence: { source: { _tag: 'None' as const }, observed: { _tag: 'Quote' as const, file, lines: { first: 1, last: 1 }, text } },
})
const finishRunPart = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, item: string, state: unknown = revision('v-' + item),
) => Effect.gen(function* () {
  const started = (yield* staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })).state
  const running = started.tasks.get(key)?.phase
  if (running?._tag !== 'Working') throw new Error('Expected the part to run')
  const reported = (yield* staffInput(journal, {
    line: 'Task', key, read: started.read, move: 'next',
    input: {
      attempt: Number(running.attempt.number), answer: 'Finished ' + item, state,
      files: [{ path: 'output-' + item, image: { _tag: 'Present', contents: item }, changed: [{ first: 1, last: 1 }] }],
    },
  })).state
  const ready = (yield* recordTaskCommands(journal, key, reported.read, [])).state
  const assigned = (yield* startChild(journal, ready, key, session, 'Review')).state
  const line = { line: 'Task', key } as const
  return (yield* submit(journal, { ...line, read: assigned.read, move: 'review', input: { findings: { outcomes: [], notes: [] } } })
    .pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned, line)) }))).state
})
const reviewRunParent = (journal: Journal, project: Project, key: Of<typeof TaskKey>, file: string, text: string) =>
  Effect.gen(function* () {
    const task = project.tasks.get(key)
    if (!task || task.phase._tag !== 'Reviewing' || task.phase.assignment._tag !== 'Waiting')
      throw new Error('Expected the parent to collect its parts')
    const criterion = { _tag: 'Direction' as const, name: task.direction.value.name, brief: task.direction.value.brief }
    const quote = { source: { _tag: 'None' as const }, observed: { _tag: 'Quote' as const, file, lines: { first: 1, last: 1 }, text } }
    const assigned = (yield* startChild(journal, project, key, session, 'Review')).state
    const line = { line: 'Task', key } as const
    return (yield* submit(journal, {
      ...line, read: assigned.read, move: 'review',
      input: { findings: { outcomes: [{ _tag: 'Holds', criterion, evidence: quote }], notes: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned, line)) }))).state
  })
const doneRunBasis = (journal: Journal) => Effect.gen(function* () {
  const done = TaskKey.make('task:basis-done')
  const doneA = TaskKey.make('task:basis-done-a')
  const doneB = TaskKey.make('task:basis-done-b')
  const doneC = TaskKey.make('task:basis-done-c')
  let project = yield* runProject(journal)
  project = (yield* openRun(journal, project, done, undefined, runPart(doneA, 'A'), runPart(doneB, 'B'), runPart(doneC, 'C'))).state
  project = (yield* staffInput(journal, {
    line: 'Task', key: doneC, read: project.read, move: 'drop',
    input: { why: 'This item is out of the basis.', found: { _tag: 'None' } },
  })).state
  project = yield* finishRunPart(journal, project, doneA, 'basis-A', revision('basis-A'))
  project = yield* finishRunPart(journal, project, doneB, 'basis-B', snapshot('output-basis-B', 'basis-B'))
  project = yield* reviewRunParent(journal, project, done, 'output-basis-B', 'basis-B')
  return { project, done, doneA, doneB }
})
const workingRunItem = (journal: Journal) => Effect.gen(function* () {
  let project = yield* runProject(journal)
  const run = TaskKey.make('task:state-run')
  const item = TaskKey.make('task:state-item')
  project = (yield* openRun(journal, project, run, undefined, runPart(item, 'A'))).state
  const started = (yield* staffInput(journal, { line: 'Task', key: item, read: project.read, move: 'next', input: {} })).state
  const running = started.tasks.get(item)?.phase
  if (running?._tag !== 'Working') throw new Error('Expected the part to run')
  return { project: started, item, attempt: Number(running.attempt.number) }
})

test('reporting a Working task with a Snapshot quote not in the reported files fails with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, item, attempt } = yield* workingRunItem(journal)
    const refused = yield* Effect.result(staffInput(journal, {
      line: 'Task', key: item, read: project.read, move: 'next',
      input: {
        attempt, answer: 'Observed the item', state: snapshot('output-state', 'missing text'),
        files: [{ path: 'output-state', image: { _tag: 'Present', contents: 'state' }, changed: [{ first: 1, last: 1 }] }],
      },
    }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
  })))),
)

test('reporting a Working task with a matching Snapshot quote commits ReadyToReview with Snapshot state', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, item, attempt } = yield* workingRunItem(journal)
    const reported = yield* staffInput(journal, {
      line: 'Task', key: item, read: project.read, move: 'next',
      input: {
        attempt, answer: 'Observed the item', state: snapshot('output-state', 'state'),
        files: [{ path: 'output-state', image: { _tag: 'Present', contents: 'state' }, changed: [{ first: 1, last: 1 }] }],
      },
    })
    expect(reported.state.tasks.get(item)?.phase).toMatchObject({
      _tag: 'ReadyToReview', result: { _tag: 'Attempt', state: { _tag: 'Snapshot' } },
    })
  })))),
)

test('opening an all-carried run against a Done basis collects every basis item into Reviewing without opening child tasks', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, done, doneA, doneB } = yield* doneRunBasis(journal)
    const emptyRun = TaskKey.make('task:empty-run')
    const before = project.tasks.size
    const opened = (yield* openRun(journal, project, emptyRun, done, runPart(doneA, 'A'), runPart(doneB, 'B'))).state
    const empty = opened.tasks.get(emptyRun)
    if (empty?.work._tag !== 'Parent') throw new Error('Expected the empty run to be a parent')
    expect(empty.work.partition.parts).toEqual([])
    expect(empty.work.previous).toEqual([doneA, doneB])
    expect(empty.phase).toMatchObject({ _tag: 'Reviewing', result: { _tag: 'CollectedResults' } })
    if (empty.phase._tag === 'Reviewing' && empty.phase.result._tag === 'CollectedResults')
      expect(empty.phase.result.results.map(({ task }) => task)).toEqual([doneA, doneB])
    expect(opened.tasks.size).toBe(before + 1)
  })))),
)

test('reviewing an all-carried run transitions it to Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, done, doneA, doneB } = yield* doneRunBasis(journal)
    const emptyRun = TaskKey.make('task:empty-run')
    const opened = (yield* openRun(journal, project, emptyRun, done, runPart(doneA, 'A'), runPart(doneB, 'B'))).state
    const reviewed = yield* reviewRunParent(journal, opened, emptyRun, 'output-basis-B', 'basis-B')
    expect(reviewed.tasks.get(emptyRun)?.phase).toMatchObject({
      _tag: 'Done', result: { _tag: 'CollectedResults' },
    })
  })))),
)

test('opening a run against a Done all-carried basis resolves carried items from that basis into Reviewing', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, done, doneA, doneB } = yield* doneRunBasis(journal)
    const emptyRun = TaskKey.make('task:empty-run')
    const chainRun = TaskKey.make('task:chain-run')
    const opened = (yield* openRun(journal, project, emptyRun, done, runPart(doneA, 'A'), runPart(doneB, 'B'))).state
    const basis = yield* reviewRunParent(journal, opened, emptyRun, 'output-basis-B', 'basis-B')
    if (basis.tasks.get(emptyRun)?.phase._tag !== 'Done') throw new Error('Expected the all-carried basis run to be Done')
    const chained = (yield* openRun(journal, basis, chainRun, emptyRun, runPart(doneA, 'A'), runPart(doneB, 'B'))).state
    const chain = chained.tasks.get(chainRun)
    expect(chain?.phase).toMatchObject({ _tag: 'Reviewing', result: { _tag: 'CollectedResults' } })
    if (chain?.phase._tag === 'Reviewing' && chain.phase.result._tag === 'CollectedResults')
      expect(chain.phase.result.results.map(({ task }) => task)).toEqual([doneA, doneB])
  })))),
)

const fixProposalLine = { line: 'Proposal', key: ProposalKey.make('proposal:fix') } as const
const byPipeline = { _tag: 'Staff', session } as const
const taskLineOf = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)
const fileQuote = (file: string) => ({
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file, lines: { first: 1, last: 1 }, text: '7' },
})
const writePart = (key: Of<typeof TaskKey>) => ({
  task: key, name: key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.', stage: 'Write', reviewer: 'role:pipeline', labels: [],
  artifact: { _tag: 'None' as const }, order: { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
})
const writePlan = (key: Of<typeof TaskKey>) => ({
  why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.', parts: [writePart(key)],
})
const reportFiles = (journal: Journal, state: Project, key: Of<typeof TaskKey>, files: readonly { path: string }[]) =>
  staffInput(journal, {
    ...taskLineOf(key), read: state.read, move: 'next', input: {
      attempt: 1, answer: 'Checked result', files: files.map(({ path }) => ({
        path, image: { _tag: 'Present', contents: '7\n8' }, changed: [{ first: 1, last: 1 }],
      })),
    },
  })
const openDirectionChain = (journal: Journal, value: Direction, keys: readonly Of<typeof TaskKey>[]) => Effect.gen(function* () {
  const active = yield* activateTasks(journal, (yield* create(journal)).state, value)
  const { key, ...draft } = draftFor(active)
  let state = (yield* ownerInput(journal, {
    ...taskLineOf(key), read: active.read, move: 'open', input: {
      ...draft, _tag: 'Partition', partition: writePlan(keys[0]!),
    },
  })).state
  for (const [index, task] of keys.entries()) {
    const next = keys[index + 1]
    if (next) state = (yield* staffInput(journal, { ...taskLineOf(task), read: state.read, move: 'split', input: writePlan(next) })).state
  }
  return { root: key, state }
})
const reviewFactsFor = (project: Project, key: Of<typeof TaskKey>, file: string) => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(key)!).map((criterion) =>
    ({ _tag: 'Holds' as const, criterion, evidence: fileQuote(file) })),
  notes: [],
})
const reviewTask = (journal: Journal, project: Project, key: Of<typeof TaskKey>, findings: unknown) =>
  submit(journal, { ...taskLineOf(key), read: project.read, move: 'review', input: { findings } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, taskLineOf(key))) }),
  )
const finishWritePart = (journal: Journal, state: Project, key: Of<typeof TaskKey>, file: string) => Effect.gen(function* () {
  const working = (yield* staffInput(journal, { ...taskLineOf(key), read: state.read, move: 'next', input: {} })).state
  const reported = (yield* reportFiles(journal, working, key, [{ path: file }])).state
  const ready = (yield* recordTaskCommands(journal, key, reported.read, [])).state
  const reviewer = yield* startChild(journal, ready, key, session, 'Review')
  return yield* reviewTask(journal, reviewer.state, key, reviewFactsFor(reviewer.state, key, file))
})
const guidanceRaised = (journal: Journal, state: Project, key: Of<typeof TaskKey>, file: string) => Effect.gen(function* () {
  const reviewer = yield* startChild(journal, state, key, session, 'Review')
  const reported = yield* reviewTask(journal, reviewer.state, key, {
    ...reviewFactsFor(reviewer.state, key, file),
    notes: [{ text: Rationale.make('The guidance does not fit the result.'), evidence: fileQuote(file) }],
  })
  return (yield* staffInput(journal, {
    ...taskLineOf(key), read: reported.state.read, move: 'assess',
    input: { missed: 'Guidance', why: Rationale.make('Correct the guidance where it belongs.') },
  })).state
})
const guidanceRaisedLeaf = (journal: Journal) => Effect.gen(function* () {
  const working = (yield* toWorking(journal, promptDirection)).state
  const reported = (yield* reportFiles(journal, working, taskKey, [{ path: 'output' }])).state
  const queued = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
  return yield* guidanceRaised(journal, queued, taskKey, 'output')
})
const submitFix = (journal: Journal, state: Project, key: Of<typeof TaskKey>, value: unknown) =>
  cliProposal(journal, state, {
    ...fixProposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: key }, value },
  }, byPipeline)

test('reporting a Working task with no files when a prompt criterion is pinned transitions it to ReadyToReview', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal, promptDirection)).state
    if (taskPromptCriteria(working, working.tasks.get(taskKey)!).length === 0)
      throw new Error('Expected at least one pinned prompt criterion')
    const reported = yield* reportFiles(journal, working, taskKey, [])
    expect(reported.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'ReadyToReview', result: { _tag: 'Attempt', files: [] },
    })
  })))),
)

test('reporting a Working task with no files when only a command rule is pinned transitions it to ReadyToReview', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const t2 = TaskKey.make('task:t2')
    const t3 = TaskKey.make('task:t3')
    const chain = yield* openDirectionChain(journal, direction, [t2, t3])
    const working = (yield* staffInput(journal, { ...taskLineOf(t3), read: chain.state.read, move: 'next', input: {} })).state
    if (taskPromptCriteria(working, working.tasks.get(t3)!).length !== 0)
      throw new Error('Expected no prompt criteria on depth-3 leaf')
    if (taskCommandRules(working, working.tasks.get(t3)!).length !== 1)
      throw new Error('Expected one command rule on depth-3 leaf')
    const reported = yield* reportFiles(journal, working, t3, [])
    expect(reported.state.tasks.get(t3)?.phase).toMatchObject({
      _tag: 'ReadyToReview', result: { _tag: 'Attempt', files: [] },
    })
  })))),
)

test('submitting a guidance fix for a root task accepts rewriting the direction text with its standard', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const piece = TaskKey.make('task:tier-piece')
    const chain = yield* openDirectionChain(journal, promptDirection, [piece])
    const done = yield* finishWritePart(journal, chain.state, piece, 'piece.txt')
    const whole = yield* guidanceRaised(journal, done.state, chain.root, 'piece.txt')
    const before = whole.tasks.get(chain.root)!.direction.value
    const rewritten = {
      ...before, brief: 'State the whole result’s purpose.',
      standards: before.standards.map((standard) => ({ ...standard, brief: 'Check agreement between the parts.' })),
    }
    const wholeFix = yield* submitFix(journal, whole, chain.root, rewritten)
    expect(wholeFix.state.proposals.get(fixProposalLine.key)?.phase._tag).toBe('Reviewing')
  })))),
)

test('submitting a guidance fix for a segment parent accepts rewriting a standard’s text', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const t2 = TaskKey.make('task:tier-segment')
    const t3 = TaskKey.make('task:tier-leaf')
    const branch = yield* openDirectionChain(journal, promptDirection, [t2, t3])
    const leafDone = yield* finishWritePart(journal, branch.state, t3, 'leaf.txt')
    const segment = yield* guidanceRaised(journal, leafDone.state, t2, 'leaf.txt')
    const before = segment.tasks.get(t2)!.direction.value
    const standardOnly = {
      ...before,
      standards: before.standards.map((standard) => ({ ...standard, brief: 'Check the segment across its parts.' })),
    }
    const segmentFix = yield* submitFix(journal, segment, t2, standardOnly)
    expect(segmentFix.state.proposals.get(fixProposalLine.key)?.phase._tag).toBe('Reviewing')
  })))),
)

test('submitting a guidance fix for a leaf task that rewrites the direction text fails with InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* guidanceRaisedLeaf(journal)
    const before = raised.tasks.get(taskKey)!.direction.value
    const rewritten = { ...before, brief: 'A different direction text.' }
    const refused = yield* Effect.result(submitFix(journal, raised, taskKey, rewritten))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
  })))),
)

test('submitting a guidance fix for a leaf task that rewrites a standard’s text fails with InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* guidanceRaisedLeaf(journal)
    const before = raised.tasks.get(taskKey)!.direction.value
    const standard = { ...before, standards: before.standards.map((entry) => ({ ...entry, brief: 'A different standard.' })) }
    const refused = yield* Effect.result(submitFix(journal, raised, taskKey, standard))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
  })))),
)

const acceptResponsibility = (
  journal: Journal, project: Project, value: Of<typeof ProposalValue>, key: Of<typeof ProposalKey>,
) => Effect.gen(function* () {
  const reviewer = staffOf(project, hostRole(project).key)!
  const live = [...project.sessions.values()].find((item) => item._tag === 'Live' && item.staff === reviewer.key)
  if (live?._tag !== 'Live') throw new Error('Missing host session for the responsibility review')
  const line = { line: 'Proposal', key } as const
  const opened = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value },
  })
  const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value } })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) throw new Error('Missing responsibility proposal')
  const assigned = yield* assignProposalReview(journal, proposal, live, submitted.state.read)
  const reviewing = assigned.state.proposals.get(key)
  if (reviewing?.phase._tag !== 'Reviewing' || reviewing.phase.assignment._tag !== 'Assigned')
    throw new Error('Missing assigned responsibility review')
  const reviewed = yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { findings: evidence('Holds', 'Edited'), risk: minorRisk },
  }, { _tag: 'Review', session: live, ...line, queuedIn: reviewing.phase.assignment.queuedIn })
  if (reviewed.state.proposals.get(key)?.phase._tag === 'Accepted') return reviewed.state
  return (yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })).state
})

const acceptedHostResponsibility = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const started = yield* activateTasks(journal, opened.state)
  const role = hostRole(started)
  const previous = responsibilityOf(started, role.key)!
  const value = Schema.decodeUnknownSync(ProposalValue)({
    _tag: 'Role', change: {
      _tag: 'Edited', role: role.key, icon: role.icon,
      summary: { lead: 'Write clearer results', points: ['Write clearer results'] },
      introduction: 'Read the result first',
      duties: ['Write the result', 'Name the evidence'],
    },
  })
  const accepted = yield* acceptResponsibility(journal, started, value, ProposalKey.make('proposal:responsibility-host'))
  const current = responsibilityOf(accepted, role.key)!
  return { started, previous, accepted, current }
})

const unsettledDroppedSerialPair = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  let project = yield* activateTasks(journal, opened.state)
  const parent = TaskKey.make('task:settle-parent')
  const first = TaskKey.make('task:settle-first')
  const second = TaskKey.make('task:settle-second')
  const { key, ...draft } = draftFor(project, parent)
  project = (yield* ownerInput(journal, {
    line: 'Task', key, read: project.read, move: 'open',
    input: {
      _tag: 'Partition', ...draft,
      partition: plan(
        { ...part('settle-first', { _tag: 'Independent' }), stage: draft.stage },
        { ...part('settle-second', { _tag: 'Serial', after: [first], needs: 'Finished' }), stage: draft.stage },
      ),
    },
  })).state
  project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'next', input: {} }, session)).state
  project = (yield* staffInput(journal, {
    line: 'Task', key: first, read: project.read, move: 'drop', input: { why: 'The part is no longer needed.' },
  }, session)).state
  project = (yield* observeSession(journal, project, session.key, 'Ended')).state
  const droppedRead = project.read
  const replacementKey = StaffSessionKey.make('session:settle-' + project.read)
  const withSender = (yield* startSession(journal, project, {
    key: replacementKey, staff: session.staff, address: session.address, staffedIn: staffedIn(project),
  })).state
  return {
    droppedProject: project, droppedRead, project: withSender,
    sender: liveSessionOf(withSender, replacementKey), first, second,
  }
})

test('accepting a Responsibility proposal increments the role’s current responsibility version', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { previous, current } = yield* acceptedHostResponsibility(journal)
    expect(Number(current.number)).toBe(2)
    expect(Number(current.number)).toBeGreaterThan(Number(previous.number))
  })))),
)

test('sending a task at a read position before a responsibility acceptance fails with Stale', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { started } = yield* acceptedHostResponsibility(journal)
    expect(yield* Effect.result(send(journal, started.read))).toMatchObject({
      _tag: 'Failure', failure: { code: 'Stale' },
    })
  })))),
)

test('sending a task after a responsibility acceptance pins the accepted worker responsibility', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { accepted, current } = yield* acceptedHostResponsibility(journal)
    const committed = yield* send(journal, accepted.read)
    expect(committed.state.tasks.get(taskKey)?.responsibility).toEqual(current)
  })))),
)

test('sending a task after a responsibility acceptance pins the current reviewer responsibility', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { accepted } = yield* acceptedHostResponsibility(journal)
    const committed = yield* send(journal, accepted.read)
    const task = committed.state.tasks.get(taskKey)!
    expect(taskReviewer(task)).toBe(pipeline.key)
    expect(task.reviewerResponsibility).toEqual(responsibilityOf(committed.state, taskReviewer(task))!)
  })))),
)

test('the project snapshot preserves a sent task’s pinned responsibility', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { accepted, current } = yield* acceptedHostResponsibility(journal)
    yield* send(journal, accepted.read)
    const response = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => response.json()), () => {}))
    expect(page.current()?.tasks.get(taskKey)?.responsibility).toEqual(current)
  })))),
)

test('starting a Serial Finished successor while its dropped predecessor is unsettled fails with an observation refusal', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, sender, second } = yield* unsettledDroppedSerialPair(journal)
    expect(yield* Effect.result(staffInput(journal, {
      line: 'Task', key: second, read: project.read, move: 'next', input: {},
    }, sender))).toMatchObject({
      _tag: 'Failure', failure: { why: expect.stringContaining('Observe what') },
    })
  })))),
)

test('settling a dropped unsettled task with a finding records that finding on Dropped', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, sender, first } = yield* unsettledDroppedSerialPair(journal)
    const settled = (yield* staffInput(journal, {
      line: 'Task', key: first, read: project.read, move: 'drop',
      input: { why: 'The part is no longer needed.', found: finding('Finished') },
    }, sender)).state
    const task = settled.tasks.get(first)!
    expect(task.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'Finished' } })
    expect(unsettledAttempt(task)).toBeUndefined()
  })))),
)

test('starting a Serial Finished successor after its dropped predecessor is settled transitions it to Working', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, sender, first, second } = yield* unsettledDroppedSerialPair(journal)
    const settled = (yield* staffInput(journal, {
      line: 'Task', key: first, read: project.read, move: 'drop',
      input: { why: 'The part is no longer needed.', found: finding('Finished') },
    }, sender)).state
    const picked = (yield* staffInput(journal, {
      line: 'Task', key: second, read: settled.read, move: 'next', input: {},
    }, sender)).state
    expect(picked.tasks.get(second)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1 } })
  })))),
)

test('a page project opened at an unsettled drop folds subsequent settle events to match the journal', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    let project = yield* activateTasks(journal, opened.state)
    const parent = TaskKey.make('task:fold-parent')
    const first = TaskKey.make('task:fold-first')
    const second = TaskKey.make('task:fold-second')
    const { key, ...draft } = draftFor(project, parent)
    project = (yield* ownerInput(journal, {
      line: 'Task', key, read: project.read, move: 'open',
      input: {
        _tag: 'Partition', ...draft,
        partition: plan(
          { ...part('fold-first', { _tag: 'Independent' }), stage: draft.stage },
          { ...part('fold-second', { _tag: 'Serial', after: [first], needs: 'Finished' }), stage: draft.stage },
        ),
      },
    })).state
    project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'next', input: {} }, session)).state
    project = (yield* staffInput(journal, {
      line: 'Task', key: first, read: project.read, move: 'drop', input: { why: 'The part is no longer needed.' },
    }, session)).state
    project = (yield* observeSession(journal, project, session.key, 'Ended')).state
    const droppedRead = project.read
    const pageSnapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => pageSnapshot.json()), () => {}))
    const replacementKey = StaffSessionKey.make('session:fold-' + project.read)
    project = (yield* startSession(journal, project, {
      key: replacementKey, staff: session.staff, address: session.address, staffedIn: staffedIn(project),
    })).state
    const sender = liveSessionOf(project, replacementKey)
    const settled = (yield* staffInput(journal, {
      line: 'Task', key: first, read: project.read, move: 'drop',
      input: { why: 'The part is no longer needed.', found: finding('Finished') },
    }, sender)).state
    const picked = (yield* staffInput(journal, {
      line: 'Task', key: second, read: settled.read, move: 'next', input: {},
    }, sender)).state
    const stream = yield* projectEvents(journal, droppedRead)
    expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => stream.json())))).toEqual(picked)
  })))),
)

const replaceHostSession = (journal: Journal, project: Project) => Effect.gen(function* () {
  const key = StaffSessionKey.make('session:replacement-' + project.read)
  const started = (yield* startSession(journal, project, {
    key, staff: session.staff, address: session.address, staffedIn: staffedIn(project),
  })).state
  return { project: started, actor: liveSessionOf(started, key) }
})

const serialFinishedPair = (journal: Journal, prefix: string) => Effect.gen(function* () {
  const first = TaskKey.make(`task:${prefix}-first`)
  const second = TaskKey.make(`task:${prefix}-second`)
  const parent = TaskKey.make(`task:${prefix}-parent`)
  let project = yield* hostProject(journal)
  project = yield* openHostParent(journal, project, parent, plan(
    part(`${prefix}-first`, { _tag: 'Independent' }),
    part(`${prefix}-second`, { _tag: 'Serial', after: [first], needs: 'Finished' }),
  ))
  return { project, first, second, live: liveSessionOf(project, session.key) }
})

const workRaisedWithPriorFinding = (journal: Journal) => Effect.gen(function* () {
  let { project, first, second, live } = yield* serialFinishedPair(journal, 'work-raise')
  project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'next', input: {} }, live)).state
  project = (yield* observeSession(journal, project, live.key, 'Ended')).state
  const replaced = yield* replaceHostSession(journal, project)
  project = (yield* staffInput(journal, { line: 'Task', key: first, read: replaced.project.read, move: 'next', input: {} }, replaced.actor)).state
  project = (yield* staffInput(journal, {
    line: 'Task', key: first, read: project.read, move: 'raise',
    input: { attempt: 2, reason: 'TooBig', evidence: [artifactQuote], found: finding('Partly') },
  }, replaced.actor)).state
  return { project, actor: replaced.actor, first, second }
})

const reviewReturnedAfterCrash = (journal: Journal) => Effect.gen(function* () {
  const working = (yield* toWorking(journal, promptDirection)).state
  const ended = (yield* observeSession(journal, working, session.key, 'Ended')).state
  const replaced = yield* replaceHostSession(journal, ended)
  const picked = (yield* staffInput(journal, { line: 'Task', key: taskKey, read: replaced.project.read, move: 'next', input: {} }, replaced.actor)).state
  const reported = (yield* staffInput(journal, resultInput(picked.read, 7, 2, 'Finished'), replaced.actor)).state
  const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
  const assigned = (yield* startChild(journal, ready, taskKey, liveSessionOf(ready, replaced.actor.key), 'Review')).state
  const returned = (yield* reportReview(journal, assigned, 'Breaks', taskLine,
    reviewAs(assigned, taskLine, liveSessionOf(assigned, replaced.actor.key)))).state
  return { project: returned, actor: liveSessionOf(returned, replaced.actor.key) }
})

const raisedRetainedReviewTask = (journal: Journal) => Effect.gen(function* () {
  const working = (yield* toWorking(journal, promptDirection, settingsValue(0))).state
  const reported = (yield* staffInput(journal, resultInput(working.read))).state
  const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
  const assigned = (yield* startChild(journal, ready, taskKey, liveSessionOf(ready, session.key), 'Review')).state
  return (yield* reportReview(journal, assigned, 'Breaks')).state
})

const tryAgainSentTask = (journal: Journal) => Effect.gen(function* () {
  const raised = yield* raisedRetainedReviewTask(journal)
  const assessed = (yield* staffInput(journal, {
    line: 'Task', key: taskKey, read: raised.read, move: 'assess',
    input: { missed: 'MovingArtifact', why: 'The artifact changed after the attempt.' },
  })).state
  return (yield* staffInput(journal, { line: 'Task', key: taskKey, read: assessed.read, move: 'tryAgain', input: {} })).state
})

const resplitStartedChildWorking = (journal: Journal) => Effect.gen(function* () {
  const working = (yield* toWorking(journal)).state
  const raised = (yield* staffInput(journal, {
    line: 'Task', key: taskKey, read: working.read, move: 'raise',
    input: { attempt: 1, reason: 'TooBig', evidence: [artifactQuote] },
  })).state
  const split = (yield* ownerInput(journal, {
    line: 'Task', key: taskKey, read: raised.read, move: 'split',
    input: plan(hostPart('resplit-left'), hostPart('resplit-right')),
  })).state
  const child = TaskKey.make('task:resplit-left')
  const live = liveSessionOf(split, session.key)
  const picked = (yield* staffInput(journal, { line: 'Task', key: child, read: split.read, move: 'next', input: {} }, live)).state
  return { split, picked, live, child }
})

const requestedWorkingDropPair = (journal: Journal) => Effect.gen(function* () {
  let { project, first, second, live } = yield* serialFinishedPair(journal, 'req-drop')
  project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'next', input: {} }, live)).state
  project = (yield* staffInput(journal, {
    line: 'Task', key: first, read: project.read, move: 'drop', input: { why: 'The part is no longer needed.' },
  }, live)).state
  return { project, first, second, live }
})

test('reporting a Working task after a crashed attempt without a finding fails with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, replacement } = yield* crashedThenPickedUp(journal)
    const refused = yield* Effect.result(staffInput(journal, {
      line: 'Task', key: taskKey, read: project.read, move: 'next',
      input: { attempt: 2, answer: 'Observed the earlier attempt.' },
    }, replacement))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
  })))),
)

test('reporting a Working task after a crashed attempt with an unevidenced finding fails with InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, replacement } = yield* crashedThenPickedUp(journal)
    const refused = yield* Effect.result(staffInput(journal, {
      line: 'Task', key: taskKey, read: project.read, move: 'next',
      input: { attempt: 2, answer: 'Observed the earlier attempt.', found: { _tag: 'Finished' } },
    }, replacement))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
  })))),
)

test('raising a Working task after a crashed attempt without a finding fails with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, replacement } = yield* crashedThenPickedUp(journal)
    const refused = yield* Effect.result(staffInput(journal, {
      line: 'Task', key: taskKey, read: project.read, move: 'raise',
      input: { attempt: 2, reason: 'TooBig', evidence: [artifactQuote] },
    }, replacement))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
  })))),
)

test('raising a Working task after a crashed attempt with an unevidenced finding fails with InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, replacement } = yield* crashedThenPickedUp(journal)
    const refused = yield* Effect.result(staffInput(journal, {
      line: 'Task', key: taskKey, read: project.read, move: 'raise',
      input: { attempt: 2, reason: 'TooBig', evidence: [artifactQuote], found: { _tag: 'Partly' } },
    }, replacement))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
  })))),
)

test('dropping a Work-raised task whose finding observed an earlier attempt without a new finding fails with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, actor, first } = yield* workRaisedWithPriorFinding(journal)
    const refused = yield* Effect.result(staffInput(journal, {
      line: 'Task', key: first, read: project.read, move: 'drop',
      input: { why: 'The part is no longer needed.' },
    }, actor))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect((yield* readOpenProject(journal)).tasks.get(first)?.phase._tag).toBe('Raised')
  })))),
)

test('starting a Serial Finished successor while its predecessor is Work-raised fails with WrongMove', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, actor, second } = yield* workRaisedWithPriorFinding(journal)
    const refused = yield* Effect.result(staffInput(journal, {
      line: 'Task', key: second, read: project.read, move: 'next', input: {},
    }, actor))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
  })))),
)

test('dropping a Work-raised task whose finding observed an earlier attempt with a new finding settles the raised attempt', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, actor, first } = yield* workRaisedWithPriorFinding(journal)
    const committed = yield* staffInput(journal, {
      line: 'Task', key: first, read: project.read, move: 'drop',
      input: { why: 'The part is no longer needed.', found: finding('NotStarted') },
    }, actor)
    const dropped = committed.state.tasks.get(first)!
    expect(dropped.phase).toMatchObject({
      _tag: 'Dropped', lastAttempt: { _tag: 'Attempted', number: 2 }, found: { _tag: 'NotStarted' },
    })
    expect(unsettledAttempt(dropped)).toBeUndefined()
  })))),
)

test('starting a Serial Finished successor after dropping its Work-raised predecessor with a finding enters Working', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, actor, first, second } = yield* workRaisedWithPriorFinding(journal)
    const dropped = (yield* staffInput(journal, {
      line: 'Task', key: first, read: project.read, move: 'drop',
      input: { why: 'The part is no longer needed.', found: finding('NotStarted') },
    }, actor)).state
    const started = yield* staffInput(journal, {
      line: 'Task', key: second, read: dropped.read, move: 'next', input: {},
    }, actor)
    expect(started.state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1 } })
  })))),
)

test('returning a crashed task’s replacement attempt from review keeps the same attempt Working', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project } = yield* reviewReturnedAfterCrash(journal)
    expect(project.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Working',
      previous: { _tag: 'Present', result: { attempt: { number: 2 } } },
      attempt: { number: 2, feedback: { _tag: 'Review' } },
    })
  })))),
)

test('reporting a review-returned Working attempt succeeds without repeating the earlier attempt’s finding', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, actor } = yield* reviewReturnedAfterCrash(journal)
    const again = yield* staffInput(journal, resultInput(project.read, 7, 2), actor)
    expect(again.state.tasks.get(taskKey)?.phase._tag).toBe('ReadyToReview')
  })))),
)

test('ending a review-returned Working attempt returns it to Sent without a retained previous result', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, actor } = yield* reviewReturnedAfterCrash(journal)
    const crashed = (yield* observeSession(journal, project, actor.key, 'Ended')).state
    expect(crashed.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Sent', previous: { _tag: 'None' },
      lastAttempt: { _tag: 'Attempted', number: 2 }, feedback: { _tag: 'Review' },
    })
  })))),
)

test('picking up after a crashed review return starts the next attempt with carried review feedback', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, actor } = yield* reviewReturnedAfterCrash(journal)
    const crashed = (yield* observeSession(journal, project, actor.key, 'Ended')).state
    const replaced = yield* replaceHostSession(journal, crashed)
    const picked = (yield* staffInput(journal, {
      line: 'Task', key: taskKey, read: replaced.project.read, move: 'next', input: {},
    }, replaced.actor)).state
    expect(picked.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Working', previous: { _tag: 'None' },
      attempt: { number: 3, feedback: { _tag: 'Review' } },
    })
  })))),
)

test('reporting the attempt after a crashed review return without a finding fails with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, actor } = yield* reviewReturnedAfterCrash(journal)
    const crashed = (yield* observeSession(journal, project, actor.key, 'Ended')).state
    const replaced = yield* replaceHostSession(journal, crashed)
    const picked = (yield* staffInput(journal, {
      line: 'Task', key: taskKey, read: replaced.project.read, move: 'next', input: {},
    }, replaced.actor)).state
    const refused = yield* Effect.result(staffInput(journal, resultInput(picked.read, 7, 3), replaced.actor))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
  })))),
)

test('reporting the attempt after a crashed review return with a finding enters ReadyToReview', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, actor } = yield* reviewReturnedAfterCrash(journal)
    const crashed = (yield* observeSession(journal, project, actor.key, 'Ended')).state
    const replaced = yield* replaceHostSession(journal, crashed)
    const picked = (yield* staffInput(journal, {
      line: 'Task', key: taskKey, read: replaced.project.read, move: 'next', input: {},
    }, replaced.actor)).state
    const reported = yield* staffInput(journal, resultInput(picked.read, 7, 3, 'Finished'), replaced.actor)
    expect(reported.state.tasks.get(taskKey)?.phase._tag).toBe('ReadyToReview')
  })))),
)

test('tryAgain moves an assessed Tries raise to Sent with its previous result retained', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const retried = yield* tryAgainSentTask(journal)
    const task = retried.tasks.get(taskKey)!
    expect(task.phase).toMatchObject({ _tag: 'Sent', previous: { _tag: 'Present' } })
    expect(unsettledAttempt(task)).toBeUndefined()
  })))),
)

test('dropping a tryAgain Sent task without a finding commits Dropped with observed Present', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const retried = yield* tryAgainSentTask(journal)
    const dropped = (yield* ownerInput(journal, {
      line: 'Task', key: taskKey, read: retried.read, move: 'drop',
      input: { why: 'The retried brief is no longer needed.' },
    })).state
    const task = dropped.tasks.get(taskKey)!
    expect(task.phase).toMatchObject({ _tag: 'Dropped', observed: { _tag: 'Present' }, found: { _tag: 'None' } })
    expect(unsettledAttempt(task)).toBeUndefined()
  })))),
)

test('dropping a Raised task with a retained attempt result without a finding commits Dropped with observed Present', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* raisedRetainedReviewTask(journal)
    const dropped = (yield* ownerInput(journal, {
      line: 'Task', key: taskKey, read: raised.read, move: 'drop',
      input: { why: 'The retained result is enough.' },
    })).state
    const task = dropped.tasks.get(taskKey)!
    expect(task.phase).toMatchObject({ _tag: 'Dropped', observed: { _tag: 'Present' }, found: { _tag: 'None' } })
    expect(unsettledAttempt(task)).toBeUndefined()
  })))),
)

test('sending a corrected brief back from a NoResult raise keeps attempt 1 unsettled in Sent', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal)).state
    const raised = (yield* staffInput(journal, {
      line: 'Task', key: taskKey, read: working.read, move: 'raise',
      input: { attempt: 1, reason: 'TooBig', evidence: [artifactQuote] },
    })).state
    const corrected = (yield* ownerInput(journal, {
      line: 'Task', key: taskKey, read: raised.read, move: 'back',
      input: {
        summary: { lead: 'Do the smaller corrected task.', points: ['It fits one attempt.'] },
        brief: 'Do the smaller corrected task', why: 'Cut the work to one attempt.',
      },
    })).state
    const task = corrected.tasks.get(taskKey)!
    expect(task.phase).toMatchObject({ _tag: 'Sent', previous: { _tag: 'None' } })
    expect(unsettledAttempt(task)).toBe(AttemptNumber.make(1))
  })))),
)

test('re-splitting a raised started task moves the parent to Split', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { split } = yield* resplitStartedChildWorking(journal)
    const parent = split.tasks.get(taskKey)!
    expect(parent.phase._tag).toBe('Split')
    expect(unsettledAttempt(parent)).toBeUndefined()
  })))),
)

test('reporting a child of a re-split started attempt without a finding fails with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { picked, live, child } = yield* resplitStartedChildWorking(journal)
    const refused = yield* Effect.result(staffInput(journal, {
      line: 'Task', key: child, read: picked.read, move: 'next',
      input: { attempt: 1, answer: 'The part observed the parent attempt.' },
    }, live))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
  })))),
)

test('reporting a child of a re-split started attempt with an unevidenced finding fails with InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { picked, live, child } = yield* resplitStartedChildWorking(journal)
    const refused = yield* Effect.result(staffInput(journal, {
      line: 'Task', key: child, read: picked.read, move: 'next',
      input: { attempt: 1, answer: 'The part observed the parent attempt.', found: { _tag: 'Partly' } },
    }, live))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
  })))),
)

test('reporting a child of a re-split started attempt with a finding commits result.found', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { picked, live, child } = yield* resplitStartedChildWorking(journal)
    const reported = yield* staffInput(journal, {
      line: 'Task', key: child, read: picked.read, move: 'next',
      input: { attempt: 1, answer: 'The part observed the parent attempt.', found: finding('Partly') },
    }, live)
    expect(reported.state.tasks.get(child)?.phase).toMatchObject({
      _tag: 'ReadyToReview', result: { found: { _tag: 'Partly' } },
    })
  })))),
)

test('confirming stopped on a Working drop request without a finding fails with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, first, live } = yield* requestedWorkingDropPair(journal)
    const refused = yield* Effect.result(staffInput(journal, {
      line: 'Task', key: first, read: project.read, move: 'stopped',
      input: { _tag: 'Work', attempt: 1 },
    }, live))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
  })))),
)

test('confirming stopped on a Working drop request with a finding commits Dropped', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, first, live } = yield* requestedWorkingDropPair(journal)
    const committed = yield* staffInput(journal, {
      line: 'Task', key: first, read: project.read, move: 'stopped',
      input: { _tag: 'Work', attempt: 1, found: finding('NotStarted') },
    }, live)
    const dropped = committed.state.tasks.get(first)!
    expect(dropped.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'NotStarted' } })
    expect(unsettledAttempt(dropped)).toBeUndefined()
  })))),
)

test('starting a Serial Finished successor after confirming a Working drop with a finding enters Working', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, first, second, live } = yield* requestedWorkingDropPair(journal)
    const dropped = (yield* staffInput(journal, {
      line: 'Task', key: first, read: project.read, move: 'stopped',
      input: { _tag: 'Work', attempt: 1, found: finding('NotStarted') },
    }, live)).state
    const started = yield* staffInput(journal, {
      line: 'Task', key: second, read: dropped.read, move: 'next', input: {},
    }, live)
    expect(started.state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1 } })
  })))),
)

test('starting a Serial Finished successor after dropping its ReadyToReview predecessor with a finding enters Working', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let { project, first, second, live } = yield* serialFinishedPair(journal, 'rtr-drop')
    project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'next', input: {} }, live)).state
    project = (yield* staffInput(journal, {
      line: 'Task', key: first, read: project.read, move: 'next',
      input: { attempt: 1, answer: 'The part observed the artifact.' },
    }, live)).state
    project = (yield* staffInput(journal, {
      line: 'Task', key: first, read: project.read, move: 'drop',
      input: { why: 'The observation is enough.', found: finding('Finished') },
    }, live)).state
    const started = yield* staffInput(journal, {
      line: 'Task', key: second, read: project.read, move: 'next', input: {},
    }, live)
    expect(started.state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1 } })
  })))),
)
