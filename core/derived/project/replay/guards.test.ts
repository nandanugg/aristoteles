import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { Effect, Result, Schema } from 'effect'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { cliProposal, direction, evidence } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, promptDirection, reviewAs, taskKey, toWorking } from '../../../../src/store/task.probe.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { runTaskCommands, type TaskCommands } from '../../../effects/project-commands.ts'
import {
  CommandOutcome, CommandOutput, Direction, ProposalKey, Rationale, ReadPosition, TaskKey, fixDuty, taskCommandRules,
  taskPromptCriteria, taskReviewCriteria, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'

const line = (key: typeof TaskKey.Type) => ({ line: 'Task', key } as const)
const proposalLine = { line: 'Proposal', key: ProposalKey.make('proposal:fix') } as const
const byPipeline = { _tag: 'Staff', session } as const
const why = Rationale.make('The review evidence identifies the cause.')
const quote = (file: string) => ({ source: { _tag: 'None' as const }, observed: { _tag: 'Quote', file, lines: { first: 1, last: 1 }, text: '7' } }) as const
const part = (key: typeof TaskKey.Type) => ({
  task: key, name: key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', stage: 'Write',
  reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, order: { _tag: 'Independent' } as const, why: 'This part fits one attempt.',
})
const plan = (key: typeof TaskKey.Type) => ({
  why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.', parts: [part(key)],
})
const facts = (project: Project, key: typeof TaskKey.Type, file: string) => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(key)!).map((criterion) =>
    criterion._tag === 'Rule' ? { _tag: 'Holds', criterion, evidence: quote(file) }
      : { _tag: 'Holds', criterion, evidence: quote(file) }),
  findings: [],
})
const review = (journal: Journal, project: Project, key: typeof TaskKey.Type, value: unknown) =>
  submit(journal, { ...line(key), read: project.read, move: 'review', input: { facts: value } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, line(key))) }),
  )
const report = (journal: Journal, state: Project, key: typeof TaskKey.Type, files: readonly { path: string }[]) =>
  staffInput(journal, { ...line(key), read: state.read, move: 'next', input: {
    attempt: 1, answer: 'Checked result', files: files.map(({ path }) => ({
      path, image: { _tag: 'Present', contents: '7\n8' }, changed: [{ first: 1, last: 1 }],
    })),
  } })
const openChain = (journal: Journal, value: Direction, keys: readonly typeof TaskKey.Type[]) => Effect.gen(function* () {
  const active = (yield* startWork(journal, yield* activateTasks(journal, (yield* create(journal)).state, value))).state
  const { key, ...draft } = draftFor(active)
  let state = (yield* ownerInput(journal, { ...line(key), read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition', partition: plan(keys[0]!),
  } })).state
  for (const [index, task] of keys.entries()) {
    const next = keys[index + 1]
    if (next) state = (yield* staffInput(journal, { ...line(task), read: state.read, move: 'split', input: plan(next) })).state
  }
  return { root: key, state }
})
const finishPart = (journal: Journal, state: Project, key: typeof TaskKey.Type, file: string) => Effect.gen(function* () {
  const working = (yield* staffInput(journal, { ...line(key), read: state.read, move: 'next', input: {} })).state
  const reported = (yield* report(journal, working, key, [{ path: file }])).state
  const ready = (yield* recordTaskCommands(journal, key, reported.read, [])).state
  const reviewer = yield* startChild(journal, ready, key, session, 'Review')
  return yield* review(journal, reviewer.state, key, facts(reviewer.state, key, file))
})

test('a working report with no files is admitted and leaves its prompt criterion to the review', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal, promptDirection)).state
    expect(taskPromptCriteria(working, working.tasks.get(taskKey)!).length).toBeGreaterThan(0)
    const reported = yield* report(journal, working, taskKey, [])
    // B12: files may be omitted; a prompt criterion needs a quote from a reported image or a
    // captured observation, which the review checks rather than the report guard.
    expect(reported.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'ReadyToReview', result: { _tag: 'Attempt', files: [] },
    })
  })))))

test('a working report with no files is allowed when only a command rule is pinned', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const t2 = TaskKey.make('task:t2')
    const t3 = TaskKey.make('task:t3')
    const chain = yield* openChain(journal, direction, [t2, t3])
    const working = (yield* staffInput(journal, { ...line(t3), read: chain.state.read, move: 'next', input: {} })).state
    expect(taskPromptCriteria(working, working.tasks.get(t3)!)).toEqual([])
    expect(taskCommandRules(working, working.tasks.get(t3)!)).toHaveLength(1)
    const reported = yield* report(journal, working, t3, [])
    expect(reported.state.tasks.get(t3)?.phase._tag).toBe('ReadyToReview')
    expect(reported.state.tasks.get(t3)?.phase).toMatchObject({
      result: { _tag: 'Attempt', files: [] },
    })
  })))))

// B15: a parent observes its own tier's command rules at ReadyToReview like a leaf. The
// collected whole does not enter the review until that observation is appended.
test('a depth-3 parent collects under an Everywhere command rule and observes it before its review', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const t2 = TaskKey.make('task:t2')
    const t3 = TaskKey.make('task:t3')
    const t4 = TaskKey.make('task:t4')
    const chain = yield* openChain(journal, direction, [t2, t3, t4])
    const working = (yield* staffInput(journal, { ...line(t4), read: chain.state.read, move: 'next', input: {} })).state
    const reported = (yield* report(journal, working, t4, [])).state
    const rule = taskCommandRules(reported, reported.tasks.get(t4)!)[0]
    if (!rule) throw new Error('Expected the depth-4 command rule')
    const outcome = Schema.decodeUnknownSync(CommandOutcome)({ _tag: 'Holds', criterion: rule,
      evidence: { source: { _tag: 'None' }, observed: {
        _tag: 'CommandOutput', command: rule.verification, exit: 0, stdout: 'ok', stderr: '',
      } },
    })
    const queued = (yield* recordTaskCommands(journal, t4, reported.read, [outcome])).state
    const reviewer = yield* startChild(journal, queued, t4, session, 'Review')
    const completed = yield* review(journal, reviewer.state, t4, { outcomes: [], findings: [] })
    expect(completed.state.tasks.get(t4)?.phase._tag).toBe('Done')
    // The collection lands; the parent waits for its own command observation.
    expect(completed.following.map(({ line: eventLine, from, move }) => [eventLine, from, move])).toEqual([
      ['Task', 'Split', 'next'],
    ])
    const parent = completed.state.tasks.get(t3)
    expect(parent?.phase._tag).toBe('ReadyToReview')
    const parentRule = taskCommandRules(completed.state, parent!)
    expect(parentRule).toHaveLength(1)
    const commands: TaskCommands = {
      files: () => Effect.void,
      read: () => Effect.succeed({ _tag: 'NotStarted' }),
      reserve: () => Effect.succeed({ _tag: 'Reserved', release: Effect.void }),
      save: () => Effect.void,
      run: (command) => Effect.succeed(Schema.decodeUnknownSync(CommandOutput)({
        _tag: 'CommandOutput', command, exit: 0, stdout: 'ok', stderr: '',
      })),
    }
    const observed = (yield* runTaskCommands(journal, t3, commands)).state
    expect(observed.tasks.get(t3)?.phase).toMatchObject({
      _tag: 'Reviewing', outcomes: [{ _tag: 'Holds', criterion: parentRule[0] }],
    })
    expect(taskPromptCriteria(observed, observed.tasks.get(t3)!)).toEqual([])
    const parentReviewer = yield* startChild(journal, observed, t3, session, 'Review')
    const parentDone = yield* review(journal, parentReviewer.state, t3, { outcomes: [], findings: [] })
    expect(parentDone.state.tasks.get(t3)?.phase._tag).toBe('Done')
  })))))

// B15: a parent with no command criterion at its tier has no observation to cite, so a
// part's older capture never proves its break.
test('a parent with no command criterion cannot reuse a part’s capture', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const t2 = TaskKey.make('task:t2-command')
    const t3 = TaskKey.make('task:t3-command')
    const chain = yield* openChain(journal, direction, [t2, t3])
    // The deepest part has only a command rule, so its own review captures that output.
    const working = (yield* staffInput(journal, { ...line(t3), read: chain.state.read, move: 'next', input: {} })).state
    const reported = (yield* report(journal, working, t3, [])).state
    const rule = taskCommandRules(reported, reported.tasks.get(t3)!)[0]!
    const outcome = Schema.decodeUnknownSync(CommandOutcome)({ _tag: 'Holds', criterion: rule,
      evidence: { source: { _tag: 'None' }, observed: {
        _tag: 'CommandOutput', command: rule.verification, exit: 0, stdout: 'ok', stderr: '',
      } },
    })
    const queued = (yield* recordTaskCommands(journal, t3, reported.read, [outcome])).state
    const leafReviewer = yield* startChild(journal, queued, t3, session, 'Review')
    const leafDone = (yield* review(journal, leafReviewer.state, t3, { outcomes: [], findings: [] })).state
    expect(leafDone.tasks.get(t3)?.phase._tag).toBe('Done')
    const named = { ...outcome.evidence, source: { _tag: 'Part', task: t3, doneIn: leafDone.tasks.get(t3)!.changedIn } }
    // The depth-2 parent verifies its standard, not the leaf's command rule.
    const parent = leafDone.tasks.get(t2)!
    expect(parent.phase._tag).toBe('Reviewing')
    expect(taskCommandRules(leafDone, parent)).toEqual([])
    const parentReviewer = yield* startChild(journal, leafDone, t2, session, 'Review')
    const refused = yield* Effect.result(review(journal, parentReviewer.state, t2, {
      outcomes: taskPromptCriteria(parentReviewer.state, parent).map((criterion) => ({
        _tag: 'Breaks' as const, ...(criterion._tag === 'Rule' ? { criterion } : { criterion }), evidence: named,
      })),
      findings: [],
    }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(parentReviewer.state.read)).toEqual([])
  })))))

test('a parent guidance fix reaches ReadyToReview and a breaking review returns the cited leaf to Sent', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const piece = TaskKey.make('task:piece')
    const chain = yield* openChain(journal, promptDirection, [piece])
    const pieceDone = yield* finishPart(journal, chain.state, piece, 'piece.txt')
    const parentReviewing = pieceDone.state.tasks.get(chain.root)
    if (parentReviewing?.phase._tag !== 'Reviewing') throw new Error('Expected the parent review')

    const pinned = parentReviewing.direction.value
    const findingReviewer = yield* startChild(journal, pieceDone.state, chain.root, session, 'Review')
    const reported = yield* review(journal, findingReviewer.state, chain.root, {
      outcomes: [{ _tag: 'Holds', criterion: { _tag: 'Direction', name: pinned.name, brief: pinned.brief },
        evidence: quote('piece.txt') }],
      findings: [{ text: Rationale.make('The direction does not cover this result.'), evidence: quote('piece.txt') }],
    })
    const raised = reported.state.tasks.get(chain.root)
    expect(raised?.phase).toMatchObject({ _tag: 'Raised', cause: { _tag: 'Work', reason: 'NoRule' }, retained: { _tag: 'Retained',
      result: { _tag: 'CollectedResults' } } })
    if (raised?.phase._tag !== 'Raised') throw new Error('Expected the parent finding raise')
    expect(fixDuty(reported.state, raised)).toBe('Assess')
    const assessed = (yield* staffInput(journal, { ...line(chain.root), read: reported.state.read,
      move: 'assess', input: { missed: 'Guidance', why },
    })).state
    expect(fixDuty(assessed, assessed.tasks.get(chain.root)!)).toBe('DraftFix')

    const acceptedDirection = Schema.decodeUnknownSync(Direction)({ ...promptDirection,
      standards: promptDirection.standards.map((standard) => ({ ...standard,
        rules: standard.rules.map((rule) => ({ ...rule, brief: 'Use a clearer parent result.' })),
      })),
    })
    const submitted = (yield* cliProposal(journal, assessed, { ...proposalLine, move: 'submit', input: {
      subject: { _tag: 'Fix', task: chain.root }, risk: { _tag: 'Risky', why: 'It changes the direction beyond a scoped addition.' }, value: acceptedDirection,
    } }, byPipeline)).state
    const draft = submitted.proposals.get(proposalLine.key)
    if (!draft) throw new Error('Expected the fix proposal')
    const assigned = (yield* assignProposalReview(journal, draft, session, submitted.read)).state
    const reviewed = (yield* cliProposal(journal, assigned, { ...proposalLine, move: 'review',
      input: { facts: evidence('Holds', 'Direction', { _tag: 'Risky', why: Rationale.make('It changes the direction beyond a scoped addition.') }) },
    }, { _tag: 'Review', session, ...proposalLine, queuedIn: draft.changedIn })).state
    const accepted = yield* ownerInput(journal, { ...proposalLine, read: reviewed.read, move: 'accept', input: {} })
    expect(accepted.following.map(({ line: eventLine, from, move }) => [eventLine, from, move])).toEqual([
      ['Task', 'Raised', 'applyFix'], ['Task', 'Done', 'back'], ['Task', 'ReadyToReview', 'next'],
      ['Task', 'ReadyToReview', 'recheck'],
    ])
    // The accepted rule reopens the Done part; the fixed parent waits in Split and collects again.
    expect(accepted.state.tasks.get(chain.root)?.phase._tag).toBe('Split')
    expect(accepted.state.tasks.get(piece)?.phase).toMatchObject({ _tag: 'Reviewing', basis: { _tag: 'Recheck' } })
    const fixed = accepted.state.tasks.get(chain.root)?.direction
    expect(fixed?.value).toEqual(acceptedDirection)
    const truncated = fold([accepted.event, accepted.following[0]!], reviewed, journalGuidance(journal).snapshot())
    expect(truncated).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })

    const pieceReviewer = yield* startChild(journal, accepted.state, piece, session, 'Review')
    const pieceRechecked = yield* review(journal, pieceReviewer.state, piece, facts(pieceReviewer.state, piece, 'piece.txt'))
    expect(pieceRechecked.state.tasks.get(piece)?.phase._tag).toBe('Done')
    expect(pieceRechecked.state.tasks.get(chain.root)?.phase._tag).toBe('Reviewing')

    const parentReviewer = yield* startChild(journal, pieceRechecked.state, chain.root, session, 'Review')
    const criterion = fixed!.value
    const returned = yield* review(journal, parentReviewer.state, chain.root, {
      outcomes: [{ _tag: 'Breaks', criterion: { _tag: 'Direction', name: criterion.name, brief: criterion.brief },
        evidence: quote('piece.txt') }],
      findings: [],
    })
    expect(returned.state.tasks.get(chain.root)?.phase._tag).toBe('Split')
    const resumed = returned.state.tasks.get(piece)
    expect(resumed?.phase).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'Review' } })
    expect(resumed?.direction).toEqual(fixed)
    expect(Number(resumed?.retryCount)).toBe(0)
    if (resumed?.phase._tag !== 'Sent') throw new Error('Expected the cited leaf to join the queue')
    expect(resumed.phase.feedback).toMatchObject({ _tag: 'Review',
      breaks: [{ _tag: 'Breaks', criterion: { _tag: 'Direction', name: criterion.name, brief: criterion.brief } }],
    })
    const replay = Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))
    expect(replay).toEqual(returned.state)
  })))))

// Raise a task with a finding that its guidance is wrong, then assess a guidance fix.
const guidanceRaised = (journal: Journal, state: Project, key: typeof TaskKey.Type, file: string) =>
  Effect.gen(function* () {
    const reviewer = yield* startChild(journal, state, key, session, 'Review')
    const reported = yield* review(journal, reviewer.state, key, {
      ...facts(reviewer.state, key, file),
      findings: [{ text: Rationale.make('The guidance does not fit the result.'), evidence: quote(file) }],
    })
    return (yield* staffInput(journal, {
      ...line(key), read: reported.state.read, move: 'assess',
      input: { missed: 'Guidance', why: Rationale.make('Correct the guidance where it belongs.') },
    })).state
  })
const submitFix = (journal: Journal, state: Project, key: typeof TaskKey.Type, value: unknown) =>
  cliProposal(journal, state, {
    ...proposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: key }, risk: { _tag: 'Risky', why: 'It changes the direction beyond a scoped addition.' }, value },
  }, byPipeline)

test('the whole rewrites the direction text and its standard', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const piece = TaskKey.make('task:tier-piece')
    const chain = yield* openChain(journal, promptDirection, [piece])
    const done = yield* finishPart(journal, chain.state, piece, 'piece.txt')
    const whole = yield* guidanceRaised(journal, done.state, chain.root, 'piece.txt')
    const before = whole.tasks.get(chain.root)!.direction.value
    const rewritten = { ...before, brief: 'State the whole result’s purpose.',
      standards: before.standards.map((standard) => ({ ...standard, brief: 'Check agreement between the parts.' })) }
    const wholeFix = yield* submitFix(journal, whole, chain.root, rewritten)
    expect(wholeFix.state.proposals.get(proposalLine.key)?.phase._tag).toBe('Reviewing')
  })))))

test('a segment parent changes one standard’s text', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const t2 = TaskKey.make('task:tier-segment')
    const t3 = TaskKey.make('task:tier-leaf')
    const branch = yield* openChain(journal, promptDirection, [t2, t3])
    const leafDone = yield* finishPart(journal, branch.state, t3, 'leaf.txt')
    const segment = yield* guidanceRaised(journal, leafDone.state, t2, 'leaf.txt')
    const before = segment.tasks.get(t2)!.direction.value
    const standardOnly = { ...before,
      standards: before.standards.map((standard) => ({ ...standard, brief: 'Check the segment across its parts.' })) }
    const segmentFix = yield* submitFix(journal, segment, t2, standardOnly)
    expect(segmentFix.state.proposals.get(proposalLine.key)?.phase._tag).toBe('Reviewing')
  })))))

test('a leaf cannot rewrite the direction text or a standard instead of one rule', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal, promptDirection)).state
    const reported = (yield* report(journal, working, taskKey, [{ path: 'output' }])).state
    const queued = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
    const raised = yield* guidanceRaised(journal, queued, taskKey, 'output')
    const before = raised.tasks.get(taskKey)!.direction.value
    const rewritten = { ...before, brief: 'A different direction text.' }
    const refused = yield* Effect.result(submitFix(journal, raised, taskKey, rewritten))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    const standard = { ...before, standards: before.standards.map((entry) => ({ ...entry, brief: 'A different standard.' })) }
    const alsoRefused = yield* Effect.result(submitFix(journal, raised, taskKey, standard))
    expect(alsoRefused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
  })))))
