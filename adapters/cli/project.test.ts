import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../../core/actions/project.ts'
import { assignProposalReview } from '../../core/actions/proposal.ts'
import { readOpenProject, startChild } from '../../core/actions/staff-session.ts'
import { recordTaskCommands } from '../../core/actions/task.ts'
import { runTaskCommands } from '../../core/effects/project-commands.ts'
import {
  ContractText, Direction, EventNumber, ProposalKey, Rationale, ReadPosition, Staff, TaskKey, taskReviewCriteria,
  type LiveSession, type Of, type Project,
} from '../../core/schema/project.ts'
import { digest, journalGuidance, type Journal } from '../../core/services/project.ts'
import { hostTaskGroups, nextHostReview } from '../../core/state/host-review.ts'
import { fold, foldWithHistory } from '../../core/state/project.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, subscription, withJournal,
} from '../../src/store/project.probe.ts'
import {
  acceptStaffing, cliProposal, direction, evidence, minorRisk, stagesAndRelations,
} from '../../src/store/proposal.probe.ts'
import { maker } from '../../src/store/staff-session.probe.ts'
import {
  activateTasks, draftFor, promptDirection, resultInput, reviewAs, taskKey, toWorking,
} from '../../src/store/task.probe.ts'
import { bootstrapSocket } from '../live/bootstrap.ts'
import { liveTaskCommands } from '../live/task-commands.ts'
import { reviewMembers, runProjectCli, taskReviewWaitText } from './project.ts'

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
    input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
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
    line: 'Task', key, read: child.state.read, move: 'review', input: { findings: { outcomes: [], notes: [] } },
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

const groupHostStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, roles: [host.key], subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] },
})
const groupQueueStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, key: 'staff:queue', roles: [maker.key], subagents: { _tag: 'None' },
})
const groupPipelineStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, key: 'staff:pipeline', roles: [pipeline.key],
  subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] },
})
const groupStagedDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [1, 2, 3, 4].map((index) => ({
    name: 'Stage ' + index, role: host.key, reviewer: maker.key,
  }))),
})
const taskLineOf = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)

const readyGroupProject = (path: string) => Effect.gen(function* () {
  const journal = yield* open(path)
  const created = yield* create(journal, [maker], groupHostStaff)
  const staffed = yield* acceptStaffing(journal, created.state, {
    staff: new Map([[groupHostStaff.key, groupHostStaff], [groupQueueStaff.key, groupQueueStaff], [groupPipelineStaff.key, groupPipelineStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const started = yield* activateTasks(journal, staffed, groupStagedDirection)
  const live = started.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Missing bound host session')
  return { journal, project: started, live }
})

const queueGroupTask = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession) =>
  Effect.gen(function* () {
    let state = (yield* staffInput(journal, { read: project.read, ...taskLineOf(key), move: 'next', input: {} }, live)).state
    state = (yield* staffInput(journal, { read: state.read, ...taskLineOf(key), move: 'next', input: {
      attempt: 1, answer: 'Result',
      files: [{ path: key + '.txt', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } }, live)).state
    return (yield* recordTaskCommands(journal, key, state.read, [])).state
  })

const groupFindings = (project: Project, key: Of<typeof TaskKey>, file = key + '.txt') => {
  const task = project.tasks.get(key)
  if (!task) throw new Error('Missing reviewed task')
  const evidence = {
    source: { _tag: 'None' as const },
    observed: { _tag: 'Quote', file, lines: { first: 1, last: 1 }, text: '7' },
  } as const
  return {
    outcomes: taskReviewCriteria(project, task).map((criterion) => criterion._tag === 'Rule'
      ? { _tag: 'Holds', criterion, evidence }
      : criterion._tag === 'Standard' ? { _tag: 'Holds', criterion, evidence }
        : { _tag: 'Holds', criterion, evidence }),
    notes: [],
  }
}

const groupPartition = (parts: readonly Of<typeof TaskKey>[], project: Project, parent: Of<typeof TaskKey>) => {
  const { key: ignored, ...draft } = draftFor(project, parent, host, maker)
  return {
    ...draft, _tag: 'Partition' as const,
    partition: {
      why: 'Place the work with the staff who do it.',
      reviewFit: 'The result fits one review.',
      parts: parts.map((task) => ({
        task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
        brief: 'Complete the part.', reviewer: draft.reviewer, labels: [],
        artifact: { _tag: 'None' as const }, stage: 'Stage 1',
        order: { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
      })),
    },
  }
}

const submitGroupReview = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession,
  members: readonly { task: Of<typeof TaskKey>; findings: unknown }[],
) => Effect.gen(function* () {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing group assignment')
  const actor = { _tag: 'Review', session: live, ...taskLineOf(key), queuedIn: phase.assignment.queuedIn } as const
  return (yield* submit(journal, {
    read: project.read, ...taskLineOf(key), move: 'review', input: { members },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))).state
})

const assignedReviewGroup = (path: string) => Effect.gen(function* () {
  const { journal, project: base, live } = yield* readyGroupProject(path)
  const sa = TaskKey.make('task:group-parent')
  const ra1 = TaskKey.make('task:group-ra1')
  const ra2 = TaskKey.make('task:group-ra2')
  let state = (yield* ownerInput(journal, {
    read: base.read, ...taskLineOf(sa), move: 'open', input: groupPartition([ra1, ra2], base, sa),
  })).state
  state = yield* queueGroupTask(journal, state, ra1, live)
  state = yield* queueGroupTask(journal, state, ra2, live)
  state = (yield* startChild(journal, state, ra1, live, 'Review')).state
  const phase = state.tasks.get(ra1)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Expected assignment')
  return { journal, live, state, ra1, ra2, token: phase.assignment.queuedIn }
})

const stoppingGroupHead = (path: string) => Effect.gen(function* () {
  const { journal, project: base, live } = yield* readyGroupProject(path)
  const a = TaskKey.make('task:stop-a')
  const b = TaskKey.make('task:stop-b')
  const childA = TaskKey.make('task:stop-child-a')
  const childB = TaskKey.make('task:stop-child-b')
  const pa = yield* ownerInput(journal, { ...taskLineOf(a), read: base.read, move: 'open', input: groupPartition([childA], base, a) })
  const pb = yield* ownerInput(journal, { ...taskLineOf(b), read: pa.state.read, move: 'open', input: groupPartition([childB], pa.state, b) })
  let state = yield* queueGroupTask(journal, pb.state, childA, live)
  state = yield* queueGroupTask(journal, state, childB, live)
  state = (yield* startChild(journal, state, childA, live, 'Review')).state
  state = yield* submitGroupReview(journal, state, childA, live, [
    { task: childA, findings: groupFindings(state, childA) }, { task: childB, findings: groupFindings(state, childB) },
  ])
  state = (yield* startChild(journal, state, a, live, 'Review')).state
  const head = state.tasks.get(a)?.phase
  if (head?._tag !== 'Reviewing' || head.assignment._tag !== 'Assigned') throw new Error('Expected the group head')
  const token = head.assignment.queuedIn
  const asked = yield* ownerInput(journal, {
    ...taskLineOf(a), read: state.read, move: 'drop', input: { why: 'No longer needed.' },
  })
  return { journal, live, state: asked.state, a, b, token, read: asked.state.read }
})

const runCli = (dir: string, token: string, args: readonly string[]) => {
  const out: string[] = []
  const err: string[] = []
  return runProjectCli(args, {
    cwd: dir, isTTY: true,
    env: { ...process.env, ARISTOTELES_TOKEN: token },
    out: (text) => out.push(text), err: (text) => err.push(text),
  }).then((status) => ({ status, out: out.join('\n'), err: err.join('\n') }))
}

const mountReviewRun = (dir: string, live: LiveSession, task: Of<typeof TaskKey>, queuedIn: Of<typeof EventNumber>) => {
  const reviewKey = '2'.repeat(32)
  const reviewToken = runToken(reviewKey)
  const kill = writeRun(dir, reviewKey, {
    _tag: 'Review', session: { _tag: 'Session', key: live.key },
    verifier: digest(reviewToken), queuedIn,
    line: { _tag: 'Task', key: task },
  })
  return { reviewToken, kill }
}

test('work wait with a group review credential lists every member of the assigned review group', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    const { live, ra1, ra2, token } = yield* assignedReviewGroup(path)
    const { reviewToken, kill } = mountReviewRun(dir, live, ra1, token)
    try {
      const wait = yield* Effect.promise(() => runCli(dir, reviewToken, ['wait']))
      expect(wait.status).toBe(0)
      expect(wait.out).toContain('members: ' + ra1 + ', ' + ra2)
    } finally { kill() }
  })))), 60_000)

test('work review refuses a head-only findings file for an assigned review group', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    const { journal, live, state, ra1, token } = yield* assignedReviewGroup(path)
    writeFileSync(join(dir, 'head-only.yaml'), Bun.YAML.stringify(groupFindings(state, ra1)))
    const { reviewToken, kill } = mountReviewRun(dir, live, ra1, token)
    try {
      const partial = yield* Effect.promise(() =>
        runCli(dir, reviewToken, ['review', ra1, '--on=' + state.read, '--file=head-only.yaml']))
      expect(partial.status).toBe(1)
      expect(partial.err).toContain('one set of findings for every member')
      expect(yield* journal.eventsAfter(state.read)).toEqual([])
    } finally { kill() }
  })))), 60_000)

test('work review with a full group file completes every member in one append', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    const { journal, live, state, ra1, ra2, token } = yield* assignedReviewGroup(path)
    writeFileSync(join(dir, 'full.yaml'), Bun.YAML.stringify({ members: [
      { task: ra1, findings: groupFindings(state, ra1) }, { task: ra2, findings: groupFindings(state, ra2) },
    ] }))
    const { reviewToken, kill } = mountReviewRun(dir, live, ra1, token)
    try {
      const full = yield* Effect.promise(() =>
        runCli(dir, reviewToken, ['review', ra1, '--on=' + state.read, '--file=full.yaml']))
      expect(full.status).toBe(0)
    } finally { kill() }
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const after = Result.getOrThrow(fold(events, null, journalGuidance(journal).snapshot()))!
    expect(after.tasks.get(ra1)?.phase._tag).toBe('Done')
    expect(after.tasks.get(ra2)?.phase._tag).toBe('Done')
    const reports = events.filter((event) => event.number > state.read && event.line === 'Task' &&
      event.from === 'Reviewing').slice(0, 2).map((event) => {
      if (event.line !== 'Task') throw new Error('Expected a task report')
      return [event.key, event.move] as const
    })
    expect(reports).toEqual([[ra1, 'next'], [ra2, 'next']])
  })))), 60_000)

test('reviewMembers decodes a multi-member group payload in member order', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { state, ra1, ra2 } = yield* assignedReviewGroup(path)
    const decoded = yield* reviewMembers(ra1, {
      members: [{ task: ra1, findings: groupFindings(state, ra1) }, { task: ra2, findings: groupFindings(state, ra2) }],
    })
    expect(decoded.map(({ task }) => task)).toEqual([ra1, ra2])
  })))))

test('reviewMembers normalises a single set of findings into a one-member list for the head task', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { state, ra1 } = yield* assignedReviewGroup(path)
    expect(yield* reviewMembers(ra1, groupFindings(state, ra1))).toMatchObject([{ task: ra1 }])
  })))))

test('taskReviewWaitText prints each member section for an assigned review group', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, state, ra1, ra2 } = yield* assignedReviewGroup(path)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const { history } = Result.getOrThrow(foldWithHistory(events, null, journalGuidance(journal).snapshot()))
    const words = taskReviewWaitText(state, history, events,
      [state.tasks.get(ra1)!, state.tasks.get(ra2)!], ra1, state.read)
    expect(words).toContain('Member ' + ra1)
    expect(words).toContain('Member ' + ra2)
    expect(words).toContain('members: ' + ra1 + ', ' + ra2)
  })))))

test('work wait omits group review members when the group head has a pending stop', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    const { live, a, token } = yield* stoppingGroupHead(path)
    const { reviewToken, kill } = mountReviewRun(dir, live, a, token)
    try {
      const wait = yield* Effect.promise(() => runCli(dir, reviewToken, ['wait']))
      expect(wait.status).toBe(0)
      expect(wait.out).toContain('[guide live-work]')
      expect(wait.out).not.toContain('members:')
    } finally { kill() }
  })))), 60_000)

test('work stopped on a review group head returns the peer to the queue at the group’s place', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    const { journal, live, state, a, b, token, read } = yield* stoppingGroupHead(path)
    writeFileSync(join(dir, 'stopped.yaml'), Bun.YAML.stringify({
      _tag: 'NotStarted',
      evidence: [{ source: { _tag: 'None' as const }, observed: { _tag: 'Quote', file: 'output', lines: { first: 1, last: 1 }, text: '7' } }],
    }))
    const { reviewToken, kill } = mountReviewRun(dir, live, a, token)
    try {
      const stopped = yield* Effect.promise(() =>
        runCli(dir, reviewToken, ['stopped', a, '--on=' + read, '--file=stopped.yaml']))
      expect(stopped.status).toBe(0)
    } finally { kill() }
    const after = Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))!
    expect(after.tasks.get(a)?.phase._tag).toBe('Dropped')
    expect(after.tasks.get(b)?.phase).toMatchObject({
      _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: token },
    })
    expect(nextHostReview(after)?.key).toBe(b)
    expect(hostTaskGroups(after).map(({ members }) => members.map(({ key }) => key))).toEqual([[b]])
    const stoppedEvents = yield* journal.eventsAfter(state.read)
    expect(stoppedEvents.slice(0, 2).map((event) => [event.line, event.move, event.line === 'Task' ? event.key : undefined]))
      .toEqual([['Task', 'stopped', a], ['Task', 'release', b]])
    expect(stoppedEvents[0]?.actor._tag).toBe('Session')
    expect(stoppedEvents[1]?.actor).toEqual({ _tag: 'Human' })
  })))), 60_000)

const historyStages = ['Plan the change', 'Make the change', 'Check the result'] as const
const historyPart = (key: string) => ({
  task: TaskKey.make('task:' + key),
  name: 'Part ' + key,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.',
  reviewer: 'role:pipeline',
  labels: [],
  artifact: { _tag: 'None' as const },
  stage: 'Plan the change',
  order: { _tag: 'Parallel' as const },
  why: 'This part runs beside its sibling under the parent’s contract.',
})
const historyPromises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
  ContractText.make('The later part reports the integrated change to the parent review.'),
]
const quotedContractOutcomes = (criteria: readonly { readonly _tag: string }[], file: string) => criteria
  .filter(({ _tag }) => _tag === 'Contract')
  .map((criterion) => ({
    _tag: 'Holds' as const, criterion,
    evidence: { source: { _tag: 'None' as const }, observed: { _tag: 'Quote' as const, file, text: '7', lines: { first: 1, last: 1 } } },
  }))
const acceptHistoryContract = (
  journal: Journal, project: Project, proposal: Of<typeof ProposalKey>, version: string,
) => Effect.gen(function* () {
  const line = { line: 'Proposal', key: proposal } as const
  const value = { _tag: 'Contract', promises: historyPromises(version), basis: { _tag: 'None' } }
  const subject = { _tag: 'Contract', parent: parentKey } as const
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
  }, { _tag: 'Staff', session })
  const submitted = yield* cliProposal(journal, drafted.state, {
    ...line, move: 'submit', input: { value },
  }, { _tag: 'Staff', session })
  const proposalRecord = submitted.state.proposals.get(proposal)
  if (!proposalRecord) throw new Error('Missing contract proposal')
  const assigned = yield* assignProposalReview(journal, proposalRecord, session, submitted.state.read)
  const phase = assigned.state.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
  return (yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })).state
})
const finishHistoryPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, file: string) =>
  Effect.gen(function* () {
    const working = project.tasks.get(key)?.phase._tag === 'Sent'
      ? (yield* staffInput(journal, { line: 'Task', key, move: 'next', read: project.read, input: {} })).state
      : project
    const reported = yield* staffInput(journal, {
      line: 'Task', key, read: working.read, move: 'next',
      input: {
        attempt: 1, answer: 'Checked result',
        files: [{ path: file, image: { _tag: 'Present', contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }],
      },
    })
    const ready = yield* recordTaskCommands(journal, key, reported.state.read, [])
    const reviewer = yield* startChild(journal, ready.state, key, session, 'Review')
    const line = { line: 'Task', key } as const
    return (yield* submit(journal, {
      ...line, read: reviewer.state.read, move: 'review',
      input: { findings: { outcomes: quotedContractOutcomes(taskReviewCriteria(reviewer.state, reviewer.state.tasks.get(key)!), file), notes: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer.state, line)) }))).state
  })
const reviewedParentWaitText = (journal: Journal) => Effect.gen(function* () {
  const staged = Schema.decodeUnknownSync(Direction)({
    ...direction,
    standards: [],
    ...stagesAndRelations(direction, historyStages.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  let state = yield* activateTasks(journal, opened.state, staged)
  const firstPart = TaskKey.make('task:check-first')
  const secondPart = TaskKey.make('task:check-second')
  const { key: draftKey, ...draft } = draftFor(state, parentKey)
  state = (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: state.read, move: 'open',
    input: {
      _tag: 'Partition', ...draft,
      partition: {
        why: 'Run the independent parts together.',
        reviewFit: 'The handoff fits one review.',
        parts: [historyPart('check-first'), historyPart('check-second')],
      },
    },
  })).state
  state = yield* acceptHistoryContract(journal, state, ProposalKey.make('proposal:page-v1'), 'v1')
  state = yield* finishHistoryPart(journal, state, firstPart, 'first.txt')
  state = yield* acceptHistoryContract(journal, state, ProposalKey.make('proposal:page-v2'), 'v2')
  const ready = yield* recordTaskCommands(journal, firstPart, state.read, [])
  const assigned = yield* startChild(journal, ready.state, firstPart, session, 'Review')
  const line = { line: 'Task', key: firstPart } as const
  state = (yield* submit(journal, {
    ...line, read: assigned.state.read, move: 'review',
    input: {
      findings: {
        outcomes: quotedContractOutcomes(taskReviewCriteria(assigned.state, assigned.state.tasks.get(firstPart)!), 'first.txt'),
        notes: [],
      },
    },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, line)) }))).state
  state = yield* finishHistoryPart(journal, state, secondPart, 'second.txt')
  const parent = state.tasks.get(parentKey)!
  if (parent.phase._tag !== 'Reviewing') throw new Error('Expected parent to enter Reviewing')
  const events = yield* journal.eventsAfter(ReadPosition.make(0))
  const { history } = Result.getOrThrow(foldWithHistory(events, null, journalGuidance(journal).snapshot()))
  return String(taskReviewWaitText(state, history, events, [parent], parentKey, state.read))
})

test('taskReviewWaitText lists only current contract criteria under Criteria this review checks', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const words = yield* reviewedParentWaitText(journal)
    const [current] = words.split('Earlier execution contracts (history):')
    expect(current).toContain('Criteria this review checks:')
    expect(current).toContain(historyPromises('v2')[0]!)
    expect(current).not.toContain(historyPromises('v1')[0]!)
  })))))

test('taskReviewWaitText labels an earlier part execution contract under Earlier execution contracts (history)', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const words = yield* reviewedParentWaitText(journal)
    const [, earlier] = words.split('Earlier execution contracts (history):')
    expect(earlier).toBeDefined()
    expect(earlier).toContain(historyPromises('v1')[0]!)
  })))))
