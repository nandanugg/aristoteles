import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Schema } from 'effect'
import { projectTaskWords } from '../../../../adapters/words/project.ts'
import { create, open, ownerInput, session, staffInput, startSession, withJournal } from '../../../../src/store/project.probe.ts'
import { direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, taskKey } from '../../../../src/store/task.probe.ts'
import { observeSession } from '../../../actions/staff-session.ts'
import {
  Direction, PartOrder, StaffSessionKey, TaskKey, attemptToObserve,
  inheritedAttempt, staffedIn, type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { integer, readTrace, record } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'
import { picked } from './itf.probe.ts'

const part = (key: string, order: Of<typeof PartOrder> = { _tag: 'Independent' }, stage = 'First') => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', stage,
 reviewer: 'role:pipeline',
 labels: [], artifact: { _tag: 'None' as const },  order, why: 'This part fits one attempt.',
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'Separate the work by purpose.', reviewFit: 'The handoff can be reviewed in one pass.', parts,
})
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], ...stagesAndRelations(direction, ['First', 'Second', 'Third'].map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  return yield* activateTasks(journal, opened.state, selected)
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
// A split names two fresh parts; the witness descends through one side at each branch.
const splitPlan = (name: string) => plan(part(name), part(name + '-other'))
// The witness walks the split tree through a crash and a partial execution. Every
// descendant keeps the ancestor's duty, so the depth-2 pickup is handed the observation
// brief instead of fresh work. The mutant keeps the duty only for the first split level,
// so its trace picks fresh work at depth 2; the real derivation still keeps the notice.
for (const kind of ['success', 'fault', 'mutant'] as const) test('unsettled attempt witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const check = 'unsettledAttempt'
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const final = record(trace.states.at(-1)!.state)
    const journal = yield* open(path)
    const first = TaskKey.make('task:first')
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, splitPlan('first'))
    let current = first
    let actor = live(project)
    let depth = 0
    let brief = ''
    let freshPicked = false
    let disagreement = false
    const task = () => project.tasks.get(current)!
    const liveActor = () => Effect.gen(function* () {
      if (project.sessions.get(actor.key)?._tag === 'Live') return
      const replaced = yield* replace(journal, project)
      project = replaced.state
      actor = live(project, replaced.key)
    })
    for (const step of trace.states.slice(1)) {
      if (record(step.state).freshOnBegan === true) disagreement = true
      switch (step.action) {
        case '': break
        case 'pickup': {
          yield* liveActor()
          const choice = picked(step.picks.brief)
          const duty = attemptToObserve(project, task())
          if (duty !== undefined) {
            const from = inheritedAttempt(project, task())
            const inherited = from === undefined || Number(from.attempt) !== Number(duty) ? undefined : from
            const owner = inherited !== undefined ? ` of ${inherited.task.key}` : ''
            brief = projectTaskWords(project, task())
            expect(brief).toContain(`Observe what attempt ${duty}${owner} left and report it.`)
            if (owner !== '') expect(brief).toContain(owner)
            // The mutant trace hands fresh work where the journal still owes the
            // observation; production keeps the duty and reports a disagreement.
            if (choice === 'Fresh') {
              freshPicked = true
              disagreement = true
            } else {
              expect(choice).toBe('Observe')
            }
          }
          project = (yield* pickup(journal, project, current, actor)).state
          expect(task().phase._tag).toBe('Working')
          if (duty !== undefined) expect(attemptToObserve(project, task())).toBe(duty)
          break
        }
        case 'crash':
        case 'partial':
          project = (yield* endAttempt(journal, project, current)).state
          expect(task().phase._tag).toBe('Sent')
          break
        case 'branch': {
          yield* liveActor()
          const name = String(current).slice('task:'.length)
          project = (yield* staffInput(journal, { line: 'Task', key: current, read: project.read,
            move: 'split', input: splitPlan(name + '-left') }, actor)).state
          expect(task().phase._tag).toBe('Split')
          current = TaskKey.make('task:' + name + '-left')
          depth += 1
          expect(depth).toBe(Number(integer(record(step.state).depth)))
          expect(task().phase._tag).toBe('Sent')
          break
        }
        default: throw new Error('Unexpected witness action: ' + step.action)
      }
      expectConsistent(project)
    }
    expect(Number(final.depth)).toBe(2)
    if (kind === 'mutant') {
      expect(final.freshOnBegan).toBe(true)
      expect(freshPicked).toBe(true)
      expect(disagreement).toBe(true)
      return
    }
    expect(final.crashed).toBe(true)
    expect(final.deepHandout).toBe(true)
    expect(final.freshOnBegan).toBe(false)
    expect(disagreement).toBe(false)
    expect(freshPicked).toBe(false)
    expect(final.partial === true).toBe(kind === 'fault')
    expect(brief).toContain('Already done: that is the result; do not redo it.')
  })))),
)
