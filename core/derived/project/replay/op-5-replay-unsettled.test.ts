import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Schema } from 'effect'
import { projectTaskWords } from '../../../../adapters/words/project.ts'
import {
  create, open, ownerInput, session, staffInput, startSession, withJournal,
} from '../../../../src/store/project.probe.ts'
import { direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import {
  activateTasks, artifactQuote, draftFor, taskKey, toWorking,
} from '../../../../src/store/task.probe.ts'
import { observeSession, readOpenProject } from '../../../actions/staff-session.ts'
import {
  Direction, PartOrder, StaffSessionKey, TaskKey, staffedIn, observationWaits,
  taskAdmission, unsettledAttempt, type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { readTrace, record } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'
import { picked } from './itf.probe.ts'

const part = (key: string, order: Of<typeof PartOrder> = { _tag: 'Independent' }) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'First',
  order, why: 'This part fits one attempt.',
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'Separate the work by purpose.', reviewFit: 'The handoff can be reviewed in one pass.', parts,
})
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], ...stagesAndRelations(direction, ['First', 'Second', 'Third'].map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  return (yield* startWork(journal, yield* activateTasks(journal, opened.state, selected))).state
})
const openParent = (journal: Journal, project: Project, partition: ReturnType<typeof plan>) => Effect.gen(function* () {
  const { key, ...draft } = draftFor(project)
  return (yield* ownerInput(journal, {
    line: 'Task', key, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
})
const live = (project: Project, key = session.key) => {
  const found = project.sessions.get(key)
  if (found?._tag !== 'Live') throw new Error('Expected a live session')
  return found
}
const pickup = (journal: Journal, project: Project, key: Of<typeof TaskKey>, actor = session) =>
  staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} }, actor)
const finding = (tag: 'Finished' | 'NotStarted' | 'Partly') => ({ _tag: tag, evidence: [artifactQuote] }) as const
const endAttempt = (journal: Journal, project: Project, key = taskKey) => Effect.gen(function* () {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Working') throw new Error('Expected an active attempt')
  return yield* observeSession(journal, project, phase.attempt.actor.key, 'Ended')
})
const replace = (journal: Journal, project: Project) => Effect.gen(function* () {
  const key = StaffSessionKey.make('session:replacement-' + project.read)
  const committed = yield* startSession(journal, project, {
    key, staff: session.staff, address: session.address, staffedIn: staffedIn(project),
  })
  return { state: committed.state, key }
})
const attemptOf = (project: Project, key = taskKey) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Working') throw new Error('Expected an active attempt')
  return Number(phase.attempt.number)
}

// A Sent-phase raise or drop after a crash reads the duty from the journal: the engine
// restart clears no memory because the reading is the journal's. The faithful traces
// raise with Partly and drop with NotStarted, both carrying the observation. The mutant
// drops Finished without evidence; the runtime refuses the unfounded move and the task
// stays Sent and unsettled.
for (const kind of ['success', 'fault', 'mutant'] as const) test('unsettled finding witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const check = 'unsettledFinding'
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const final = record(trace.states.at(-1)!.state)
    const journal = yield* open(path)
    let project = (yield* toWorking(journal)).state
    let actor = live(project)
    expect(attemptOf(project)).toBe(1)
    let restarted = false
    for (const step of trace.states.slice(1)) {
      switch (step.action) {
        case '': break
        case 'crash':
        case 'partial':
          project = (yield* endAttempt(journal, project)).state
          expect(project.tasks.get(taskKey)?.phase._tag).toBe('Sent')
          break
        case 'restart': {
          // The engine restart re-reads the journal; no in-memory flag is consulted.
          project = yield* readOpenProject(journal)
          const task = project.tasks.get(taskKey)!
          expect(task.phase._tag).toBe('Sent')
          expect(projectTaskWords(project, task)).toContain('Observe what attempt ')
          if (project.sessions.get(actor.key)?._tag !== 'Live') {
            const replaced = yield* replace(journal, project)
            project = replaced.state
            actor = live(project, replaced.key)
          }
          restarted = true
          break
        }
        case 'raise':
        case 'dropSent': {
          const found = picked(step.picks.found)
          const evidence = picked(step.picks.evidence)
          if (found !== 'Finished' && found !== 'NotStarted' && found !== 'Partly')
            throw new Error('Unknown finding: ' + found)
          const input = {
            why: 'The attempt changed what this task needs.',
            found: evidence === true ? finding(found) : { _tag: found },
          }
          const before = project.read
          if (step.action === 'raise') {
            const raised = yield* Effect.result(staffInput(journal, { line: 'Task', key: taskKey, read: before,
              move: 'tooBig', input: { ...input, reason: 'TooBig' } }, actor))
            if (evidence === true) {
              if (raised._tag !== 'Success') throw new Error(raised.failure.why)
              project = raised.success.state
              expect(project.tasks.get(taskKey)?.phase)
                .toMatchObject({ _tag: 'Raised', found: { _tag: found } })
            } else {
              expect(raised).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
              expect(kind).toBe('mutant')
              expect(project.tasks.get(taskKey)?.phase._tag).toBe('Sent')
              return
            }
          } else {
            // The root task's sender is the owner, not the staffed session.
            const dropped = yield* Effect.result(ownerInput(journal, { line: 'Task', key: taskKey, read: before,
              move: 'drop', input }))
            if (evidence === true) {
              if (dropped._tag !== 'Success') throw new Error(dropped.failure.why)
              project = dropped.success.state
              expect(project.tasks.get(taskKey)?.phase)
                .toMatchObject({ _tag: 'Dropped', found: { _tag: found } })
            } else {
              expect(dropped).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
              expect(kind).toBe('mutant')
              expect(project.tasks.get(taskKey)?.phase._tag).toBe('Sent')
              return
            }
          }
          break
        }
        default: throw new Error('Unexpected finding action: ' + step.action)
      }
      expectConsistent(project)
    }
    expect(restarted).toBe(true)
    expect(final.unfounded).toBe(false)
    expect(final.phase).toBe(kind === 'success' ? 'Raised' : 'Dropped')
    expect(final.found).toBe(kind === 'success' ? 'Partly' : 'NotStarted')
    const task = project.tasks.get(taskKey)!
    expect(String(task.phase._tag)).toBe(String(final.phase))
    expect(projectTaskWords(project, task)).toContain(`Found: ${final.found}`)
  })))),
  30_000,
)

// A crashed attempt restarts its task to Sent with the journal's reading. The replacement
// pickup is handed the observation, a second session end keeps the duty, and an engine
// restart re-reads it. The mutant drops the duty at the restart and hands fresh work at
// the first replacement pickup; production keeps the observation notice.
for (const kind of ['success', 'fault', 'mutant'] as const) test('restart unsettled witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const check = 'restartUnsettled'
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const final = record(trace.states.at(-1)!.state)
    const journal = yield* open(path)
    let project = (yield* toWorking(journal)).state
    let actor = live(project)
    const handoffs: string[] = []
    const liveActor = () => Effect.gen(function* () {
      if (project.sessions.get(actor.key)?._tag === 'Live') return
      const replaced = yield* replace(journal, project)
      project = replaced.state
      expectConsistent(project)
      actor = live(project, replaced.key)
    })
    for (const step of trace.states.slice(1)) {
      const expected = record(step.state)
      switch (step.action) {
        case '': break
        case 'begin': expect(attemptOf(project)).toBe(1); break
        case 'crash':
        case 'partial':
          project = (yield* endAttempt(journal, project)).state
          expect(project.tasks.get(taskKey)?.phase._tag).toBe('Sent')
          break
        case 'pickup': {
          yield* liveActor()
          const task = project.tasks.get(taskKey)!
          const words = projectTaskWords(project, task)
          const choice = picked(step.picks.brief)
          // The journal still holds an earlier attempt with no reported result.
          expect(words).toContain('Observe what attempt ')
          if (choice === 'Fresh') {
            expect(kind).toBe('mutant')
            expect(final.freshOnBegan).toBe(true)
            return
          }
          expect(choice).toBe('Observe')
          handoffs.push(words.split('\n')[0]!)
          project = (yield* pickup(journal, project, taskKey, actor)).state
          expect(attemptOf(project)).toBe(Number(expected.started))
          break
        }
        case 'secondEnd':
          project = (yield* endAttempt(journal, project)).state
          expect(project.tasks.get(taskKey)?.phase._tag).toBe('Sent')
          break
        case 'recover':
          project = yield* readOpenProject(journal)
          expect(project.tasks.get(taskKey)?.phase._tag).toBe('Sent')
          expect(projectTaskWords(project, project.tasks.get(taskKey)!)).toContain('Observe what attempt ')
          break
        default: throw new Error('Unexpected restart action: ' + step.action)
      }
      expectConsistent(project)
    }
    expect(handoffs.length).toBe(2)
    for (const handoff of handoffs) expect(handoff.startsWith('Observe what attempt ')).toBe(true)
    expect(final.done).toBe(true)
    expect(final.secondEnd).toBe(true)
    expect(final.recovered).toBe(true)
    expect(final.firstBrief).toBe('Observe')
    expect(final.secondBrief).toBe('Observe')
    expect(final.freshOnBegan).toBe(false)
    expect(attemptOf(project)).toBe(3)
    expect(project.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 3 } })
    if (kind === 'fault') expect(final.partial).toBe(true)
  })))),
  30_000,
)

// A Serial Finished successor waits while its dropped predecessor is unsettled and starts
// once a finding settles it, across an engine restart. The staff's confirmation settles the
// normal path. When the session ends first, the sender reports the missing finding with the
// same drop move; the successor then starts. The mutant starts the successor on an
// unsettled drop; production keeps the successor unstarted.
for (const kind of ['success', 'fault', 'mutant'] as const) test('settled drop witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const check = 'settledDrop'
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const final = record(trace.states.at(-1)!.state)
    const journal = yield* open(path)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, plan(
      part('first'), part('second', { _tag: 'Serial', after: [first], needs: 'Finished' }),
    ))
    project = (yield* pickup(journal, project, first, live(project))).state
    let sender = live(project)
    expect(attemptOf(project, first)).toBe(1)
    let unsettledDrop = false
    const stop = (tag: 'Finished' | 'NotStarted' | 'Partly') => Effect.gen(function* () {
      const requested = project.tasks.get(first)?.phase
      if (requested?._tag !== 'Requested' || requested.work._tag !== 'Attempt')
        throw new Error('Expected a requested stop')
      project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'stopped',
        input: { _tag: 'Work', attempt: requested.work.attempt, found: finding(tag) } }, sender)).state
      expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: tag } })
      expect(observationWaits(project, project.tasks.get(second)!)).toEqual([])
      expect(taskAdmission(project, project.tasks.get(second)!)).toBe('Ready')
      expectConsistent(project)
      unsettledDrop = false
    })
    for (const step of trace.states.slice(1)) {
      switch (step.action) {
        case '': break
        case 'requestStop': {
          // The sender asks the working staff to stop; no finding is known yet.
          project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read,
            move: 'drop', input: { why: 'The part is no longer needed.' } }, sender)).state
          expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Requested' })
          expect(taskAdmission(project, project.tasks.get(second)!)).toBe('Predecessor')
          break
        }
        case 'stop': {
          const found = picked(step.picks.found)
          if (found !== 'Finished' && found !== 'NotStarted' && found !== 'Partly')
            throw new Error('Unknown finding: ' + found)
          yield* stop(found)
          break
        }
        case 'end': {
          // The session ends before the staff confirms: the close drops with no finding.
          project = (yield* observeSession(journal, project, live(project).key, 'Ended')).state
          expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'None' } })
          expect(unsettledAttempt(project.tasks.get(first)!)).not.toBeUndefined()
          expect(observationWaits(project, project.tasks.get(second)!)).toEqual([first])
          unsettledDrop = true
          break
        }
        case 'settle': {
          // The sender needs a live session to report the finding after the old one ended.
          if (project.sessions.get(sender.key)?._tag !== 'Live') {
            const replaced = yield* replace(journal, project)
            project = replaced.state
            sender = live(project, replaced.key)
          }
          const found = picked(step.picks.found)
          if (found !== 'Finished' && found !== 'NotStarted' && found !== 'Partly')
            throw new Error('Unknown finding: ' + found)
          const dropped = project.tasks.get(first)?.phase
          expect(dropped?._tag).toBe('Dropped')
          if (dropped?._tag !== 'Dropped') throw new Error('Expected a dropped task')
          project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read,
            move: 'drop', input: { why: dropped.why, found: finding(found) } }, sender)).state
          expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: found } })
          expect(unsettledAttempt(project.tasks.get(first)!)).toBeUndefined()
          expect(observationWaits(project, project.tasks.get(second)!)).toEqual([])
          unsettledDrop = false
          break
        }
        case 'restart':
          project = yield* readOpenProject(journal)
          if (unsettledDrop) {
            expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'None' } })
            expect(observationWaits(project, project.tasks.get(second)!)).toEqual([first])
          } else {
            expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: String(final.found) } })
          }
          break
        case 'start': {
          if (unsettledDrop) {
            expect(kind).toBe('mutant')
            expect(observationWaits(project, project.tasks.get(second)!)).toEqual([first])
            expect(taskAdmission(project, project.tasks.get(second)!)).toBe('Ready')
            return
          }
          expect(taskAdmission(project, project.tasks.get(second)!)).toBe('Ready')
          project = (yield* pickup(journal, project, second, sender)).state
          expect(attemptOf(project, second)).toBe(1)
          break
        }
        default: throw new Error('Unexpected settled-drop action: ' + step.action)
      }
      expectConsistent(project)
    }
    if (kind === 'mutant') {
      expect(final.successor).toBe(false)
      expect(final.settled).toBe(false)
      expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'None' } })
      expect(project.tasks.get(second)?.phase).toMatchObject({ _tag: 'Sent' })
    } else {
      expect(final.successor).toBe(true)
      expect(final.settled).toBe(true)
      expect(final.settledAfterEnd).toBe(kind === 'fault')
      expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: String(final.found) } })
      expect(project.tasks.get(second)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1 } })
    }
  })))),
  30_000,
)
