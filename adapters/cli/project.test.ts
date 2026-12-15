import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { Effect, Schema } from 'effect'
import { Authority, submit } from '../../core/actions/project.ts'
import { assignProposalReview } from '../../core/actions/proposal.ts'
import { readOpenProject, startChild } from '../../core/actions/staff-session.ts'
import { recordTaskCommands } from '../../core/actions/task.ts'
import { runTaskCommands } from '../../core/effects/project-commands.ts'
import {
  ContractText, Direction, EventNumber, ProposalKey, Rationale, Staff, TaskKey, type Of, type Project,
} from '../../core/schema/project.ts'
import { digest, type Journal } from '../../core/services/project.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, subscription, withJournal,
} from '../../src/store/project.probe.ts'
import {
  acceptStaffing, cliProposal, direction, evidence, minorRisk, stagesAndRelations,
} from '../../src/store/proposal.probe.ts'
import {
  activateTasks, draftFor, promptDirection, resultInput, reviewAs, taskKey, toWorking,
} from '../../src/store/task.probe.ts'
import { bootstrapSocket } from '../live/bootstrap.ts'
import { liveTaskCommands } from '../live/task-commands.ts'
import { runProjectCli } from './project.ts'

const mixedDirection = (commandText: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [
      standard.rules[0]!,
      { ...standard.rules[0]!, name: 'Command check', brief: 'The command passes.', verification: { _tag: 'Command', text: commandText } },
    ],
  })),
})

test('work wait invokes ready-task command resumption to commit a captured command to Reviewing without re-running it', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, mixedDirection("printf 'once\\n' >> wait-count"))
    const reported = (yield* staffInput(journal, resultInput(working.state.read))).state
    const commands = liveTaskCommands(directory)
    const db = new Database(join(path, 'journal.db'))
    try {
      db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON project_event BEGIN SELECT RAISE(ABORT, 'lost write'); END")
      expect(yield* Effect.result(runTaskCommands(journal, taskKey, commands)))
        .toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
      db.exec('DROP TRIGGER interrupted')
      expect(yield* journal.eventsAfter(reported.read)).toEqual([])
      const printed: string[] = []
      const status = yield* Effect.promise(() => runProjectCli(['wait'], {
        cwd: directory, isTTY: true, env: { ...process.env },
        out: (text) => printed.push(text), err: (text) => printed.push(text),
      }))
      expect(status).toBe(0)
      const after = yield* readOpenProject(journal)
      expect(after.tasks.get(taskKey)?.phase).toMatchObject({
        _tag: 'Reviewing',
        assignment: { _tag: 'Waiting' },
        outcomes: [{ evidence: { observed: { _tag: 'CommandOutput', exit: 0, stdout: '' } } }],
      })
      expect(readFileSync(join(directory, 'wait-count'), 'utf8')).toBe('once\n')
    } finally { db.close() }
  })))), 30_000)

const parentKey = TaskKey.make('task:sample')
const first = TaskKey.make('task:first')
const second = TaskKey.make('task:second')
const selected = Schema.decodeUnknownSync(Direction)({
  ...direction,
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
const approve = (journal: Journal, project: Project, key: string) => Effect.gen(function* () {
  const proposal = ProposalKey.make('proposal:' + key)
  const line = { line: 'Proposal', key: proposal } as const
  const value = { _tag: 'Contract' as const, promises: promises(String(proposal)), basis: { _tag: 'None' as const } }
  const subject = { _tag: 'Contract' as const, parent: parentKey }
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
  }, { _tag: 'Staff' as const, session })
  const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value } },
    { _tag: 'Staff' as const, session })
  const record = submitted.state.proposals.get(proposal)
  if (!record) throw new Error('Missing contract proposal')
  const assigned = (yield* assignProposalReview(journal, record, session, submitted.state.read)).state
  const phase = assigned.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected the contract review')
  return (yield* cliProposal(journal, assigned, {
    read: assigned.read, line: 'Proposal', key: proposal, move: 'review',
    input: { facts: evidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review' as const, session, line: 'Proposal', key: proposal, queuedIn: phase.assignment.queuedIn })).state
})
const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) => Effect.gen(function* () {
  let state = (yield* staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })).state
  state = (yield* staffInput(journal, {
    line: 'Task', key, read: state.read, move: 'next',
    input: {
      attempt: 1, answer: 'Checked result',
      files: [{
        path: 'first.txt',
        image: { _tag: 'Present' as const, contents: '7\n8' },
        changed: [{ first: 1, last: 1 }],
      }],
    },
  })).state
  state = (yield* recordTaskCommands(journal, key, state.read, [])).state
  const child = yield* startChild(journal, state, key, session, 'Review')
  return (yield* submit(journal, {
    line: 'Task', key, read: child.state.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(child.state, { line: 'Task', key })) }))).state
})
const queuedReplacementRecheck = (journal: Journal) => Effect.gen(function* () {
  let state = yield* shellProjectFor(journal)
  state = yield* openParent(journal, state)
  state = yield* approve(journal, state, 'v1')
  state = yield* finishPart(journal, state, first)
  state = yield* approve(journal, state, 'v2')
  state = (yield* recordTaskCommands(journal, first, state.read, [])).state
  state = (yield* startChild(journal, state, first, session, 'Review')).state
  state = (yield* staffInput(journal, {
    read: state.read, line: 'Task', key: second, move: 'drop',
    input: { why: Rationale.make('Focus on the first part recheck.'), found: { _tag: 'None' } },
  })).state
  state = yield* approve(journal, state, 'v3')
  return (yield* recordTaskCommands(journal, first, state.read, [])).state
})
const runArea = (dir: string) => join(dir, '.work', 'test', 'project-runs')
const runToken = (run: string) => 'run.' + run + '.' + '8'.repeat(64)
const writeRun = (dir: string, key: string, record: object) => {
  const area = runArea(dir)
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, key + '.json'), JSON.stringify(record))
  const socket = bootstrapSocket(dir)
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', socket, ...args])
  for (const name of ['boot-' + key, 'boot-' + session.key.slice('session:'.length)]) {
    if (mux('has-session', '-t', '=' + name).exitCode === 0) continue
    const running = mux('new-session', '-d', '-s', name, 'sleep 90')
    if (running.exitCode !== 0) throw new Error('Could not start the fake pane ' + name)
  }
  return () => { mux('kill-server') }
}
const cli = (dir: string, token: string, args: readonly string[]) => {
  const printed: string[] = []
  return runProjectCli(args, {
    cwd: dir, isTTY: true,
    env: { ...process.env, ARISTOTELES_TOKEN: token },
    out: (text) => printed.push(text), err: (text) => printed.push(text),
  }).then((status) => ({ status, printed: printed.join('\n') }))
}

test('work wait opens a fresh task review for a queued prompt-only replacement recheck', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const queued = yield* queuedReplacementRecheck(journal)
    const staffKey = session.key.slice('session:'.length)
    const staffToken = runToken(staffKey)
    const kill = writeRun(directory, staffKey, {
      _tag: 'Staff', session: { _tag: 'Session', key: session.key },
      verifier: digest(staffToken), proof: digest('proof'),
    })
    try {
      const waited = yield* Effect.promise(() => cli(directory, staffToken, ['wait', '--on=' + queued.read]))
      expect(waited.status).toBe(0)
      expect(waited.printed).toContain('Opened a fresh task review.')
      expect((yield* readOpenProject(journal)).tasks.get(first)?.phase).toMatchObject({
        _tag: 'Reviewing', basis: { _tag: 'Recheck' }, assignment: { _tag: 'Assigned' },
      })
    } finally { kill() }
  })))), 60_000)

test('work wait with a review credential prints Recheck of Done for an assigned replacement recheck', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const queued = yield* queuedReplacementRecheck(journal)
    const dispatched = (yield* startChild(journal, queued, first, session, 'Review')).state
    const phase = dispatched.tasks.get(first)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned replacement recheck')
    const reviewKey = '8'.repeat(32)
    const reviewToken = runToken(reviewKey)
    const kill = writeRun(directory, reviewKey, {
      _tag: 'Review', session: { _tag: 'Session', key: session.key },
      verifier: digest(reviewToken), queuedIn: phase.assignment.queuedIn as Of<typeof EventNumber>,
      line: { _tag: 'Task', key: first },
    })
    try {
      const brief = yield* Effect.promise(() => cli(directory, reviewToken, ['wait', '--on=' + dispatched.read]))
      expect(brief.status).toBe(0)
      expect(brief.printed).toContain('Recheck of Done')
    } finally { kill() }
  })))), 60_000)
