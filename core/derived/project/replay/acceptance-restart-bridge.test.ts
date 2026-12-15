// Bridge for the registered `acceptanceRestart` model check: an acceptance stops the open
// recheck's child before it appends. If the process dies between the confirmed stop and the
// append, the restart gives the same assignment exactly one fresh child and appends nothing
// (no release, no `back`, old guidance stays accepted), and the owner's acceptance can still
// run on the read the journal held. The mutant drops `singleReplacement` so the restart
// starts two children; the real `projectRuns` reconciler starts one child and catches that drift.
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { chmodSync, existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Effect, Schema } from 'effect'
import { bootstrapSocket, observeBootstrap } from '../../../../adapters/live/bootstrap.ts'
import { projectRuns, readProjectRun } from '../../../../adapters/live/project-runs.ts'
import { withStaffBrief } from '../../../../adapters/words/project.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, subscription, withJournal,
} from '../../../../src/store/project.probe.ts'
import {
  acceptStaffing, cliProposal, direction, evidence, minorRisk, stagesAndRelations,
} from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, reviewAs } from '../../../../src/store/task.probe.ts'
import { Authority, CommitSubmission, submit, type AuthenticatedActor } from '../../../actions/project.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  ContractText, Direction, ProposalKey, Staff, TaskKey, staffedIn, taskPromptCriteria,
  type EventNumber, type Of, type Project, type ProjectName,
} from '../../../schema/project.ts'
import { nameOfDatabase, runArea, stopArea, type Journal } from '../../../services/project.ts'
import { expectConsistent } from './derivation.probe.ts'
import { integer, readTrace, record, registeredChecks } from './driver.ts'
import type { Plain } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const check = 'acceptanceRestart'
const kinds = ['success', 'fault', 'mutant'] as const

const fixture = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

const parentKey = TaskKey.make('task:sample')
const first = TaskKey.make('task:first')
const v2Key = ProposalKey.make('proposal:v2')
const v3Key = ProposalKey.make('proposal:v3')

const selected = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction',
  name: 'Write a document',
  summary: { lead: 'Show the evidence', points: ['Each result names its evidence.'] },
  brief: 'A direction with a scoped rule.',
  source: { _tag: 'Company', repository: 'https://example.test/directions', commit: 'a'.repeat(40), folder: 'docs' },
  ...stagesAndRelations(direction, [{ name: 'Write', role: host.key }]),
  standards: [],
})

const shellStaff = Schema.decodeUnknownSync(Staff)({ ...staff, launch: 'sh -c "sleep 90"' })

const part = (key: string) => ({
  task: TaskKey.make('task:' + key),
  name: 'Part ' + key,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.',
  reviewer: 'role:pipeline',
  labels: [],
  artifact: { _tag: 'None' as const },
  stage: 'Write',
  order: { _tag: 'Parallel' as const },
  why: 'This part runs beside its sibling under the parent’s contract.',
})

const promises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
  ContractText.make(`${version}: the later part reports the integrated change to the parent review.`),
]

const ModelStateSchema = Schema.Struct({
  phase: Schema.Literals(['Reviewing', 'Working', 'Done']),
  accepted: Schema.Literals(['V2', 'V3']),
  assignment: Schema.Literals(['Waiting', 'Assigned']),
  child: Schema.Literals(['Running', 'Stopped', 'None']),
  journal: Schema.Array(Schema.Literals(['Accepted', 'Released', 'Back'])),
  replaced: Schema.Number,
  crashed: Schema.Boolean,
  interrupted: Schema.Boolean,
})
type ModelState = Of<typeof ModelStateSchema>
const decodeModelState = Schema.decodeUnknownSync(ModelStateSchema)

const readModelState = (raw: Readonly<Record<string, Plain>>): ModelState => {
  const row = record(raw)
  return decodeModelState({ ...row, replaced: integer(row.replaced) })
}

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

const taskReviewRunKeys = (
  directory: string, name: ProjectName, taskKey: Of<typeof TaskKey>, queuedIn?: Of<typeof EventNumber>,
): readonly string[] =>
  runKeysIn(runArea(directory, name)).filter((key) => {
    const run = readProjectRun(directory, name, key)
    return run._tag === 'Review' && run.line._tag === 'Task' && run.line.key === taskKey &&
      (queuedIn === undefined || run.queuedIn === queuedIn)
  })

const liveTaskReviewRunKeys = (
  directory: string, name: ProjectName, taskKey: Of<typeof TaskKey>, queuedIn?: Of<typeof EventNumber>,
): readonly string[] =>
  taskReviewRunKeys(directory, name, taskKey, queuedIn).filter((key) => observeBootstrap(directory, key) === 'live')

const untilLiveTaskReviewRuns = (
  directory: string, name: ProjectName, taskKey: Of<typeof TaskKey>, queuedIn: Of<typeof EventNumber>,
) => Effect.gen(function* () {
  for (let index = 0; index < 80; index++) {
    const live = liveTaskReviewRunKeys(directory, name, taskKey, queuedIn)
    if (live.length > 0) return live
    yield* Effect.promise(() => Bun.sleep(25))
  }
  throw new Error('Timed out waiting for the live task review child')
})

const shellProjectFor = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [], shellStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[shellStaff.key, shellStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  return yield* activateTasks(journal, staffed, selected)
})

const openParent = (journal: Journal, project: Project) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, parentKey, host, pipeline)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: {
      _tag: 'Partition', ...draft,
      partition: {
        why: 'Run the independent parts together.',
        reviewFit: 'The handoff fits one review.',
        parts: [part('first'), part('second')],
      },
    },
  })).state
})

const submitContract = (journal: Journal, project: Project, proposal: Of<typeof ProposalKey>) =>
  Effect.gen(function* () {
    const line = { line: 'Proposal', key: proposal } as const
    const value = { _tag: 'Contract' as const, promises: promises(String(proposal)), basis: { _tag: 'None' as const } }
    const subject = { _tag: 'Contract' as const, parent: parentKey }
    const drafted = yield* cliProposal(journal, project, {
      ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
    }, { _tag: 'Staff' as const, session })
    return (yield* cliProposal(journal, drafted.state, {
      ...line, move: 'submit', input: { value },
    }, { _tag: 'Staff' as const, session })).state
  })

const approveContract = (journal: Journal, directory: string, project: Project, key: string) =>
  Effect.gen(function* () {
    const proposal = ProposalKey.make('proposal:' + key)
    yield* submitContract(journal, project, proposal)
    const assigned = yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
    if (!assigned) throw new Error('Expected contract review assignment for ' + key)
    const phase = assigned.state.proposals.get(proposal)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
      throw new Error('Expected assigned contract review for ' + key)
    const accepted = (yield* cliProposal(journal, assigned.state, {
      read: assigned.state.read, line: 'Proposal', key: proposal, move: 'review',
      input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
    }, { _tag: 'Review' as const, session, line: 'Proposal', key: proposal, queuedIn: phase.assignment.queuedIn })).state
    // Retire the finished proposal review child so only active children stay live.
    yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
    return accepted
  })

const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) => Effect.gen(function* () {
  let state = (yield* staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })).state
  state = (yield* staffInput(journal, {
    line: 'Task', key, read: state.read, move: 'next',
    input: {
      attempt: 1,
      answer: 'Checked result',
      files: [{ path: 'first.txt', image: { _tag: 'Present' as const, contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }],
    },
  })).state
  state = (yield* recordTaskCommands(journal, key, state.read, [])).state
  const child = yield* startChild(journal, state, key, session, 'Review')
  return (yield* submit(journal, {
    line: 'Task', key, read: child.state.read, move: 'review', input: { findings: { outcomes: [], notes: [] } },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(child.state, { line: 'Task', key })) }))).state
})

const reviewFacts = (project: Project, key: Of<typeof TaskKey>) => {
  const task = project.tasks.get(key)
  if (!task) throw new Error('Missing reviewed task')
  return {
    outcomes: taskPromptCriteria(project, task).map((criterion) => ({
      _tag: 'Holds' as const,
      criterion,
      evidence: {
        source: { _tag: 'None' as const },
        observed: { _tag: 'Quote' as const, file: 'first.txt', text: '7', lines: { first: 1, last: 1 } },
      },
    })),
    notes: [],
  }
}

const submitThrough = (
  journal: Journal,
  commitSubmission: typeof CommitSubmission.Service,
  input: unknown,
  actor: AuthenticatedActor,
) =>
  submit(journal, input).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(actor) }),
    Effect.provideService(CommitSubmission, commitSubmission),
  )

test('acceptanceRestart witness fixtures share one registered model revision', () => {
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
    const db = new Database(join(path, 'journal.db'))

    try {
      // Build the initial state: contract V2 accepted, task `first` rechecking V2 with a real
      // live review child, and contract V3 pending review under its own live proposal review child.
      let state = yield* shellProjectFor(journal)
      state = yield* openParent(journal, state)
      state = yield* approveContract(journal, directory, state, 'v1')
      state = yield* finishPart(journal, state, first)
      state = yield* approveContract(journal, directory, state, 'v2')
      state = (yield* recordTaskCommands(journal, first, state.read, [])).state

      const launchedTaskReview = yield* projectRuns(directory, journal, {}, undefined, withStaffBrief)
        .sessions.child(session.key, first, 'Review', staffedIn(state))
      state = launchedTaskReview.state

      const initialTaskPhase = state.tasks.get(first)?.phase
      if (initialTaskPhase?._tag !== 'Reviewing' || initialTaskPhase.assignment._tag !== 'Assigned')
        throw new Error('Expected assigned V2 recheck on first')
      const initialQueuedIn = initialTaskPhase.assignment.queuedIn
      const initialLiveChildren = yield* untilLiveTaskReviewRuns(directory, name, first, initialQueuedIn)
      expect(initialLiveChildren).toHaveLength(1)
      const initialChildKey = initialLiveChildren[0]!

      state = yield* submitContract(journal, state, v3Key)
      const assignedV3 = yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
      if (!assignedV3) throw new Error('Expected V3 contract proposal review assignment')
      state = assignedV3.state
      const v3Phase = state.proposals.get(v3Key)?.phase
      if (v3Phase?._tag !== 'Reviewing' || v3Phase.assignment._tag !== 'Assigned')
        throw new Error('Expected assigned V3 contract review')
      const v3Actor: AuthenticatedActor = {
        _tag: 'Review',
        session,
        line: 'Proposal',
        key: v3Key,
        queuedIn: v3Phase.assignment.queuedIn,
      }

      const baseline = state.read
      let lastRead = baseline
      let crashed = false
      let mutantDriftCaught = false
      const replacedChildKeys = new Set<string>()

      const observe = (): Effect.Effect<ModelState, unknown> => Effect.gen(function* () {
        const project = yield* readOpenProject(journal)
        expectConsistent(project)

        const v2Proposal = project.proposals.get(v2Key)
        const v3Proposal = project.proposals.get(v3Key)
        if (v2Proposal?.phase._tag !== 'Accepted')
          throw new Error('Expected V2 contract proposal to remain Accepted')
        const accepted: ModelState['accepted'] = v3Proposal?.phase._tag === 'Accepted' ? 'V3' : 'V2'

        const task = project.tasks.get(first)
        if (!task) throw new Error('Missing task first')
        const phaseTag = task.phase._tag
        if (phaseTag !== 'Reviewing' && phaseTag !== 'Working' && phaseTag !== 'Done')
          throw new Error('Unexpected acceptanceRestart task phase: ' + phaseTag)

        const assignment: ModelState['assignment'] =
          task.phase._tag === 'Reviewing' ? task.phase.assignment._tag : 'Waiting'

        let child: ModelState['child']
        if (task.phase._tag === 'Reviewing') {
          const live = liveTaskReviewRunKeys(directory, name, first, task.phase.assignment.queuedIn)
          child = live.length > 0 ? 'Running' : 'Stopped'
        } else {
          expect(taskReviewRunKeys(directory, name, first)).toEqual([])
          child = 'None'
        }

        const events = yield* journal.eventsAfter(baseline)
        const projectedMoves: Array<ModelState['journal'][number]> = []
        for (const event of events) {
          if (event.line === 'Proposal' && event.key === v3Key && event.move === 'next')
            projectedMoves.push('Accepted')
          else if (event.line === 'Task' && event.key === first && event.move === 'release')
            projectedMoves.push('Released')
          else if (event.line === 'Task' && event.key === first && event.move === 'back')
            projectedMoves.push('Back')
        }

        return {
          phase: phaseTag,
          accepted,
          assignment,
          child,
          journal: projectedMoves,
          replaced: replacedChildKeys.size,
          crashed,
          interrupted: stopKeysIn(stopsDir).length > 0,
        }
      })

      const trace = fixture(kind)
      expect(yield* observe()).toEqual(readModelState(trace.states[0]!.state))

      for (const [index, step] of trace.states.slice(1).entries()) {
        const expected = readModelState(step.state)
        switch (step.action) {
          case '': {
            expect((yield* readOpenProject(journal)).read).toBe(lastRead)
            break
          }
          case 'stopCrash': {
            const current = yield* readOpenProject(journal)
            expect(current.read).toBe(baseline)
            const activeChildren = liveTaskReviewRunKeys(directory, name, first, initialQueuedIn)
            expect(activeChildren).toEqual([initialChildKey])
            expect(stopKeysIn(stopsDir)).toEqual([])

            const runs = projectRuns(directory, journal, {}, undefined, withStaffBrief)
            // Crash right between the confirmed stop (which writes the durable stop intent, kills
            // the live review child and removes its run file) and the journal append: making
            // `runsDir` read-only at the commit boundary prevents in-process restore, leaving the
            // exact on-disk crash state for the restart reconciler.
            const interruptedCommit: typeof CommitSubmission.Service = (request, actor, commit, preview) =>
              runs.commitSubmission(
                request,
                actor,
                Effect.andThen(Effect.sync(() => chmodSync(runsDir, 0o500)), commit),
                preview,
              )

            db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON project_event BEGIN SELECT RAISE(ABORT, 'lost write'); END")
            try {
              const failed = yield* Effect.result(submitThrough(journal, interruptedCommit, {
                read: current.read,
                line: 'Proposal',
                key: v3Key,
                move: 'review',
                input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
              }, v3Actor))
              expect(failed._tag).toBe('Failure')
            } finally {
              db.exec('DROP TRIGGER IF EXISTS interrupted')
              if (existsSync(runsDir)) chmodSync(runsDir, 0o700)
            }

            crashed = true
            expect(observeBootstrap(directory, initialChildKey)).not.toBe('live')
            expect(taskReviewRunKeys(directory, name, first)).toEqual([])
            expect(stopKeysIn(stopsDir)).toHaveLength(1)
            expect(yield* journal.eventsAfter(baseline)).toEqual([])
            break
          }
          case 'replace': {
            yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
            const replacement = yield* untilLiveTaskReviewRuns(directory, name, first, initialQueuedIn)
            for (const key of taskReviewRunKeys(directory, name, first, initialQueuedIn)) {
              if (key !== initialChildKey) replacedChildKeys.add(key)
            }

            expect(stopKeysIn(stopsDir)).toEqual([])
            expect(yield* journal.eventsAfter(baseline)).toEqual([])
            expect((yield* readOpenProject(journal)).read).toBe(baseline)
            expect(replacement).toHaveLength(1)
            expect(replacement[0]).not.toBe(initialChildKey)

            if (kind === 'mutant') {
              // Even a second restart reconciliation pass starts no duplicate child and appends nothing.
              yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
              for (const key of taskReviewRunKeys(directory, name, first, initialQueuedIn)) {
                if (key !== initialChildKey) replacedChildKeys.add(key)
              }
              expect(taskReviewRunKeys(directory, name, first, initialQueuedIn)).toHaveLength(1)
              expect(liveTaskReviewRunKeys(directory, name, first, initialQueuedIn)).toHaveLength(1)
              expect(yield* journal.eventsAfter(baseline)).toEqual([])

              const actual = yield* observe()
              expect(expected.replaced).toBe(2)
              expect(actual.replaced).toBe(1)
              expect(actual.accepted).toBe('V2')
              expect(actual.journal).toEqual([])
              expect(actual.interrupted).toBe(false)
              expect(actual).not.toEqual(expected)
              mutantDriftCaught = true
            }
            break
          }
          case 'accept': {
            const current = yield* readOpenProject(journal)
            expect(current.read).toBe(baseline)
            const activeChildren = liveTaskReviewRunKeys(directory, name, first, initialQueuedIn)
            expect(activeChildren).toHaveLength(1)
            const activeChildKey = activeChildren[0]!

            const runs = projectRuns(directory, journal, {}, undefined, withStaffBrief)
            const accepted = yield* submitThrough(journal, runs.commitSubmission, {
              read: current.read,
              line: 'Proposal',
              key: v3Key,
              move: 'review',
              input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
            }, v3Actor)

            expect(observeBootstrap(directory, activeChildKey)).not.toBe('live')
            expect(taskReviewRunKeys(directory, name, first)).toEqual([])
            expect(stopKeysIn(stopsDir)).toEqual([])

            const appended = (yield* journal.eventsAfter(baseline)).map((event) => [event.line, event.move])
            expect(appended).toEqual([['Proposal', 'next'], ['Task', 'release'], ['Task', 'recheck']])

            // The prompt-only V3 replacement recheck records its empty command list and enters
            // the review queue as Reviewing / Waiting.
            const queued = (yield* recordTaskCommands(journal, first, accepted.state.read, [])).state
            expect(queued.tasks.get(first)?.phase).toMatchObject({
              _tag: 'Reviewing',
              basis: { _tag: 'Recheck' },
              assignment: { _tag: 'Waiting' },
            })
            break
          }
          case 'dispatch': {
            const current = yield* readOpenProject(journal)
            const dispatched = yield* projectRuns(directory, journal, {}, undefined, withStaffBrief)
              .sessions.child(session.key, first, 'Review', staffedIn(current))
            const reviewing = dispatched.state.tasks.get(first)?.phase
            if (reviewing?._tag !== 'Reviewing' || reviewing.assignment._tag !== 'Assigned')
              throw new Error('Expected dispatched V3 task review')
            expect(reviewing.assignment.queuedIn).not.toBe(initialQueuedIn)
            const liveV3 = yield* untilLiveTaskReviewRuns(directory, name, first, reviewing.assignment.queuedIn)
            expect(liveV3).toHaveLength(1)
            break
          }
          case 'report': {
            const current = yield* readOpenProject(journal)
            const reviewing = current.tasks.get(first)?.phase
            if (reviewing?._tag !== 'Reviewing' || reviewing.assignment._tag !== 'Assigned')
              throw new Error('Expected assigned V3 review before report')
            const runs = projectRuns(directory, journal, {}, undefined, withStaffBrief)
            const done = yield* submitThrough(journal, runs.commitSubmission, {
              read: current.read,
              line: 'Task',
              key: first,
              move: 'review',
              input: { findings: reviewFacts(current, first) },
            }, {
              _tag: 'Review',
              session,
              line: 'Task',
              key: first,
              queuedIn: reviewing.assignment.queuedIn,
            })
            expect(done.state.tasks.get(first)?.phase._tag).toBe('Done')
            // Reconcile retires the completed task review child cleanly without appending events.
            const afterReport = done.state.read
            yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
            expect(yield* journal.eventsAfter(afterReport)).toEqual([])
            expect(taskReviewRunKeys(directory, name, first)).toEqual([])
            break
          }
          default:
            throw new Error('Unknown acceptanceRestart action: ' + step.action)
        }

        if (mutantDriftCaught) break
        const actual = yield* observe()
        expect({ step: index + 1, action: step.action, state: actual }).toEqual({
          step: index + 1, action: step.action, state: expected,
        })
        lastRead = (yield* readOpenProject(journal)).read
      }

      const finalState = yield* observe()
      if (kind === 'success') {
        expect(finalState).toEqual({
          phase: 'Done',
          accepted: 'V3',
          assignment: 'Waiting',
          child: 'None',
          journal: ['Accepted', 'Released'],
          replaced: 0,
          crashed: false,
          interrupted: false,
        })
      }
      if (kind === 'fault') {
        expect(finalState).toEqual({
          phase: 'Done',
          accepted: 'V3',
          assignment: 'Waiting',
          child: 'None',
          journal: ['Accepted', 'Released'],
          replaced: 1,
          crashed: true,
          interrupted: false,
        })
      }
      if (kind === 'mutant') {
        expect(mutantDriftCaught).toBe(true)
        expect(finalState.replaced).toBe(1)
        expect(taskReviewRunKeys(directory, name, first, initialQueuedIn)).toHaveLength(1)
      }
    } finally {
      db.exec('DROP TRIGGER IF EXISTS interrupted')
      if (existsSync(runsDir)) chmodSync(runsDir, 0o700)
      db.close()
      killBootstrap()
    }
  }))),
), 60_000)
