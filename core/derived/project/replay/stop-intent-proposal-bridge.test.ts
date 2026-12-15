// Bridge for the registered `stopIntentProposal` model check: dropping a raised task stops
// its open proposal-review child before the move appends, writing a durable stop intent
// before the stop runs. A process killed during the stop leaves the intent on disk so the
// restart reconciles the assignment and the retry completes the drop without stranding the
// review. The mutant removes `intentBeforeStop` so the crash leaves no intent and restart
// strands the review Assigned with a stopped child; the real `projectRuns` commit path
// persists the intent before stopping and catches that drift.
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Effect, Schema } from 'effect'
import { bootstrapSocket, observeBootstrap } from '../../../../adapters/live/bootstrap.ts'
import { projectRuns, readProjectRun } from '../../../../adapters/live/project-runs.ts'
import { withStaffBrief } from '../../../../adapters/words/project.ts'
import { create, open, session, staff, staffInput, subscription, withJournal } from '../../../../src/store/project.probe.ts'
import { acceptSettings, acceptStaffing, cliProposal, settingsValue } from '../../../../src/store/proposal.probe.ts'
import {
  activateTasks, artifactQuote, begin, commandOutcomes, promptDirection, reportReview, resultInput, send, taskKey, taskLine,
} from '../../../../src/store/task.probe.ts'
import { Authority, CommitSubmission, submit } from '../../../actions/project.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import {
  Brief, Direction, EventNumber, ProposalKey, Rationale, ReadPosition, Staff, StaffSessionKey, TaskKey,
  type Of,
} from '../../../schema/project.ts'
import { nameOfDatabase, runArea, stopArea, type Journal } from '../../../services/project.ts'
import { expectConsistent } from './derivation.probe.ts'
import { readTrace, record, registeredChecks } from './driver.ts'
import { picked, type Plain } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const check = 'stopIntentProposal'
const kinds = ['success', 'fault', 'mutant'] as const

const fixture = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

const proposalKey = ProposalKey.make('proposal:fix')
const proposalLine = { line: 'Proposal', key: proposalKey } as const
const why = Rationale.make('The pending fix does not change the result.')
const shellStaff = Schema.decodeUnknownSync(Staff)({ ...staff, launch: 'sh -c "sleep 90"' })
const fixValue = Direction.make({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: standard.rules.map((rule) => ({ ...rule, brief: Brief.make('Use a clear result. Revision 1') })),
  })),
})

const StopIntentSchema = Schema.Struct({
  session: Schema.TaggedStruct('Session', { key: StaffSessionKey }),
  queuedIn: EventNumber,
  line: Schema.TaggedStruct('Task', { key: TaskKey }),
})
const decodeStopIntent = Schema.decodeUnknownSync(StopIntentSchema, { onExcessProperty: 'error' })

const ModelStateSchema = Schema.Struct({
  task: Schema.Literals(['Raised', 'Dropped']),
  review: Schema.Literals(['Assigned', 'Waiting']),
  child: Schema.Literals(['Running', 'Stopped', 'None']),
  intent: Schema.Boolean,
  interrupted: Schema.Boolean,
  crashed: Schema.Boolean,
  restopped: Schema.Boolean,
  recovered: Schema.Boolean,
  stranded: Schema.Boolean,
})
type ModelState = Of<typeof ModelStateSchema>
const readModelState = (state: Readonly<Record<string, Plain>>): ModelState =>
  Schema.decodeUnknownSync(ModelStateSchema)(record(state))

const runKeysIn = (area: string): readonly string[] => {
  if (!existsSync(area)) return []
  return readdirSync(area).flatMap((entry) => {
    const key = /^([a-f0-9]{32})\.json$/u.exec(entry)?.[1]
    return key === undefined ? [] : [key]
  })
}

const stopKeysIn = (area: string): readonly string[] => {
  if (!existsSync(area)) return []
  return readdirSync(area).flatMap((entry) => {
    const key = /^stop-([a-f0-9]{32})\.json$/u.exec(entry)?.[1]
    return key === undefined ? [] : [key]
  })
}

const submitThrough = (journal: Journal, runs: ReturnType<typeof projectRuns>, input: unknown) =>
  submit(journal, input).pipe(
    Effect.provideService(Authority, {
      actor: Effect.succeed({ _tag: 'Human', actor: { _tag: 'Human' } } as const),
    }),
    Effect.provideService(CommitSubmission, runs.commitSubmission),
  )

const dropInput = (read: Of<typeof ReadPosition>) => ({
  read,
  line: 'Task' as const,
  key: taskKey,
  move: 'drop' as const,
  input: { why, found: { _tag: 'Partly' as const, evidence: [artifactQuote] } },
})

const waitingFixReview = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [], shellStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[shellStaff.key, shellStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = yield* activateTasks(journal, staffed, promptDirection)
  const sent = yield* send(journal, active.read)
  const configured = yield* acceptSettings(journal, sent.state, settingsValue(0))
  const started = (yield* begin(journal, configured.read)).state
  const task = started.tasks.get(taskKey)
  if (task?.phase._tag !== 'Working') throw new Error('Expected an active task attempt')
  const reported = yield* staffInput(journal, resultInput(started.read, 7, task.phase.attempt.number))
  const { state: queued } = yield* commandOutcomes(journal, reported.state.read)
  const { state: assigned } = yield* startChild(journal, queued, taskKey, session, 'Review')
  const raised = (yield* reportReview(journal, assigned, 'Breaks')).state
  const assessed = (yield* staffInput(journal, {
    ...taskLine, move: 'assess', read: raised.read, input: { missed: 'Guidance', why },
  })).state
  const submitted = (yield* cliProposal(journal, assessed, {
    ...proposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: taskKey }, value: fixValue },
  }, { _tag: 'Staff', session })).state
  const proposal = submitted.proposals.get(proposalKey)
  if (proposal?.phase._tag !== 'Reviewing' || proposal.phase.assignment._tag !== 'Waiting')
    throw new Error('Expected the fix proposal to wait for review')
  return submitted
})

// Execute the real `submit` + `projectRuns.commitSubmission` in a child Bun process and
// SIGKILL that process at the exact `tmux kill-session` seam (either before or after the
// real kill lands, matching the model's `landed` pick). Because the child dies by SIGKILL,
// neither in-process restore nor the journal commit can run: only durable files written
// before `stopReview` survive on disk.
const interruptDropInSubprocess = (
  directory: string,
  journalArea: string,
  targetRunKey: string,
  input: ReturnType<typeof dropInput>,
  landed: boolean,
): void => {
  const realTmux = Bun.which('tmux')
  if (realTmux === null) throw new Error('Expected tmux on PATH for stopIntentProposal bridge')
  const scratch = mkdtempSync(join(tmpdir(), 'stop-intent-proposal-'))
  const bin = join(scratch, 'bin')
  const pidFile = join(scratch, 'pid')
  mkdirSync(bin, { mode: 0o700 })
  writeFileSync(
    join(bin, 'tmux'),
    `#!/bin/sh
case " $* " in
  *" kill-session "*)
    case " $* " in
      *"=boot-${targetRunKey}"*|*"boot-${targetRunKey}"*)
        if [ "${landed ? 'true' : 'false'}" = "true" ]; then
          "${realTmux}" "$@"
        fi
        if [ -f "${pidFile}" ]; then
          kill -9 "$(cat "${pidFile}")" 2>/dev/null || true
        fi
        exit 137
        ;;
    esac
    ;;
esac
exec "${realTmux}" "$@"
`,
    { mode: 0o700 },
  )
  const script = [
    "import { writeFileSync } from 'node:fs'",
    "import { basename, dirname } from 'node:path'",
    "import { pathToFileURL } from 'node:url'",
    "import { Effect } from 'effect'",
    `import { projectRuns } from ${JSON.stringify(join(root, 'adapters/live/project-runs.ts'))}`,
    `import { withStaffBrief } from ${JSON.stringify(join(root, 'adapters/words/project.ts'))}`,
    `import { Authority, CommitSubmission, submit } from ${JSON.stringify(join(root, 'core/actions/project.ts'))}`,
    `import { openProjectJournal } from ${JSON.stringify(join(root, 'core/services/project.ts'))}`,
    `import { ProjectName } from ${JSON.stringify(join(root, 'core/schema/project.ts'))}`,
    'writeFileSync(process.env.CRASH_PID_FILE!, String(process.pid))',
    'const area = process.env.CRASH_AREA!',
    'const directory = process.env.CRASH_DIRECTORY!',
    'const input = JSON.parse(process.env.CRASH_INPUT!)',
    'await Effect.runPromise(Effect.scoped(Effect.gen(function* () {',
    '  const journal = yield* openProjectJournal(pathToFileURL(dirname(dirname(area))), ProjectName.make(basename(area)), "Read")',
    '  const runs = projectRuns(directory, journal, {}, undefined, withStaffBrief)',
    '  yield* submit(journal, input).pipe(',
    '    Effect.provideService(Authority, { actor: Effect.succeed({ _tag: "Human", actor: { _tag: "Human" } } as const) }),',
    '    Effect.provideService(CommitSubmission, runs.commitSubmission),',
    '  )',
    '})))',
  ].join('\n')
  try {
    const result = Bun.spawnSync([process.execPath, '-e', script], {
      cwd: root,
      env: {
        ...process.env,
        PATH: bin + ':' + (process.env.PATH ?? ''),
        CRASH_PID_FILE: pidFile,
        CRASH_AREA: journalArea,
        CRASH_DIRECTORY: directory,
        CRASH_INPUT: JSON.stringify(input),
      },
    })
    if (result.exitCode === 0)
      throw new Error('Expected stopIntentProposal interrupt subprocess to crash during stop, but it exited 0')
    if (result.signalCode !== 'SIGKILL' && result.exitCode !== 137) {
      throw new Error(
        `Expected SIGKILL during stopIntentProposal interrupt, got exit=${String(result.exitCode)} signal=${String(result.signalCode)} stderr=${result.stderr.toString()}`,
      )
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

const untilLiveChild = (directory: string, runsDir: string) => Effect.gen(function* () {
  for (let attempt = 0; attempt < 80; attempt++) {
    const live = runKeysIn(runsDir).filter((key) => observeBootstrap(directory, key) === 'live')
    if (live.length > 0) return live
    yield* Effect.promise(() => Bun.sleep(25))
  }
  throw new Error('Timed out waiting for a live proposal-review child')
})

test('stopIntentProposal is registered with one model revision across its witnesses', () => {
  expect(registeredChecks(root)).toContain(check)
  const traces = kinds.map((kind) => fixture(kind))
  expect(new Set(traces.map(({ modelRevision }) => modelRevision)).size).toBe(1)
  expect(traces.every(({ states }) => states.length > 1)).toBe(true)
})

for (const kind of kinds) test(`${check} witness — ${kind}`, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const name = nameOfDatabase(journal.database)
    const runsDir = runArea(directory, name)
    const stopsDir = stopArea(directory, name)
    const killBootstrap = () =>
      Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(directory), 'kill-server'])

    yield* waitingFixReview(journal)
    try {
      // Launch the real proposal-review child through the shipped `projectRuns.review` path
      // so the assignment, run record and live tmux pane all come from production code.
      const launched = yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
      if (launched === null) throw new Error('Expected projectRuns.review to assign the pending fix proposal')
      const initialProject = launched.state
      expectConsistent(initialProject)

      const initialProposal = initialProject.proposals.get(proposalKey)
      if (!initialProposal || initialProposal.phase._tag !== 'Reviewing' || initialProposal.phase.assignment._tag !== 'Assigned')
        throw new Error('Expected the fix proposal review to be Assigned after launch')
      const initialQueuedIn = initialProposal.phase.assignment.queuedIn
      const baseline = initialProject.read

      const initialRunKeys = runKeysIn(runsDir)
      expect(initialRunKeys).toHaveLength(1)
      const initialRunKey = initialRunKeys[0]!
      expect(observeBootstrap(directory, initialRunKey)).toBe('live')
      expect(readProjectRun(directory, name, initialRunKey)).toMatchObject({
        _tag: 'Review',
        session: { _tag: 'Session', key: session.key },
        queuedIn: initialQueuedIn,
        line: { _tag: 'Proposal', key: proposalKey },
      })
      expect(stopKeysIn(stopsDir)).toEqual([])

      let interrupted = false
      let crashed = false
      let restopped = false
      let recovered = false
      let mutantDriftCaught = false

      const observe = (): Effect.Effect<ModelState, unknown> => Effect.gen(function* () {
        const project = yield* readOpenProject(journal)
        expectConsistent(project)

        const taskRecord = project.tasks.get(taskKey)
        if (!taskRecord || (taskRecord.phase._tag !== 'Raised' && taskRecord.phase._tag !== 'Dropped'))
          throw new Error('Unexpected task phase in stopIntentProposal bridge: ' + String(taskRecord?.phase._tag))
        const task: ModelState['task'] = taskRecord.phase._tag

        const proposal = project.proposals.get(proposalKey)
        if (!proposal) throw new Error('Missing fix proposal in stopIntentProposal bridge')
        let review: ModelState['review']
        if (proposal.phase._tag === 'Reviewing' && proposal.phase.assignment._tag === 'Assigned') {
          review = 'Assigned'
        } else if (proposal.phase._tag === 'Removed' ||
            (proposal.phase._tag === 'Reviewing' && proposal.phase.assignment._tag === 'Waiting')) {
          review = 'Waiting'
        } else {
          throw new Error('Unexpected proposal phase in stopIntentProposal bridge: ' + proposal.phase._tag)
        }

        const runKeys = runKeysIn(runsDir)
        for (const key of runKeys) {
          const run = readProjectRun(directory, name, key)
          expect(run).toMatchObject({
            _tag: 'Review',
            session: { _tag: 'Session', key: session.key },
            queuedIn: initialQueuedIn,
            line: { _tag: 'Proposal', key: proposalKey },
          })
        }
        const liveRuns = runKeys.filter((key) => observeBootstrap(directory, key) === 'live')
        const child: ModelState['child'] = liveRuns.length > 0
          ? 'Running'
          : runKeys.length > 0 || review === 'Assigned'
            ? 'Stopped'
            : 'None'

        const stopKeys = stopKeysIn(stopsDir)
        for (const key of stopKeys) {
          const intentRecord = decodeStopIntent(JSON.parse(readFileSync(join(stopsDir, 'stop-' + key + '.json'), 'utf8')))
          expect(intentRecord).toEqual({
            session: { _tag: 'Session', key: session.key },
            queuedIn: initialQueuedIn,
            line: { _tag: 'Task', key: taskKey },
          })
        }

        const stranded = !interrupted && review === 'Assigned' && child !== 'Running'
        return {
          task,
          review,
          child,
          intent: stopKeys.length > 0,
          interrupted,
          crashed,
          restopped,
          recovered,
          stranded,
        }
      })

      const trace = fixture(kind)
      expect(yield* observe()).toEqual(readModelState(trace.states[0]!.state))

      for (const [index, step] of trace.states.slice(1).entries()) {
        const expected = readModelState(step.state)
        switch (step.action) {
          case '': {
            expect(yield* journal.eventsAfter(baseline)).toEqual([])
            break
          }
          case 'drop': {
            const current = yield* readOpenProject(journal)
            const dropped = yield* submitThrough(
              journal,
              projectRuns(directory, journal, {}, undefined, withStaffBrief),
              dropInput(current.read),
            )
            expectConsistent(dropped.state)
            expect(dropped.state.tasks.get(taskKey)?.phase._tag).toBe('Dropped')
            expect(dropped.state.proposals.get(proposalKey)?.phase).toEqual({ _tag: 'Removed' })
            expect(stopKeysIn(stopsDir)).toEqual([])
            expect(runKeysIn(runsDir)).toEqual([])
            expect(observeBootstrap(directory, initialRunKey)).toBe('ended')
            break
          }
          case 'interrupt': {
            const pickedLanded = picked(step.picks.landed)
            if (typeof pickedLanded !== 'boolean')
              throw new Error('Expected boolean landed pick on stopIntentProposal interrupt step')
            const current = yield* readOpenProject(journal)
            const currentRuns = runKeysIn(runsDir)
            expect(currentRuns).toHaveLength(1)
            const targetKey = currentRuns[0]!

            interruptDropInSubprocess(directory, path, targetKey, dropInput(current.read), pickedLanded)
            crashed = true
            interrupted = true

            // The process died before committing: journal is untouched, and the real engine
            // persisted the durable stop intent BEFORE attempting to stop the child.
            expect(yield* journal.eventsAfter(baseline)).toEqual([])
            expect(stopKeysIn(stopsDir)).toHaveLength(1)
            expect(observeBootstrap(directory, targetKey)).toBe(pickedLanded ? 'ended' : 'live')

            if (kind === 'mutant') {
              const actual = yield* observe()
              expect(expected.intent).toBe(false)
              expect(actual.intent).toBe(true)
              expect(actual).toEqual({ ...expected, intent: true })
              expect(actual).not.toEqual(expected)
              mutantDriftCaught = true
            }
            break
          }
          case 'restart': {
            const liveBefore = runKeysIn(runsDir).filter((key) => observeBootstrap(directory, key) === 'live')
            const wasRunning = liveBefore.length > 0
            expect(stopKeysIn(stopsDir)).toHaveLength(1)

            // Restart reconciles the durable stop intent first (keeping the live child if
            // the stop never landed, or launching one fresh replacement if it did), never
            // stranding the Assigned proposal review.
            const reconciled = yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
            expect(reconciled).toBeNull()
            expect(stopKeysIn(stopsDir)).toEqual([])
            const liveAfterReconcile = yield* untilLiveChild(directory, runsDir)
            expect(liveAfterReconcile).toHaveLength(1)
            if (wasRunning) expect(liveAfterReconcile).toEqual(liveBefore)
            expect((yield* readOpenProject(journal)).proposals.get(proposalKey)?.phase).toMatchObject({
              _tag: 'Reviewing', assignment: { _tag: 'Assigned', queuedIn: initialQueuedIn },
            })

            // The owner's retry re-runs the drop with the live child, stops it, and commits
            // the task drop and proposal removal in one transaction.
            const current = yield* readOpenProject(journal)
            const retried = yield* submitThrough(
              journal,
              projectRuns(directory, journal, {}, undefined, withStaffBrief),
              dropInput(current.read),
            )
            expectConsistent(retried.state)
            interrupted = false
            recovered = retried.state.tasks.get(taskKey)?.phase._tag === 'Dropped' &&
              retried.state.proposals.get(proposalKey)?.phase._tag === 'Removed' &&
              stopKeysIn(stopsDir).length === 0 &&
              runKeysIn(runsDir).length === 0
            restopped = wasRunning && liveBefore.every((key) => observeBootstrap(directory, key) === 'ended')

            if (kind === 'mutant') {
              const actual = yield* observe()
              expect(expected.stranded).toBe(true)
              expect(expected.task).toBe('Raised')
              expect(expected.review).toBe('Assigned')
              expect(expected.child).toBe('Stopped')
              expect(actual).toEqual({
                task: 'Dropped',
                review: 'Waiting',
                child: 'None',
                intent: false,
                interrupted: false,
                crashed: true,
                restopped: true,
                recovered: true,
                stranded: false,
              })
              expect(actual).not.toEqual(expected)
            }
            break
          }
          default:
            throw new Error('Unknown stopIntentProposal action: ' + step.action)
        }

        const actual = yield* observe()
        if (mutantDriftCaught) {
          if (step.action === '') {
            expect(actual).toEqual({ ...expected, intent: true })
            expect(actual).not.toEqual(expected)
          }
          continue
        }
        expect({ step: index + 1, action: step.action, state: actual }).toEqual({
          step: index + 1, action: step.action, state: expected,
        })
      }

      const finalState = yield* observe()
      expect(finalState.task).toBe('Dropped')
      expect(finalState.review).toBe('Waiting')
      expect(finalState.child).toBe('None')
      expect(finalState.intent).toBe(false)
      expect(finalState.interrupted).toBe(false)
      expect(finalState.stranded).toBe(false)
      expect(runKeysIn(runsDir)).toEqual([])
      expect(stopKeysIn(stopsDir)).toEqual([])

      if (kind === 'success') {
        expect(finalState.crashed).toBe(false)
        expect(finalState.recovered).toBe(false)
        expect(finalState.restopped).toBe(false)
      }
      if (kind === 'fault') {
        expect(finalState.crashed).toBe(true)
        expect(finalState.recovered).toBe(true)
        expect(finalState.restopped).toBe(true)
      }
      if (kind === 'mutant') expect(mutantDriftCaught).toBe(true)
    } finally {
      killBootstrap()
    }
  }))),
), 60_000)
