import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result } from 'effect'
import { startChild } from '../../../actions/staff-session.ts'
import { commitProjectMove } from '../../../actions/project.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  ProposalKey, TaskKey, settingsOf, type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { create, open, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import {
  activateTasks, promptDirection, reportReview, resultInput, send,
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

const report = (journal: Journal, state: Project, key: Of<typeof TaskKey>) => Effect.gen(function* () {
  const phase = phaseOf(state, key)
  if (phase?._tag !== 'Working') return { state, reported: false }
  const line = { line: 'Task', key } as const
  const result = yield* staffInput(journal, { ...resultInput(state.read, 7, phase.attempt.number), ...line })
  const queued = yield* recordTaskCommands(journal, key, result.state.read, [])
  const assigned = yield* startChild(journal, queued.state, key, session, 'Review')
  const reviewed = yield* reportReview(journal, assigned.state, 'Breaks', line)
  return { state: reviewed.state, reported: true }
})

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
          if (!reported.reported) break
          const phase = phaseOf(state, secondKey)
          if (secondPin === 2 && phase?._tag === 'Working') {
            expect(Number(state.tasks.get(secondKey)?.retryCount)).toBe(1)
            secondReturned = true
          }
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
      expect({ firstPin, secondPin, firstRaised, secondReturned, acceptedTwo, refusedHidden })
        .toEqual({ firstPin: 0, secondPin: 2, firstRaised: true, secondReturned: true, acceptedTwo: true,
          refusedHidden: true })
      expect(Number(settingsOf(state).retryLimit)).toBe(2)
    }
    if (kind === 'fault') {
      expect(firstPin).toBe(0)
      expect(firstRaised).toBe(true)
      expect(acceptedTwo).toBe(true)
      expect(refusedHidden).toBe(true)
    }
    if (kind === 'mutant') {
      // The hidden change, the direct project apply and the rewritten pin are the mutant's; the
      // real guards refuse all three, and no settings version is written.
      expect(refusedHidden).toBe(true)
      expect(state.settings._tag).toBe('None')
      expect(firstRaised).toBe(false)
    }
    // A setting is never away from the built-in default without an accepted proposal.
    const settings = state.settings
    if (settings._tag === 'Version') {
      const accepted = [...state.proposals.values()].find(({ phase }) =>
        phase._tag === 'Accepted' && phase.version.acceptedIn === settings.version.acceptedIn)
      expect(accepted?.phase).toMatchObject({ _tag: 'Accepted', version: settings.version })
    }
  }))),
), 30_000)
