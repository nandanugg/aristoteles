import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { startChild } from '../../../actions/staff-session.ts'
import { commitProjectMove } from '../../../actions/project.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  approvedProposals, Direction, ProposalKey, Rationale, StoredEvent, TaskKey, reviewRetryLimit, settingsOf, settingsVersion, type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { applyEvent } from '../../../state/project.ts'
import { create, open, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import {
  activateTasks, artifactQuote, directionOutcome, promptDirection, reportReview, resultInput, send,
} from '../../../../src/store/task.probe.ts'
import { cliProposal, proposeSettings, settingsValue } from '../../../../src/store/proposal.probe.ts'
import { readTrace } from './driver.ts'

// A Settings proposal is the only way a setting changes, and an attempt keeps the retry limit
// it pinned when it began: the first task starts under 0, a second Settings version (2) is
// accepted while that attempt runs, its review still raises Tries, and a task that starts
// after the acceptance uses 2.

const check = 'settingsProposal'
const kinds = ['success', 'fault', 'mutant'] as const
const firstKey = TaskKey.make('task:settings-first')
const secondKey = TaskKey.make('task:settings-second')
const hiddenKey = ProposalKey.make('proposal:settings-hidden')
const traceOf = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
const phaseOf = (state: Project, key: Of<typeof TaskKey>) => state.tasks.get(key)?.phase

const begin = (journal: Journal, state: Project, key: Of<typeof TaskKey>) =>
  staffInput(journal, { read: state.read, line: 'Task', key, move: 'next', input: {} })

const taskFacts = (state: Project, key: Of<typeof TaskKey>, ruleIndex = 0) => {
  const task = state.tasks.get(key)
  if (!task) throw new Error('Missing task ' + key)
  const rules = task.direction.value.standards.flatMap((standard) => standard.rules)
  return {
    outcomes: [directionOutcome(task.direction.value),
      ...rules.map((rule, index) => ({ _tag: index === ruleIndex ? 'Breaks' as const : 'Holds' as const,
        rule, evidence: artifactQuote }))],
    findings: [],
  }
}

// A stored review carries the limit it used. A review that claims another value instead of the
// attempt's pin is the model's pin rewrite: the fold refuses it with Stale rather than moving the
// running attempt. The value claimed here is the project's current one when it differs from the
// pin, so the attempt is exactly "review reads current instead of the pin".
const pinRewrite = (state: Project, key: Of<typeof TaskKey>) => {
  const phase = phaseOf(state, key)
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('The attempt is not waiting for its review')
  const pinned = Number(reviewRetryLimit(phase))
  const current = Number(settingsOf(state).retryLimit)
  const claimed = current === pinned ? pinned + 1 : current
  const event = Schema.decodeUnknownSync(StoredEvent)({
    line: 'Task', key, from: 'Reviewing', move: 'raise',
    actor: { _tag: 'Session', key: session.key },
    number: state.read + 1, read: state.read, at: new Date().toISOString(),
    input: { _tag: 'Review', facts: taskFacts(state, key), queuedIn: phase.assignment.queuedIn,
      limit: claimed, reason: 'Tries' },
  })
  return { pinned, claimed, applied: applyEvent(state, event) }
}

const report = (journal: Journal, state: Project, key: Of<typeof TaskKey>, ruleIndex = 0) => Effect.gen(function* () {
  const phase = phaseOf(state, key)
  if (phase?._tag !== 'Working') return { state, reported: false, rewriteRefused: false }
  const line = { line: 'Task', key } as const
  const result = yield* staffInput(journal, { ...resultInput(state.read, 7, phase.attempt.number), ...line })
  const queued = yield* recordTaskCommands(journal, key, result.state.read, [])
  const assigned = yield* startChild(journal, queued.state, key, session, 'Review')
  // The attempt's pin is not the project's current value: a review that claims current is
  // refused, and the real review still uses the pin.
  const rewrite = pinRewrite(assigned.state, key)
  expect(rewrite.claimed).not.toBe(rewrite.pinned)
  expect(Result.isFailure(rewrite.applied) && rewrite.applied.failure.code).toBe('Stale')
  const reviewed = yield* reportReview(journal, assigned.state, 'Breaks', line, undefined, ruleIndex)
  return { state: reviewed.state, reported: true, rewriteRefused: true }
})

const secondRule = {
  ...promptDirection.standards[0]!.rules[0]!,
  name: 'Second rule' as typeof promptDirection.standards[0]['rules'][number]['name'],
  text: 'Use the second rule as well.' as typeof promptDirection.standards[0]['rules'][number]['text'],
}
const twoRuleDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: [{ ...promptDirection.standards[0]!, rules: [...promptDirection.standards[0]!.rules, secondRule] }],
})

test('L9: a proposal opened after activation does not erase the approved set at approvedIn', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, opened.state, promptDirection))).state
    const phase = active.phase
    if (phase._tag !== 'Active') throw new Error('Expected an active project')
    const before = approvedProposals(active, phase.approvedIn)
    expect(before).not.toBeNull()
    const key = ProposalKey.make('proposal:after-activation')
    const drafted = yield* cliProposal(journal, active, { line: 'Proposal', key, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: settingsValue(2, 5),
    } })
    // The current activation gate sees the open draft and blocks a new approval...
    expect(approvedProposals(drafted.state)).toBeNull()
    // ...but the historical set at approvedIn is unchanged and still feeds the page panel.
    expect(approvedProposals(drafted.state, phase.approvedIn)).toEqual(before)
  }))),
), 30_000)

const acceptSettingsNow = (journal: Journal, state: Project, value: ReturnType<typeof settingsValue>) =>
  Effect.gen(function* () {
    const proposed = yield* proposeSettings(journal, state, value)
    const line = { line: 'Proposal', key: proposed.key } as const
    const accepted = yield* cliProposal(journal, proposed.state, { ...line, move: 'accept', input: {} })
    return accepted.state
  })

test('B36: the retry limit is pinned per attempt and the next attempt reads the accepted settings', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, opened.state, twoRuleDirection))).state
    // The task starts its first attempt under limit 1.
    let state = yield* acceptSettingsNow(journal, active, settingsValue(1, 5))
    const sent = yield* send(journal, state.read, firstKey)
    state = (yield* begin(journal, sent.state, firstKey)).state
    let phase = phaseOf(state, firstKey)
    if (phase?._tag !== 'Working') throw new Error('Expected the first attempt')
    expect(Number(phase.attempt.retryLimit)).toBe(1)
    // One miss opens the one permitted retry as the next attempt, still pinned at 1.
    state = (yield* report(journal, state, firstKey, 0)).state
    phase = phaseOf(state, firstKey)
    if (phase?._tag !== 'Working') throw new Error('Expected the retry attempt')
    expect(Number(phase.attempt.retryLimit)).toBe(1)
    expect(Number(state.tasks.get(firstKey)?.retryCount)).toBe(1)
    // The retry attempt is already running when limit 3 is accepted.
    state = yield* acceptSettingsNow(journal, state, settingsValue(3, 5))
    expect(Number(settingsOf(state).retryLimit)).toBe(3)
    expect(Number((phaseOf(state, firstKey) as Extract<typeof phase, { _tag: 'Working' }>).attempt.retryLimit)).toBe(1)
    // The in-progress attempt keeps its pin: the second, different miss at retryCount 1 raises Tries.
    state = (yield* report(journal, state, firstKey, 1)).state
    expect(phaseOf(state, firstKey)).toMatchObject({ _tag: 'Raised', reason: 'Tries' })
    // A fresh attempt after the raise reads the accepted limit 3. The pipeline records the
    // cause it assessed, then tries again.
    state = (yield* staffInput(journal, { read: state.read, line: 'Task', key: firstKey,
      move: 'assess', input: { missed: 'Staff', why: Rationale.make('The staff missed the rule.') } })).state
    state = (yield* staffInput(journal, { read: state.read, line: 'Task', key: firstKey,
      move: 'tryAgain', input: {} })).state
    state = (yield* begin(journal, state, firstKey)).state
    phase = phaseOf(state, firstKey)
    if (phase?._tag !== 'Working') throw new Error('Expected the fresh attempt')
    expect(Number(phase.attempt.retryLimit)).toBe(3)
    state = (yield* report(journal, state, firstKey, 0)).state
    phase = phaseOf(state, firstKey)
    if (phase?._tag !== 'Working') throw new Error('Expected the next retry attempt')
    expect(Number(phase.attempt.retryLimit)).toBe(3)
    expect(Number(state.tasks.get(firstKey)?.retryCount)).toBe(1)
  }))),
), 30_000)

for (const kind of kinds) test('settings proposal witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, opened.state, promptDirection))).state
    const sentFirst = yield* send(journal, active.read, firstKey)
    let state = (yield* send(journal, sentFirst.state.read, secondKey)).state
    const trace = traceOf(kind)
    let acceptedKey: Of<typeof ProposalKey> | undefined
    let hiddenOpened = false
    let refusedHidden = false
    let acceptedTwo = false
    let firstPin: number | undefined
    let secondPin: number | undefined
    let firstRaised = false
    let secondReturned = false
    let rewritesRefused = 0
    for (const step of trace.states.slice(1)) {
      if (!step.action) continue
      switch (step.action) {
        case 'propose': {
          const proposed = yield* proposeSettings(journal, state, settingsValue(0, 5))
          expect(proposed.state.proposals.get(proposed.key)?.phase._tag).toBe('WaitingForOwner')
          // A reviewed proposal alone changes nothing.
          expect(Number(settingsOf(proposed.state).retryLimit)).toBe(1)
          acceptedKey = proposed.key
          state = proposed.state
          break
        }
        case 'accept': {
          if (acceptedKey === undefined) throw new Error('Accept without a proposal')
          const line = { line: 'Proposal', key: acceptedKey } as const
          const accepted = yield* cliProposal(journal, state, { ...line, move: 'accept', input: {} })
          expect(settingsOf(accepted.state)).toMatchObject({ retryLimit: 0 })
          acceptedKey = undefined
          state = accepted.state
          break
        }
        case 'startFirst':
        case 'startSecond': {
          const key = step.action === 'startFirst' ? firstKey : secondKey
          if (phaseOf(state, key)?._tag !== 'Sent') break
          const began = yield* begin(journal, state, key)
          const phase = began.state.tasks.get(key)?.phase
          if (phase?._tag !== 'Working') throw new Error('The attempt did not start')
          const pin = Number(phase.attempt.retryLimit)
          expect(pin).toBe(Number(settingsOf(began.state).retryLimit))
          if (key === firstKey) firstPin = pin
          else secondPin = pin
          state = began.state
          break
        }
        case 'acceptWhileRunning': {
          if (acceptedTwo || firstPin !== 0) break
          const proposed = yield* proposeSettings(journal, state, settingsValue(2, 5))
          const line = { line: 'Proposal', key: proposed.key } as const
          const accepted = yield* cliProposal(journal, proposed.state, { ...line, move: 'accept', input: {} })
          // The running attempt keeps the value it started under.
          const running = accepted.state.tasks.get(firstKey)?.phase
          if (running?._tag !== 'Working') throw new Error('The first attempt stopped running')
          expect(Number(running.attempt.retryLimit)).toBe(firstPin)
          expect(Number(settingsOf(accepted.state).retryLimit)).toBe(2)
          acceptedTwo = true
          state = accepted.state
          break
        }
        case 'reportFirst': {
          const reported = yield* report(journal, state, firstKey)
          state = reported.state
          if (reported.rewriteRefused) rewritesRefused += 1
          if (!reported.reported) break
          if (firstPin === 0) {
            const phase = phaseOf(state, firstKey)
            expect(phase).toMatchObject({ _tag: 'Raised', reason: 'Tries' })
            firstRaised = true
          }
          break
        }
        case 'reportSecond': {
          const reported = yield* report(journal, state, secondKey)
          state = reported.state
          if (reported.rewriteRefused) rewritesRefused += 1
          if (!reported.reported) break
          const phase = phaseOf(state, secondKey)
          if (secondPin === 2 && phase?._tag === 'Working') {
            expect(Number(state.tasks.get(secondKey)?.retryCount)).toBe(1)
            secondReturned = true
          }
          break
        }
        case 'rewritePinned': {
          // The running attempt is not yet at its review, so the rewrite's real seam (the stored
          // review's claimed limit) is attempted by report() when the task reaches Reviewing.
          break
        }
        case 'changeHidden': {
          if (!hiddenOpened) {
            const line = { line: 'Proposal', key: hiddenKey } as const
            const drafted = yield* cliProposal(journal, state, { ...line, move: 'open', input: {
              subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: settingsValue(3, 5),
            } })
            state = drafted.state
            hiddenOpened = true
          }
          const line = { line: 'Proposal', key: hiddenKey } as const
          // An unsubmitted draft cannot be accepted...
          const acceptedDraft = yield* Effect.result(cliProposal(journal, state, { ...line, move: 'accept', input: {} }))
          expect(Result.isFailure(acceptedDraft) && acceptedDraft.failure.code).toBe('WrongMove')
          // ...and a proposal that is not accepted cannot be applied to the project directly.
          const applied = yield* Effect.result(commitProjectMove(journal, { _tag: 'Human' }, state.read, () =>
            Result.succeed({ line: 'Project' as const, from: 'Active' as const, move: 'apply' as const,
              input: { proposal: hiddenKey } })))
          expect(Result.isFailure(applied) && applied.failure.code).toBe('Stale')
          refusedHidden = true
          break
        }
        default: throw new Error('Unexpected witness action: ' + step.action)
      }
    }
    if (kind === 'success') {
      expect({ firstPin, secondPin, firstRaised, secondReturned, acceptedTwo, refusedHidden, rewritesRefused })
        .toEqual({ firstPin: 0, secondPin: 2, firstRaised: true, secondReturned: true, acceptedTwo: true,
          refusedHidden: true, rewritesRefused: 2 })
      expect(Number(settingsOf(state).retryLimit)).toBe(2)
    }
    if (kind === 'fault') {
      expect(firstPin).toBe(0)
      expect(firstRaised).toBe(true)
      expect(acceptedTwo).toBe(true)
      expect(refusedHidden).toBe(true)
      expect(rewritesRefused).toBe(1)
    }
    if (kind === 'mutant') {
      // The hidden change, the direct project apply and the rewritten pin are the mutant's; the
      // real guards refuse all three, and no settings version is written.
      expect(refusedHidden).toBe(true)
      expect(rewritesRefused).toBe(1)
      expect(settingsVersion(state)).toBeUndefined()
      expect(firstRaised).toBe(false)
    }
    // A setting is never away from the built-in default without an accepted proposal.
    const settings = settingsVersion(state)
    if (settings) {
      const accepted = [...state.proposals.values()].find(({ phase }) =>
        phase._tag === 'Accepted' && phase.version.acceptedIn === settings.acceptedIn)
      expect(accepted?.phase).toMatchObject({ _tag: 'Accepted', version: settings })
    }
  }))),
), 30_000)
