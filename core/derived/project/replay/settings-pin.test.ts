import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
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
import { readTrace, record } from './driver.ts'
import type { Plain } from './itf.probe.ts'

// `settingsPin`: the review reads the retry limit its attempt pinned when it began; its
// mutant reads the project's current setting. `settingsPinHold`: a newer acceptance never
// moves the running attempt's pin; its mutant lets the acceptance rewrite that pin. Both
// good paths start an attempt under 0, accept Settings 2 while it runs, review it under 0,
// then start a later attempt under 2. The accepted-only claim is `settingsProposal`.

const kinds = ['success', 'fault', 'mutant'] as const
type Kind = (typeof kinds)[number]
const readCheck = 'settingsPin'
const holdCheck = 'settingsPinHold'
const firstKey = TaskKey.make('task:settings-first')
const secondKey = TaskKey.make('task:settings-second')

const traceOf = (check: string, kind: Kind) =>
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

const modelUnit = (state: Readonly<Record<string, Plain>>) => {
  const unit = state.first
  if (typeof unit !== 'object' || unit === null || Array.isArray(unit) || unit instanceof Map)
    return { tag: String(unit), value: undefined as Plain | undefined }
  const variant = unit as Readonly<Record<string, Plain>>
  return { tag: String(variant.tag), value: variant.value }
}
const modelReview = (state: Readonly<Record<string, Plain>>) => {
  const { tag, value } = modelUnit(state)
  if (tag !== 'Reviewed' || value === undefined) return undefined
  const review = record(value)
  return { pinned: String(review.pinned), used: String(review.used) }
}
const modelRunningPin = (state: Readonly<Record<string, Plain>>) => {
  const { tag, value } = modelUnit(state)
  return tag === 'Running' && value !== undefined ? String(value) : undefined
}

const replay = (check: string, kind: Kind) => withJournal((path) =>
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
    const trace = traceOf(check, kind)
    let firstPin: number | undefined
    let secondPin: number | undefined
    let firstRaised = false
    let secondReturned = false
    let acceptedTwo = false
    let modelReadCurrent = false
    let modelRewrote = false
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
          expect(pin).toBe(Number(settingsOf(began.state, journalGuidance(journal).snapshot()).retryLimit))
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
          // The acceptance changes the project setting and leaves the running pin at 0.
          expect(Number(running.attempt.retryLimit)).toBe(firstPin)
          expect(Number(settingsOf(accepted.state, journalGuidance(journal).snapshot()).retryLimit)).toBe(2)
          acceptedTwo = true
          state = accepted.state
          break
        }
        case 'rewritePinned': {
          // The hold mutant's acceptance writes 2 into the running attempt; production
          // refuses that write and keeps the attempt on its pinned 0.
          expect(modelRunningPin(step.state)).toBe('Two')
          const running = phaseOf(state, firstKey)
          if (running?._tag !== 'Working') throw new Error('The first attempt stopped running')
          expect(Number(running.attempt.retryLimit)).toBe(0)
          modelRewrote = true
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
          const review = modelReview(step.state)
          if (review?.pinned === 'Zero' && review.used === 'Two') modelReadCurrent = true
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
        default: throw new Error('Unexpected pin witness action: ' + step.action)
      }
    }
    return {
      firstPin, secondPin, firstRaised, secondReturned, acceptedTwo, modelReadCurrent,
      modelRewrote, setting: Number(settingsOf(state, journalGuidance(journal).snapshot()).retryLimit),
    }
  })))
)

for (const kind of kinds) test('settings pin read witness — ' + kind, async () => {
  const seen = await replay(readCheck, kind)
  if (kind === 'success') {
    expect(seen).toMatchObject({
      firstPin: 0, secondPin: 2, firstRaised: true, secondReturned: true, acceptedTwo: true,
      modelReadCurrent: false, modelRewrote: false, setting: 2,
    })
  }
  if (kind === 'fault') {
    expect(seen).toMatchObject({
      firstPin: 0, firstRaised: true, acceptedTwo: true, modelReadCurrent: false, setting: 2,
    })
  }
  if (kind === 'mutant') {
    // The model reads the current two; production still raises under the pinned zero.
    expect(seen).toMatchObject({
      firstPin: 0, firstRaised: true, acceptedTwo: true, modelReadCurrent: true, setting: 2,
    })
  }
})

for (const kind of kinds) test('settings pin hold witness — ' + kind, async () => {
  const seen = await replay(holdCheck, kind)
  if (kind === 'success') {
    expect(seen).toMatchObject({
      firstPin: 0, secondPin: 2, firstRaised: true, secondReturned: true, acceptedTwo: true,
      modelRewrote: false, setting: 2,
    })
  }
  if (kind === 'fault') {
    // The acceptance ran while the first attempt worked; its pin stayed at zero.
    expect(seen).toMatchObject({
      firstPin: 0, firstRaised: true, acceptedTwo: true, modelRewrote: false, setting: 2,
    })
  }
  if (kind === 'mutant') {
    // The model lets the acceptance rewrite the running pin; production refuses it.
    expect(seen).toMatchObject({
      firstPin: 0, acceptedTwo: true, modelRewrote: true, setting: 2,
    })
    expect(seen.firstRaised).toBe(false)
  }
})
