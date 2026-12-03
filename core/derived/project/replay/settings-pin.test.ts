import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect } from 'effect'
import { startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { TaskKey, settingsOf, type Of, type Project } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { create, open, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import {
  activateTasks, promptDirection, reportReview, resultInput, send,
} from '../../../../src/store/task.probe.ts'
import { cliProposal, proposeSettings, settingsValue } from '../../../../src/store/proposal.probe.ts'
import { readTrace } from './driver.ts'

// An attempt keeps the retry limit it pinned when it began: the first task starts under 0,
// a second Settings version (2) is accepted while that attempt runs, its review still raises
// Tries, and a task that starts after the acceptance uses 2. The accepted-only claim is its
// own check (`settingsProposal`).

const check = 'settingsPin'
const kinds = ['success', 'fault', 'mutant'] as const
const firstKey = TaskKey.make('task:settings-first')
const secondKey = TaskKey.make('task:settings-second')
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

for (const kind of kinds) test('settings pin witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, opened.state, promptDirection))).state
    const configured = yield* proposeSettings(journal, active, settingsValue(0))
    const zero = (yield* cliProposal(journal, configured.state, {
      line: 'Proposal', key: configured.key, move: 'accept', input: {},
    })).state
    const sentFirst = yield* send(journal, zero.read, firstKey)
    let state = (yield* send(journal, sentFirst.state.read, secondKey)).state
    const trace = traceOf(kind)
    let firstPin: number | undefined
    let secondPin: number | undefined
    let firstRaised = false
    let secondReturned = false
    let acceptedTwo = false
    for (const step of trace.states.slice(1)) {
      if (!step.action) continue
      switch (step.action) {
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
          const proposed = yield* proposeSettings(journal, state, settingsValue(2))
          const accepted = yield* cliProposal(journal, proposed.state, {
            line: 'Proposal', key: proposed.key, move: 'accept', input: {},
          })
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
          const phase = phaseOf(state, firstKey)
          if (phase?._tag === 'Raised') {
            expect(phase.cause._tag === 'Work' && phase.cause.reason).toBe('Tries')
            firstRaised = true
          }
          break
        }
        case 'reportSecond': {
          const reported = yield* report(journal, state, secondKey)
          state = reported.state
          if (!reported.reported) break
          const phase = phaseOf(state, secondKey)
          if (phase?._tag === 'Working') {
            expect(Number(state.tasks.get(secondKey)?.retryCount)).toBe(1)
            secondReturned = secondPin === 2
          }
          break
        }
        case 'rewritePinned': {
          // The acceptance never rewrites the running attempt's pinned limit.
          const phase = phaseOf(state, firstKey)
          if (phase?._tag === 'Working') expect(Number(phase.attempt.retryLimit)).toBe(0)
          break
        }
        default: throw new Error('Unexpected pin witness action: ' + step.action)
      }
    }
    if (kind === 'success') {
      expect({ firstPin, secondPin, firstRaised, secondReturned, acceptedTwo })
        .toEqual({ firstPin: 0, secondPin: 2, firstRaised: true, secondReturned: true, acceptedTwo: true })
    }
    if (kind === 'fault') {
      expect(firstPin).toBe(0)
      expect(firstRaised).toBe(true)
      expect(acceptedTwo).toBe(true)
    }
    if (kind === 'mutant') {
      // The model lets the review read the current value; production still uses the pin
      // and raises Tries under the pinned zero.
      expect(firstRaised).toBe(true)
      expect(Number(settingsOf(state).retryLimit)).toBe(2)
    }
  }))),
), 30_000)
