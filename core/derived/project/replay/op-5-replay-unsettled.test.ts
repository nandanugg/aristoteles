import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Schema } from 'effect'
import { projectTaskWords } from '../../../../adapters/words/project.ts'
import {
  create, host, open, ownerInput, session, staffInput, startSession, withJournal,
} from '../../../../src/store/project.probe.ts'
import { direction } from '../../../../src/store/proposal.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import {
  activateTasks, artifactQuote, draftFor, taskKey, toWorking,
} from '../../../../src/store/task.probe.ts'
import { observeSession, readOpenProject } from '../../../actions/staff-session.ts'
import {
  Direction, PartOrder, StaffSessionKey, TaskKey, staffedIn, observationWaits,
  taskAdmission, type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { readTrace, record } from './driver.ts'
import { picked } from './itf.probe.ts'

const part = (key: string, order: Of<typeof PartOrder> = { _tag: 'Independent' }) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, goal: 'Complete the part.', role: host.key,
  order, why: 'This part fits one attempt.',
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'Separate the work by purpose.', reviewFit: 'The handoff can be reviewed in one pass.', parts,
})
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], stages: ['First', 'Second', 'Third'].map((name) => ({ ...direction.stages[0], name })),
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
    key, staff: session.staff.key, pane: session.pane, staffedIn: staffedIn(project),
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
        case 'drop': {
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
// once the drop's finding settles it, across an engine restart. The model's early drop
// without a finding is a partial execution: the runtime refuses that drop, so the replay
// applies the same finding on the drop when the trace settles it. The mutant starts the
// successor on an unsettled drop; production keeps the predecessor Working and the
// successor unstarted.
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
    expect(attemptOf(project, first)).toBe(1)
    let unsettledDrop = false
    const settleDrop = (tag: 'Finished' | 'NotStarted' | 'Partly') => Effect.gen(function* () {
      const working = project.tasks.get(first)?.phase
      if (working?._tag !== 'Working') throw new Error('Expected a working predecessor')
      project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'drop',
        input: { why: 'The part is no longer needed.', found: finding(tag) } }, live(project))).state
      project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'stopped',
        input: { _tag: 'Work', attempt: working.attempt.number } }, live(project))).state
      expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: tag } })
      expect(observationWaits(project, project.tasks.get(second)!)).toEqual([])
      expect(taskAdmission(project, project.tasks.get(second)!)).toBe('Allowed')
      unsettledDrop = false
    })
    for (const step of trace.states.slice(1)) {
      switch (step.action) {
        case '': break
        case 'drop': {
          const found = picked(step.picks.found)
          if (found !== 'None' && found !== 'Finished' && found !== 'NotStarted' && found !== 'Partly')
            throw new Error('Unknown finding: ' + found)
          if (found === 'None') {
            // The partial-execution boundary: a started drop with no finding is refused,
            // so the predecessor never becomes a dropped task without a finding.
            expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: first, read: project.read,
              move: 'drop', input: { why: 'The part is no longer needed.' } }, live(project))))
              .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
            expect(project.tasks.get(first)?.phase._tag).toBe('Working')
            expect(taskAdmission(project, project.tasks.get(second)!)).toBe('Predecessor')
            unsettledDrop = true
          } else {
            expect(kind).not.toBe('mutant')
            yield* settleDrop(found)
          }
          break
        }
        case 'settle': {
          // A dropped task cannot be re-opened just to add a finding; the runtime's one
          // settlement path is the drop that carries the finding. Apply that finding now.
          expect(unsettledDrop).toBe(true)
          yield* settleDrop('Finished')
          break
        }
        case 'restart':
          project = yield* readOpenProject(journal)
          if (unsettledDrop) {
            // The model's bare drop is a partial execution the runtime refuses; the
            // predecessor is still Working until the finding arrives on a real drop.
            expect(project.tasks.get(first)?.phase._tag).toBe('Working')
            expect(taskAdmission(project, project.tasks.get(second)!)).toBe('Predecessor')
          } else {
            expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'Finished' } })
            expect(observationWaits(project, project.tasks.get(second)!)).toEqual([])
          }
          break
        case 'start': {
          if (unsettledDrop) {
            // The mutant starts on a dropped-but-unsettled predecessor; production still
            // holds the predecessor in Working, so admission and the move both refuse.
            expect(kind).toBe('mutant')
            expect(taskAdmission(project, project.tasks.get(second)!)).toBe('Predecessor')
            expect(yield* Effect.result(pickup(journal, project, second, live(project))))
              .toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
            expect(project.tasks.get(second)?.phase._tag).toBe('Sent')
            return
          }
          expect(taskAdmission(project, project.tasks.get(second)!)).toBe('Allowed')
          project = (yield* pickup(journal, project, second, live(project))).state
          expect(attemptOf(project, second)).toBe(1)
          break
        }
        default: throw new Error('Unexpected settled-drop action: ' + step.action)
      }
    }
    expect(final.successor).toBe(true)
    expect(final.settled).toBe(true)
    expect(final.partial === true).toBe(kind === 'fault')
    expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'Finished' } })
    expect(project.tasks.get(second)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1 } })
  })))),
  30_000,
)
