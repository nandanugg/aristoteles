// Bridge for registered model check `settledSent`:
// A Sent task whose earlier attempt's result is retained (the tryAgain state) needs no
// finding when its sender drops it: the retained result settles the dropped attempt so a
// Serial Finished successor may start, across engine restarts. An unretained Sent drop
// requires a finding, which settles it and frees the successor. The mutant forgets the
// retained observation and reports the retained drop as unsettled; the real engine settles
// it and catches that drift.
import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { Effect } from 'effect'
import { waitOnProject } from '../../../../adapters/cli/commands/project.ts'
import { dropRequiresFinding } from '../../../../adapters/web/app/task.ts'
import { projectTaskWords } from '../../../../adapters/words/project.ts'
import {
  create, open, ownerInput, pipeline, session, staffInput, startSession, withJournal,
} from '../../../../src/store/project.probe.ts'
import { acceptSettings, settingsValue } from '../../../../src/store/proposal.probe.ts'
import {
  activateTasks, artifactQuote, draftFor, promptDirection, resultInput, reviewAs,
} from '../../../../src/store/task.probe.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { observeSession, readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { taskDuty, waitReason } from '../../../derived/project/waits.ts'
import {
  AttemptNumber, Brief, Name, PartDraft, PartOrder, Rationale, StaffSessionKey, Summary, TaskKey, Words,
  attemptToDrop, observationWaits, staffedIn, taskAdmission, taskPromptCriteria, unsettledAttempt,
  type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { readTrace, record, registeredChecks } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'
import { picked, type Plain } from './itf.probe.ts'

const check = 'settledSent'
const kinds = ['success', 'fault', 'mutant'] as const
const root = resolve(import.meta.dir, '../../../..')
const traceOf = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

const parentKey = TaskKey.make('task:parent')
const firstKey = TaskKey.make('task:first')
const secondKey = TaskKey.make('task:second')
const firstLine = { line: 'Task', key: firstKey } as const

type Snapshot = {
  readonly phase: 'Sent' | 'Dropped'
  readonly retained: boolean
  readonly found: 'None' | 'Finished' | 'NotStarted' | 'Partly'
  readonly settled: boolean
  readonly restarted: boolean
  readonly successor: boolean
}

const expectedOf = (raw: Plain): Snapshot => {
  const row = record(raw)
  const phase = row.phase
  const found = row.found
  if (phase !== 'Sent' && phase !== 'Dropped') throw new Error('Unexpected settledSent phase: ' + String(phase))
  if (found !== 'None' && found !== 'Finished' && found !== 'NotStarted' && found !== 'Partly')
    throw new Error('Unexpected settledSent found: ' + String(found))
  if (typeof row.retained !== 'boolean' || typeof row.settled !== 'boolean' ||
      typeof row.restarted !== 'boolean' || typeof row.successor !== 'boolean')
    throw new Error('Unexpected settledSent boolean field')
  return {
    phase, retained: row.retained, found, settled: row.settled,
    restarted: row.restarted, successor: row.successor,
  }
}

const part = (
  key: Of<typeof TaskKey>,
  stage: Of<typeof PartDraft>['stage'],
  order: Of<typeof PartOrder> = { _tag: 'Independent' },
): Of<typeof PartDraft> => ({
  task: key,
  name: Name.make('Part ' + String(key).replace(/^task:/u, '')),
  summary: Summary.make({ lead: Words.make('Complete the part.'), points: [Words.make('It fits one attempt.')] }),
  brief: Brief.make('Complete the part.'),
  stage,
  reviewer: pipeline.key,
  order,
  why: Rationale.make('This part fits one attempt.'),
  labels: [],
  artifact: { _tag: 'None' as const },
})

const finding = (tag: 'Finished' | 'NotStarted' | 'Partly') => ({ _tag: tag, evidence: [artifactQuote] }) as const

const live = (project: Project, key = session.key) => {
  const found = project.sessions.get(key)
  if (found?._tag !== 'Live') throw new Error('Expected a live session')
  return found
}

const pickup = (journal: Journal, project: Project, key: Of<typeof TaskKey>, actor = session) =>
  staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} }, actor)

const replace = (journal: Journal, project: Project) => Effect.gen(function* () {
  const key = StaffSessionKey.make('session:replacement-' + project.read)
  const committed = yield* startSession(journal, project, {
    key, staff: session.staff, address: session.address, staffedIn: staffedIn(project),
  })
  return { state: committed.state, key }
})

const observe = (project: Project, restarted: boolean): Snapshot => {
  const first = project.tasks.get(firstKey)
  const second = project.tasks.get(secondKey)
  if (!first || !second) throw new Error('Missing partition tasks')
  const { phase } = first
  if (phase._tag !== 'Sent' && phase._tag !== 'Dropped')
    throw new Error('Unexpected predecessor phase: ' + phase._tag)
  return {
    phase: phase._tag,
    retained: phase._tag === 'Sent' ? phase.previous._tag === 'Present' : phase.observed._tag === 'Present',
    found: phase._tag === 'Dropped' ? phase.found._tag : 'None',
    settled: phase._tag === 'Dropped' ? unsettledAttempt(first) === undefined : false,
    restarted,
    successor: second.phase._tag === 'Working',
  }
}

const prepareInitial = (journal: Journal, retained: boolean) => Effect.gen(function* () {
  const opened = yield* create(journal)
  let project = yield* activateTasks(journal, opened.state, promptDirection)
  project = yield* acceptSettings(journal, project, settingsValue(0))
  const { key, ...draft } = draftFor(project, parentKey)
  project = (yield* ownerInput(journal, {
    line: 'Task', key, read: project.read, move: 'open',
    input: {
      _tag: 'Partition', ...draft,
      partition: {
        why: 'Separate the work by purpose.',
        reviewFit: 'The handoff can be reviewed in one pass.',
        parts: [
          part(firstKey, draft.stage),
          part(secondKey, draft.stage, { _tag: 'Serial', after: [firstKey], needs: 'Finished' }),
        ],
      },
    },
  })).state
  let actor = live(project)
  project = (yield* pickup(journal, project, firstKey, actor)).state
  if (retained) {
    // Drive the real tryAgain path: report result, review Breaks with retryLimit 0 -> Raised(Tries),
    // assess, tryAgain -> Sent with retained previous result on attempt 1.
    project = (yield* staffInput(journal, { ...resultInput(project.read), key: firstKey }, actor)).state
    project = (yield* recordTaskCommands(journal, firstKey, project.read, [])).state
    project = (yield* startChild(journal, project, firstKey, actor, 'Review')).state
    const criteria = taskPromptCriteria(project, project.tasks.get(firstKey)!)
    project = (yield* submit(journal, {
      ...firstLine, read: project.read, move: 'review',
      input: {
        facts: {
          outcomes: criteria.map((criterion) => ({ _tag: 'Breaks' as const, criterion, evidence: artifactQuote })),
          findings: [],
        },
      },
    }).pipe(Effect.provideService(Authority, {
      actor: Effect.succeed(reviewAs(project, firstLine, actor)),
    }))).state
    project = (yield* staffInput(journal, {
      line: 'Task', key: firstKey, read: project.read, move: 'assess',
      input: { missed: 'MovingArtifact', why: 'The artifact changed after the attempt.' },
    }, actor)).state
    project = (yield* staffInput(journal, {
      line: 'Task', key: firstKey, read: project.read, move: 'tryAgain', input: {},
    }, actor)).state
    const first = project.tasks.get(firstKey)!
    expect(first.phase).toMatchObject({
      _tag: 'Sent',
      previous: { _tag: 'Present', result: { attempt: { number: 1 } } },
      lastAttempt: { _tag: 'Attempted', number: 1 },
    })
    expect(unsettledAttempt(first)).toBeUndefined()
    expect(attemptToDrop(project, first)).toBeUndefined()
    expect(dropRequiresFinding(project, first)).toBe(false)
  } else {
    // End the live session during attempt 1 so the task returns to Sent without a retained result.
    project = (yield* observeSession(journal, project, actor.key, 'Ended')).state
    const replaced = yield* replace(journal, project)
    project = replaced.state
    actor = live(project, replaced.key)
    const first = project.tasks.get(firstKey)!
    expect(first.phase).toMatchObject({
      _tag: 'Sent',
      previous: { _tag: 'None' },
      lastAttempt: { _tag: 'Attempted', number: 1 },
    })
    expect(unsettledAttempt(first)).toBe(AttemptNumber.make(1))
    expect(attemptToDrop(project, first)).toBe(AttemptNumber.make(1))
    expect(dropRequiresFinding(project, first)).toBe(true)
  }
  expect(taskAdmission(project, project.tasks.get(secondKey)!)).toBe('Predecessor')
  return { project, actor }
})

test('settledSent is registered with one model revision across its witnesses', () => {
  expect(registeredChecks(root)).toContain(check)
  const revisions = new Set(kinds.map((kind) => traceOf(kind).modelRevision))
  expect(revisions.size).toBe(1)
})

for (const kind of kinds)
  test(`${check} witness — ${kind}`, () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const trace = traceOf(kind)
      const initial = expectedOf(trace.states[0]!.state)
      expect(picked(trace.states[0]!.picks.retained)).toBe(initial.retained)
      const journal = yield* open(path)
      let { project, actor } = yield* prepareInitial(journal, initial.retained)
      let restarted = false
      expectConsistent(project)
      expect(observe(project, restarted)).toEqual(initial)

      for (const step of trace.states.slice(1)) {
        const expected = expectedOf(step.state)
        switch (step.action) {
          case '':
            break
          case 'dropRetained': {
            const before = project.tasks.get(firstKey)!
            expect(attemptToDrop(project, before)).toBeUndefined()
            expect(dropRequiresFinding(project, before)).toBe(false)
            project = (yield* staffInput(journal, {
              line: 'Task', key: firstKey, read: project.read, move: 'drop',
              input: { why: 'The retried part is no longer needed.' },
            }, actor)).state
            const dropped = project.tasks.get(firstKey)!
            const successor = project.tasks.get(secondKey)!
            expect(dropped.phase).toMatchObject({
              _tag: 'Dropped',
              observed: { _tag: 'Present', result: { attempt: { number: 1 } } },
              found: { _tag: 'None' },
              lastAttempt: { _tag: 'Attempted', number: 1 },
            })
            expect(unsettledAttempt(dropped)).toBeUndefined()
            expect(taskDuty(dropped)).toBe('None')
            expect(waitReason(project, dropped)).toEqual({ _tag: 'Ready' })
            expect(dropRequiresFinding(project, dropped)).toBe(false)
            expect(observationWaits(project, successor)).toEqual([])
            expect(taskAdmission(project, successor)).toBe('Ready')
            expect(waitReason(project, successor)).toEqual({ _tag: 'Ready' })
            const words = projectTaskWords(project, dropped)
            expect(words).not.toContain('settle the drop')
            expect(words).not.toContain('has no reported result')
            const offered = yield* waitOnProject(journal, Effect.succeed(actor.key), project.read)
            expect(offered.step).toMatchObject({
              _tag: 'Available', for: 'Report', subject: { _tag: 'Task', task: { key: secondKey } },
            })
            break
          }
          case 'dropFound': {
            const found = picked(step.picks.found)
            if (found !== 'Finished' && found !== 'NotStarted' && found !== 'Partly')
              throw new Error('Unexpected dropFound pick: ' + String(found))
            // Dropping an unretained Sent task without a finding is refused and appends nothing.
            const beforeRead = project.read
            expect(yield* Effect.result(staffInput(journal, {
              line: 'Task', key: firstKey, read: beforeRead, move: 'drop',
              input: { why: 'The unretained part is no longer needed.' },
            }, actor))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
            expect(yield* journal.eventsAfter(beforeRead)).toEqual([])
            project = (yield* staffInput(journal, {
              line: 'Task', key: firstKey, read: project.read, move: 'drop',
              input: { why: 'The unretained part is no longer needed.', found: finding(found) },
            }, actor)).state
            const dropped = project.tasks.get(firstKey)!
            const successor = project.tasks.get(secondKey)!
            expect(dropped.phase).toMatchObject({
              _tag: 'Dropped',
              observed: { _tag: 'None' },
              found: { _tag: found },
              lastAttempt: { _tag: 'Attempted', number: 1 },
            })
            expect(unsettledAttempt(dropped)).toBeUndefined()
            expect(taskDuty(dropped)).toBe('None')
            expect(waitReason(project, dropped)).toEqual({ _tag: 'Ready' })
            expect(dropRequiresFinding(project, dropped)).toBe(false)
            expect(observationWaits(project, successor)).toEqual([])
            expect(taskAdmission(project, successor)).toBe('Ready')
            expect(waitReason(project, successor)).toEqual({ _tag: 'Ready' })
            break
          }
          case 'restart': {
            // Engine restart re-reads the drop and its observation from the SQLite journal.
            project = yield* readOpenProject(journal)
            restarted = true
            const dropped = project.tasks.get(firstKey)!
            const successor = project.tasks.get(secondKey)!
            expect(dropped.phase._tag).toBe('Dropped')
            expect(unsettledAttempt(dropped)).toBeUndefined()
            expect(observationWaits(project, successor)).toEqual([])
            expect(taskAdmission(project, successor)).toBe('Ready')
            break
          }
          case 'start': {
            const successor = project.tasks.get(secondKey)!
            expect(taskAdmission(project, successor)).toBe('Ready')
            expect(observationWaits(project, successor)).toEqual([])
            project = (yield* pickup(journal, project, secondKey, actor)).state
            expect(project.tasks.get(secondKey)?.phase).toMatchObject({
              _tag: 'Working', attempt: { number: 1 },
            })
            break
          }
          default:
            throw new Error('Unexpected settledSent action: ' + step.action)
        }
        expectConsistent(project)
        const actual = observe(project, restarted)
        if (actual.settled !== expected.settled) {
          expect(kind).toBe('mutant')
          expect(step.action).toBe('dropRetained')
          expect(expected).toEqual({
            phase: 'Dropped', retained: true, found: 'None',
            settled: false, restarted: false, successor: false,
          })
          expect(actual).toEqual({
            phase: 'Dropped', retained: true, found: 'None',
            settled: true, restarted: false, successor: false,
          })
          return
        }
        expect(actual).toEqual(expected)
      }

      if (kind === 'mutant') throw new Error('Expected settledSent mutant to diverge from the real engine')
      const final = expectedOf(trace.states.at(-1)!.state)
      expect(final).toEqual({
        phase: 'Dropped',
        retained: kind === 'success',
        found: kind === 'success' ? 'None' : 'Finished',
        settled: true,
        restarted: true,
        successor: true,
      })
      expect(observe(project, restarted)).toEqual(final)
    })))), 30_000)
