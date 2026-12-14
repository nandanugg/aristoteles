// Brief 9b: one rule decides which attempt a task still owes a finding for. A raise that
// already carried the finding settles it, and a Sent child inherits its parent's unsettled
// attempt exactly as it does when it raises. The drops go through the shipped CLI; the
// parent review request also goes through the served HTTP submission.
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Effect, Schema } from 'effect'
import { runProjectCli } from '../../../../adapters/cli/project.ts'
import { bootstrapSocket } from '../../../../adapters/live/bootstrap.ts'
import { sessionUpdateWords } from '../../../../adapters/words/project.ts'
import { observeSession, readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  AttemptNumber, Direction, Brief, Name, Summary, Words, PartDraft, PartOrder, Rationale, RoleKey, StaffSessionKey, TaskKey,
  attemptToDrop, staffedIn, unsettledAttempt, type Of, type Project,
} from '../../../schema/project.ts'
import { digest } from '../../../services/project.ts'
import type { Journal } from '../../../services/project.ts'
import { direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, startSession, withJournal, startTestServer } from '../../../../src/store/project.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import {
  activateTasks, artifactQuote, draftFor, resultInput, reviewAs, taskKey, toWorking,
} from '../../../../src/store/task.probe.ts'

const finding = (tag: 'Finished' | 'NotStarted' | 'Partly') => ({ _tag: tag, evidence: [artifactQuote] }) as const
const part = (
  key: string, stage: Of<typeof PartDraft>['stage'],
  order: Of<typeof PartOrder> = { _tag: 'Independent' },
): Of<typeof PartDraft> => ({
  task: TaskKey.make('task:' + key), name: Name.make('Part ' + key),
  summary: Summary.make({ lead: Words.make('Complete the part.'), points: [Words.make('It fits one attempt.')] }),
  brief: Brief.make('Complete the part.'),
  stage, reviewer: RoleKey.make('role:pipeline'), order, why: Rationale.make('This part fits one attempt.'), labels: [], artifact: { _tag: 'None' as const },
})
const plan = (parts: readonly Of<typeof PartDraft>[]) => ({
  why: 'Separate the work by purpose.', reviewFit: 'The handoff can be reviewed in one pass.', parts,
})
const customDirection = Schema.decodeUnknownSync(Direction)({
  ...direction, standards: [],
  ...stagesAndRelations(direction, ['First', 'Second', 'Third'].map((name) => ({ name, role: direction.stages[0]!.role }))),
})
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const active = yield* activateTasks(journal, opened.state, customDirection)
  return (yield* startWork(journal, active)).state
})

const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  Effect.gen(function* () {
    const live = project.sessions.get(session.key)
    if (live?._tag !== 'Live') throw new Error('Expected the bound session')
    const line = { line: 'Task' as const, key }
    const working = (yield* staffInput(journal, { ...line, read: project.read, move: 'next', input: {} }, live)).state
    const reported = (yield* staffInput(journal, {
      ...line, read: working.read, move: 'next',
      input: { attempt: 1, answer: 'Result', files: [{
        path: String(key) + '.txt',
        image: { _tag: 'Present' as const, contents: '7' },
        changed: [{ first: 1, last: 1 }],
      }] },
    }, live)).state
    const ready = (yield* recordTaskCommands(journal, key, reported.read, [])).state
    const review = (yield* startChild(journal, ready, key, live, 'Review')).state
    return (yield* submit(journal, {
      ...line, read: review.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
    }).pipe(Effect.provideService(Authority, {
      actor: Effect.succeed(reviewAs(review, line, live)),
    }))).state
  })

// A live session's own credential, authenticated by the run record the live adapter writes.
// One bootstrap pane serves both the run and the session, as the adapter requires.
const runToken = (runKey: string) => 'run.' + runKey + '.' + '5'.repeat(64)
const tokenFor = (key: Of<typeof StaffSessionKey>) => runToken(key.slice('session:'.length))
const runArea = (_journal: Journal, path: string) =>
  join(dirname(dirname(path)), '.work', 'test', 'project-runs')
const writeRun = (journal: Journal, path: string, runKey: string, record: unknown) => {
  const area = runArea(journal, path)
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, runKey + '.json'), JSON.stringify(record))
}
const runRecord = (journal: Journal, path: string, key: Of<typeof StaffSessionKey>) => {
  const runKey = key.slice('session:'.length)
  writeRun(journal, path, runKey, {
    _tag: 'Staff', session: { _tag: 'Session', key },
    verifier: digest(runToken(runKey)), proof: digest('test'),
  })
  return runKey
}
// The assigned review child's own credential; it names the exact task and queue position.
const reviewRecord = (
  journal: Journal, path: string, runKey: string, key: Of<typeof StaffSessionKey>,
  queuedIn: number, task: Of<typeof TaskKey>,
) => writeRun(journal, path, runKey, {
  _tag: 'Review', session: { _tag: 'Session', key },
  verifier: digest(runToken(runKey)),
  queuedIn, line: { _tag: 'Task', key: task },
})
const muxFor = (dir: string) => (...args: string[]) =>
  Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
const addBoot = (dir: string, keys: readonly string[]) => {
  const mux = muxFor(dir)
  for (const key of keys) expect(mux('new-session', '-d', '-s', 'boot-' + key, 'sleep 60').exitCode).toBe(0)
}
const bootMany = (dir: string, keys: readonly string[]) => {
  addBoot(dir, keys)
  return () => { muxFor(dir)('kill-server') }
}
const boot = (dir: string, runKey: string) => bootMany(dir, [runKey])
const cli = (dir: string, _db: string, token: string | undefined, args: readonly string[]) => {
  const printed: string[] = []
  return Effect.runPromise(Effect.promise(() => runProjectCli(args, {
    cwd: dir, isTTY: true,
    env: { ...process.env, ...(token === undefined ? {} : { ARISTOTELES_TOKEN: token }) },
    out: (text) => printed.push(text), err: (text) => printed.push(text),
  }))).then((status) => ({ status, printed: printed.join('\n') }))
}

test('a Sent part that inherits an unsettled attempt must report it to be dropped', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    const live = project.sessions.get(session.key)
    if (live?._tag !== 'Live') throw new Error('Expected the bound session')
    const parentKey = TaskKey.make('task:inh-parent')
    const { key, ...draft } = draftFor(project, parentKey, host, pipeline)
    project = (yield* ownerInput(journal, {
      read: project.read, line: 'Task', key, move: 'open',
      input: {
        _tag: 'Partition', ...draft,
        partition: plan([
          part('inh-first', Name.make('First')),
          part('inh-second', Name.make('First'), { _tag: 'Serial', after: [TaskKey.make('task:inh-first')], needs: 'Finished' }),
        ]),
      },
    })).state
    const first = TaskKey.make('task:inh-first')
    project = (yield* staffInput(journal, { read: project.read, line: 'Task', key: first, move: 'next', input: {} }, live)).state
    project = (yield* staffInput(journal, {
      read: project.read, line: 'Task', key: first, move: 'raise',
      input: { attempt: 1, reason: 'TooBig', evidence: [artifactQuote] },
    }, live)).state
    project = (yield* staffInput(journal, {
      read: project.read, line: 'Task', key: first, move: 'split',
      input: plan([part('inh-left', Name.make('First')), part('inh-right', Name.make('First'))]),
    }, live)).state
    const left = TaskKey.make('task:inh-left')
    const right = TaskKey.make('task:inh-right')
    // The child never began an attempt of its own; it inherits the parent's attempt 1, so
    // the drop owes the same finding the raise owed.
    expect(attemptToDrop(project, project.tasks.get(left)!)).toBe(AttemptNumber.make(1))
    expect(attemptToDrop(project, project.tasks.get(right)!)).toBe(AttemptNumber.make(1))

    const dir = dirname(dirname(path))
    const stopBoot = boot(dir, runRecord(journal, path, live.key))
    try {
      const refused = yield* Effect.promise(() => cli(dir, path, tokenFor(live.key), [
        'drop', left, '--on=' + project.read, '--why=Drop the first part.',
      ]))
      expect(refused.status).toBe(1)
      expect(refused.printed).toContain('InvalidEvidence')
      expect(refused.printed).toContain('Report what attempt 1 found')
      expect((yield* readOpenProject(journal)).tasks.get(left)?.phase._tag).toBe('Sent')

      writeFileSync(join(dir, 'found.yaml'), Bun.YAML.stringify(finding('Partly')))
      const accepted = yield* Effect.promise(() => cli(dir, path, tokenFor(live.key), [
        'drop', left, '--on=' + project.read, '--why=Drop the first part.', '--file=found.yaml',
      ]))
      expect(accepted.status).toBe(0)
      const dropped = (yield* readOpenProject(journal)).tasks.get(left)!
      expect(dropped.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'Partly' } })
      expect(unsettledAttempt(dropped)).toBeUndefined()
    } finally { stopBoot() }
  })))),
)

// L6: dropping a parent whose review child is assigned asks that child to stop. The task
// enters Requested, so the session update says "drop requested", not "drop recorded".
test('a parent review drop is shown as a request, through HTTP and the session words', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    const parentKey = TaskKey.make('task:review-parent')
    const { key, ...draft } = draftFor(project, parentKey, host, pipeline)
    project = (yield* ownerInput(journal, {
      read: project.read, line: 'Task', key, move: 'open',
      input: { _tag: 'Partition', ...draft, partition: plan([part('review-first', Name.make('First')), part('review-second', Name.make('First'))]) },
    })).state
    const first = TaskKey.make('task:review-first')
    const second = TaskKey.make('task:review-second')
    project = yield* finishPart(journal, project, first)
    project = yield* finishPart(journal, project, second)
    const collected = project.tasks.get(parentKey)?.phase
    if (collected?._tag !== 'Reviewing') throw new Error('Expected the collected parent review')
    const bound = project.sessions.get(session.key)
    if (bound?._tag !== 'Live') throw new Error('Expected the bound session')
    if (collected.assignment._tag !== 'Assigned')
      project = (yield* startChild(journal, project, parentKey, bound, 'Review')).state
    expect(project.tasks.get(parentKey)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
    const assigned = project.tasks.get(parentKey)?.phase
    if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned parent review')
    const queuedIn = Number(assigned.assignment.queuedIn)
    const before = project.read

    const dir = dirname(dirname(path))
    expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
    // The host is genuinely live before the server's watcher starts: its run record and its
    // bootstrap pane exist first, so no observation can end the session the drop waits on.
    const hostRunKey = runRecord(journal, path, bound.key)
    const stopBoot = boot(dir, hostRunKey)
    try {
      const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
      try {
        const origin = server.url.origin
        const response = yield* Effect.promise(() => fetch(new URL('/api/project/submissions', server.url), {
          method: 'POST',
          headers: { 'content-type': 'application/json', host: server.url.host, origin },
          body: JSON.stringify({
            read: project.read, line: 'Task', key: parentKey, move: 'drop',
            input: { why: 'The parent review is no longer needed.' },
          }),
        }))
        expect(response.status).toBe(200)
      } finally { server.stop() }

      project = yield* readOpenProject(journal)
      expect(project.tasks.get(parentKey)?.phase).toMatchObject({ _tag: 'Requested', work: { _tag: 'Review' } })
      const events = yield* journal.eventsAfter(before)
      const drop = events.find((event) => event.line === 'Task' && event.key === parentKey && event.move === 'drop')
      if (drop === undefined) throw new Error('Missing the parent drop event')
      const live = project.sessions.get(session.key)
      if (live?._tag !== 'Live') throw new Error('Expected the bound session')
      const words = String(sessionUpdateWords(project, live, drop))
      expect(words).toContain('drop requested')
      expect(words).not.toContain('drop recorded')

      // The reviewer's stop lands in the same batch the staff wait reads: the drop event is now
      // rendered from the final Dropped phase, but it still entered Requested. Its run joins the
      // same tmux server, leaving the host pane live.
      const reviewRunKey = '9'.repeat(32)
      reviewRecord(journal, path, reviewRunKey, live.key, queuedIn, parentKey)
      writeFileSync(join(dir, 'found.yaml'), Bun.YAML.stringify(finding('Finished')))
      addBoot(dir, [reviewRunKey])
      const stopped = yield* Effect.promise(() => cli(dir, path, runToken(reviewRunKey), [
        'stopped', parentKey, '--on=' + project.read, '--file=found.yaml',
      ]))
      expect(stopped.printed).toContain('Committed')
      expect(stopped.status).toBe(0)
      const final = yield* readOpenProject(journal)
      expect(final.tasks.get(parentKey)?.phase).toMatchObject({ _tag: 'Dropped' })
      const finalWords = String(sessionUpdateWords(final, live, drop))
      expect(finalWords).toContain('drop requested')
      expect(finalWords).not.toContain('drop recorded')

      // The shipped wait reads the drop and the stop in one batch; the request keeps its word.
      const waited = yield* Effect.promise(() => cli(dir, path, tokenFor(live.key), ['wait', '--on=' + before]))
      expect(waited.status).toBe(0)
      expect(waited.printed).toContain('drop requested')
      expect(waited.printed).not.toContain('drop recorded')
    } finally { stopBoot() }
  })))),
)

// The same reading must not turn a leaf's direct Reviewing drop into a request: it records
// the drop in the event that changes the task, so its change number is the event's own.
test('a leaf Reviewing drop still records the drop', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal)).state
    const live = working.sessions.get(session.key)
    if (live?._tag !== 'Live') throw new Error('Expected the bound session')
    const reported = (yield* staffInput(journal, resultInput(working.read))).state
    const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
    const assigned = (yield* startChild(journal, ready, taskKey, live, 'Review')).state
    expect(assigned.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
    const before = assigned.read
    const dropped = (yield* ownerInput(journal, { line: 'Task', key: taskKey, read: before, move: 'drop',
      input: { why: 'The leaf review is no longer needed.', found: finding('Finished') } })).state
    expect(dropped.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Dropped' })
    const drop = (yield* journal.eventsAfter(before)).find((event) =>
      event.line === 'Task' && event.key === taskKey && event.move === 'drop')
    if (drop === undefined) throw new Error('Missing the leaf drop event')
    const words = String(sessionUpdateWords(dropped, live, drop))
    expect(words).toContain('drop recorded')
    expect(words).not.toContain('drop requested')
  })))),
)

test('a raised task that already reported its attempt drops without a second finding', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    const live = project.sessions.get(session.key)
    if (live?._tag !== 'Live') throw new Error('Expected the bound session')
    const task = TaskKey.make('task:brief-raise')
    const parentKey = TaskKey.make('task:brief-parent')
    const { key, ...draft } = draftFor(project, parentKey, host, pipeline)
    project = (yield* ownerInput(journal, {
      read: project.read, line: 'Task', key, move: 'open',
      input: { _tag: 'Partition', ...draft, partition: plan([part('brief-raise', Name.make('First')), part('brief-other', Name.make('First'))]) },
    })).state
    project = (yield* staffInput(journal, { read: project.read, line: 'Task', key: task, move: 'next', input: {} }, live)).state
    project = (yield* observeSession(journal, project, live.key, 'Ended')).state
    expect(project.tasks.get(task)?.phase).toMatchObject({ _tag: 'Sent', lastAttempt: { _tag: 'Attempted', number: 1 } })
    const replacementKey = StaffSessionKey.make('session:' + '2'.repeat(32))
    project = (yield* startSession(journal, project, {
      key: replacementKey, staff: staff.key, address: session.address, staffedIn: staffedIn(project),
    })).state
    const replacement = project.sessions.get(replacementKey)
    if (replacement?._tag !== 'Live') throw new Error('Expected a live replacement session')
    // The assignee reports what the crashed attempt left on the raise itself.
    project = (yield* staffInput(journal, {
      read: project.read, line: 'Task', key: task, move: 'tooBig',
      input: { reason: 'TooBig', why: 'Too big for one attempt.', found: finding('Partly') },
    }, replacement)).state
    expect(project.tasks.get(task)?.phase).toMatchObject({
      _tag: 'Raised', cause: { _tag: 'Brief' }, found: { _tag: 'Partly' }, attempt: { _tag: 'Attempted', number: 1 },
    })
    expect(attemptToDrop(project, project.tasks.get(task)!)).toBeUndefined()

    const dir = dirname(dirname(path))
    const stopBoot = boot(dir, runRecord(journal, path, replacementKey))
    try {
      const dropped = yield* Effect.promise(() => cli(dir, path, tokenFor(replacementKey), [
        'drop', task, '--on=' + project.read, '--why=Abandon the raised task.',
      ]))
      expect(dropped.printed).toContain('Committed')
      expect(dropped.status).toBe(0)
      const settled = (yield* readOpenProject(journal)).tasks.get(task)!
      // The raise's carried finding settles the attempt; the drop does not overwrite it.
      expect(settled.phase).toMatchObject({
        _tag: 'Dropped', found: { _tag: 'Partly' }, lastAttempt: { _tag: 'Attempted', number: 1 },
      })
      expect(unsettledAttempt(settled)).toBeUndefined()
    } finally { stopBoot() }
  })))),
)
