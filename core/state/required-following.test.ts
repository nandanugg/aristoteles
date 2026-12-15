import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../actions/project.ts'
import { assignProposalReview } from '../actions/proposal.ts'
import { observeSession, readOpenProject, startChild } from '../actions/staff-session.ts'
import { recordTaskCommands, sendTask } from '../actions/task.ts'
import { questionsFor } from '../derived/project/next-step.ts'
import {
  Artifact, Brief, ContextValue, ContractText, Direction, Name, ProposalKey, QuestionKey, Rationale, ReadPosition, RelayedActKey, TaskKey, acceptedContract, acceptedVersion, boundHostSession, taskPromptCriteria, taskReviewCriteria, type Of, type Project,
} from '../schema/project.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../src/store/project.probe.ts'
import { acceptSettings, cliProposal, direction as baseDirection, evidence as proposalEvidence, majorRisk, minorRisk, settingsValue } from '../../src/store/proposal.probe.ts'
import {
  activateTasks, artifactQuote, begin, commandOutcomes, draftFor, promptDirection, reportReview, resultInput, reviewAs, send, taskKey, taskLine, toWorking,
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
  notes: [],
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
    input: { findings: heldFacts(reviewer, key) } }).pipe(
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

const artifactDef = (name: string, brief: string, access: 'Read' | 'Write', count: 'One' | 'Many') =>
  Schema.decodeUnknownSync(Artifact)({ name, brief, access, count })

const artifactDirection = (artifacts: readonly (typeof Artifact.Type)[]) => Schema.decodeUnknownSync(Direction)({
  ...Schema.encodeSync(Direction)(baseDirection),
  standards: [],
  artifacts: artifacts.map((item) => Schema.encodeSync(Artifact)(item)),
})

const prepareDirectionProposal = (
  journal: Journal, project: Project, key: typeof ProposalKey.Type, value: Direction,
) => Effect.gen(function* () {
  const current = [...project.proposals.values()]
    .map(acceptedVersion)
    .filter((v): v is NonNullable<typeof v> => v?.value._tag === 'Direction')
    .sort((left, right) => Number(right.acceptedIn) - Number(left.acceptedIn))[0]
  if (!current || current.value._tag !== 'Direction') throw new Error('Expected an accepted direction')
  const line = { line: 'Proposal', key } as const
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, value,
      previous: { _tag: 'Version', version: { kind: 'Direction', name: current.value.name, number: current.number } },
    },
  })
  const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value } })
  const proposal = submitted.state.proposals.get(key)!
  const live = [...submitted.state.sessions.values()].find((held) => held._tag === 'Live')
  if (live?._tag !== 'Live') throw new Error('Expected a live review session')
  const assigned = yield* assignProposalReview(journal, proposal, live, submitted.state.read)
  return (yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { findings: proposalEvidence('Holds'), risk: majorRisk() },
  }, { _tag: 'Review', ...line, session: live, queuedIn: proposal.changedIn })).state
})

test('Accepting a direction proposal that adds an artifact appends Project.apply in the same transaction', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const source = artifactDef('Source', 'The source read', 'Read', 'Many')
    const report = artifactDef('Report', 'The published report', 'Write', 'One')
    const ledger = artifactDef('Ledger', 'The ledger write', 'Write', 'One')
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state, artifactDirection([source, report]))
    const key = ProposalKey.make('proposal:add-ledger')
    const waiting = yield* prepareDirectionProposal(journal, started, key, artifactDirection([source, report, ledger]))
    const accepted = yield* cliProposal(journal, waiting, { line: 'Proposal', key, move: 'accept', input: {} })
    expect(accepted.following).toMatchObject([
      { line: 'Project', move: 'apply', input: { _tag: 'Proposal', proposal: key } },
    ])
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(accepted.state)
  })))))

test('Accepting a direction proposal that removes an artifact appends a Recheck Task.back for a Done task naming it', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const source = artifactDef('Source', 'The source read', 'Read', 'Many')
    const report = artifactDef('Report', 'The published report', 'Write', 'One')
    const ledger = artifactDef('Ledger', 'The ledger write', 'Write', 'One')
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state, artifactDirection([source, report, ledger]))
    const namedKey = TaskKey.make('task:named-report')
    const { key: _key, ...base } = draftFor(started)
    yield* sendTask(journal, namedKey, started.read, {
      ...base, artifact: { _tag: 'Named' as const, name: Name.make('Report'), instance: ContextValue.make('shared') },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session } as const) }))
    const begun = (yield* staffInput(journal, {
      read: (yield* readOpenProject(journal)).read, line: 'Task', key: namedKey, move: 'next', input: {},
    })).state
    const citing = { ...artifactQuote, source: { _tag: 'Artifact' as const, name: Name.make('Report') } }
    const reportSub = { ...resultInput(begun.read, 7, 1, 'Partly'), key: namedKey }
    const reported = (yield* staffInput(journal, {
      ...reportSub,
      input: { ...(reportSub.input as object), found: { _tag: 'Partly', evidence: [citing] },
        files: [{ path: 'output', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }] },
    } as never)).state
    const ready = (yield* recordTaskCommands(journal, namedKey, reported.read, [])).state
    const live = [...ready.sessions.values()].find((held) => held._tag === 'Live')
    if (live?._tag !== 'Live') throw new Error('Expected a live review session')
    const assigned = (yield* startChild(journal, ready, namedKey, live, 'Review')).state
    const task = assigned.tasks.get(namedKey)!
    const taskPhase = task.phase
    if (taskPhase._tag !== 'Reviewing' || taskPhase.assignment._tag !== 'Assigned')
      throw new Error('Expected an assigned review')
    const done = (yield* submit(journal, {
      read: assigned.read, line: 'Task', key: namedKey, move: 'review',
      input: {
        findings: {
          outcomes: taskPromptCriteria(assigned, task).map((criterion) => ({
            _tag: 'Holds' as const, criterion, evidence: citing,
          })),
          notes: [],
        },
      },
    }).pipe(Effect.provideService(Authority, {
      actor: Effect.succeed({ _tag: 'Review', line: 'Task', key: namedKey, session: live, queuedIn: taskPhase.assignment.queuedIn } as const),
    }))).state
    const key = ProposalKey.make('proposal:remove-report')
    const waiting = yield* prepareDirectionProposal(journal, done, key, artifactDirection([source, ledger]))
    const accepted = yield* cliProposal(journal, waiting, { line: 'Proposal', key, move: 'accept', input: {} })
    expect(accepted.following).toContainEqual(expect.objectContaining({
      line: 'Task', key: namedKey, from: 'Done', move: 'back', input: { _tag: 'Recheck' },
    }))
    const rechecked = accepted.state.tasks.get(namedKey)?.phase
    if (rechecked?._tag !== 'ReadyToReview' && rechecked?._tag !== 'Reviewing')
      throw new Error('Expected the Done task to return to recheck')
    expect(rechecked.basis._tag).toBe('Recheck')
    if (rechecked.basis._tag === 'Recheck') expect(rechecked.basis.changed.length).toBeGreaterThan(0)
    expect(accepted.state.tasks.get(namedKey)!.direction.value.artifacts.some(({ name }) => name === 'Report')).toBe(false)
    if (accepted.state.phase._tag !== 'Started') throw new Error('Expected Started project')
    expect(accepted.state.phase.artifacts).toContain(Name.make('Source'))
    expect(accepted.state.phase.artifacts).toContain(Name.make('Ledger'))
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(accepted.state)
  })))))

test('Observing a paused worker session as Ended closes a Requested drop task via a required Task.close following move in the same transaction', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal)).state
    const key = [...working.tasks.keys()][0]!
    const requested = (yield* ownerInput(journal, {
      line: 'Task', key, read: working.read,
      move: 'drop', input: { why: 'The intended work has changed.' },
    })).state
    const paused = (yield* observeSession(journal, requested, session.key, 'Paused')).state
    const ended = yield* observeSession(journal, paused, session.key, 'Ended')
    expect(ended.following).toMatchObject([
      { line: 'Task', key, from: 'Requested', move: 'close', input: { session: session.key } },
    ])
    expect(ended.state.tasks.get(key)?.phase._tag).toBe('Dropped')
    expect((yield* journal.eventsAfter(paused.read)).map(({ line, move }) => [line, move])).toEqual([
      ['Session', 'next'], ['Task', 'close'],
    ])
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(ended.state)
  })))))

const contractPromises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
  ContractText.make(`${version}: the later part reports the integrated change to the parent review.`),
]

const parallelPart = (key: string) => ({
  ...part(key),
  order: { _tag: 'Parallel' as const },
  why: 'This part runs beside its sibling under the parent’s contract.',
})

const acceptContractProposal = (
  journal: Journal, project: Project, parent: Of<typeof TaskKey>, proposal: Of<typeof ProposalKey>, version: string,
) => Effect.gen(function* () {
  const line = { line: 'Proposal', key: proposal } as const
  const value = { _tag: 'Contract', promises: contractPromises(version), basis: { _tag: 'None' } }
  const subject = { _tag: 'Contract', parent } as const
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
  }, { _tag: 'Staff', session })
  const submitted = yield* cliProposal(journal, drafted.state, {
    ...line, move: 'submit', input: { value },
  }, { _tag: 'Staff', session })
  const proposalRecord = submitted.state.proposals.get(proposal)
  if (!proposalRecord) throw new Error('Missing contract proposal')
  const assigned = yield* assignProposalReview(journal, proposalRecord, session, submitted.state.read)
  const phase = assigned.state.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
  return yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { findings: proposalEvidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })
})

const finishContractPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, file: string) =>
  Effect.gen(function* () {
    const working = (yield* staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })).state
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

const acceptChangedContractForPinnedPart = (journal: Journal) => Effect.gen(function* () {
  const parentKey = TaskKey.make('task:contract-recheck-parent')
  const firstPart = TaskKey.make('task:recheck-first')
  const secondPart = TaskKey.make('task:recheck-second')
  const opened = yield* create(journal)
  let project = yield* activateTasks(journal, opened.state, artifactDirection([]))
  const { key: draftKey, ...draft } = draftFor(project, parentKey)
  project = (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: {
      _tag: 'Partition', ...draft,
      partition: {
        why: 'Run the independent parts together.', reviewFit: 'The handoff fits one review.',
        parts: [parallelPart('recheck-first'), parallelPart('recheck-second')],
      },
    },
  })).state
  project = (yield* acceptContractProposal(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1')).state
  project = yield* finishContractPart(journal, project, firstPart, 'recheck-first.txt')
  const done = project.tasks.get(firstPart)
  if (done?.phase._tag !== 'Done' || done.phase.result._tag !== 'Attempt' ||
      done.phase.result.attempt.contract._tag !== 'Present' ||
      done.phase.result.attempt.contract.version.acceptedIn !== acceptedContract(project, parentKey)!.acceptedIn)
    throw new Error('Expected the finished part to be pinned to contract v1')
  const accepted = yield* acceptContractProposal(journal, project, parentKey, ProposalKey.make('proposal:contract-v2'), 'v2')
  return { accepted, firstPart, secondPart }
})

test('Accepting a changed contract appends a Recheck Task.back for a Done part pinned to the old version', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { accepted, firstPart } = yield* acceptChangedContractForPinnedPart(journal)
    expect(accepted.following).toContainEqual(expect.objectContaining({
      line: 'Task', key: firstPart, from: 'Done', move: 'back', input: { _tag: 'Recheck' },
    }))
    const rechecked = accepted.state.tasks.get(firstPart)?.phase
    if (rechecked?._tag !== 'ReadyToReview' || rechecked.basis._tag !== 'Recheck')
      throw new Error('Expected the pinned part to recheck')
    const criteria = rechecked.basis.changed.filter((criterion) => criterion._tag === 'Contract')
    expect(criteria.map((criterion) => criterion._tag === 'Contract' ? criterion.text : ''))
      .toEqual([...contractPromises('v2')])
    expect(rechecked.basis.removed).toEqual([])
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(accepted.state)
  })))))

test('Accepting a changed contract leaves an unstarted Sent sibling part in Sent', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { accepted, secondPart } = yield* acceptChangedContractForPinnedPart(journal)
    expect(accepted.state.tasks.get(secondPart)?.phase).toMatchObject({ _tag: 'Sent' })
    expect(accepted.following.some((event) => event.line === 'Task' && event.key === secondPart)).toBe(false)
  })))))

const secondKey = TaskKey.make('task:second')

const prepareRequestedPartDrop = (journal: Journal) => Effect.gen(function* () {
  const project = yield* projectFor(journal)
  const { key, ...draft } = draftFor(project)
  const split = (yield* ownerInput(journal, {
    read: project.read, line: 'Task', key, move: 'open',
    input: { _tag: 'Partition', ...draft, partition: plan(part('first'), part('second')) },
  })).state
  const firstDone = yield* finish(journal, split, firstKey)
  const firstDoneIn = firstDone.tasks.get(firstKey)!.changedIn
  const working = (yield* staffInput(journal, {
    line: 'Task', key: secondKey, read: firstDone.read, move: 'next', input: {},
  })).state
  const pending = (yield* staffInput(journal, {
    line: 'Task', key: secondKey, read: working.read, move: 'drop',
    input: {
      why: 'The sender has withdrawn this work.',
      found: { _tag: 'NotStarted' as const, evidence: [artifactQuote] },
    },
  })).state
  return { parentKey: key, firstDoneIn, pending }
})

test('Requesting a drop on a Working part moves the part to Requested while leaving its Split parent uncollected', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { parentKey, pending } = yield* prepareRequestedPartDrop(journal)
    expect(pending.tasks.get(parentKey)?.phase._tag).toBe('Split')
    expect(pending.tasks.get(secondKey)?.phase).toMatchObject({ _tag: 'Requested' })
  })))))

test('Observing a worker session as Ended closes its Requested part and collects the parent into Reviewing via Task.close, Split.next, and ReadyToReview.next in one transaction', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { parentKey, firstDoneIn, pending } = yield* prepareRequestedPartDrop(journal)
    const ended = yield* observeSession(journal, pending, session.key, 'Ended')
    expect(ended.following.map(({ move }) => move)).toEqual(['close', 'next', 'next'])
    expect(ended.state.tasks.get(parentKey)?.phase).toMatchObject({
      _tag: 'Reviewing', result: { results: [{ task: firstKey, doneIn: firstDoneIn }] },
    })
    expect(Result.getOrThrow(fold([ended.event, ...ended.following], pending, journalGuidance(journal).snapshot()))).toEqual(ended.state)
  })))))
