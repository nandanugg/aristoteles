// A run's own settings: a concurrency limit and a budget of tokens and wall minutes. The engine
// refuses a pickup past either limit; the run's sender raises Budget and the owner extends the
// limit with work add-budget or the page. The spend is each session's reported growth after
// the run opened, never a sum of attempts.
import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Effect, Result, Schema } from 'effect'
import { create, host, open, ownerInput, pipeline, session, staffInput, startFixtureSession, withJournal, startTestServer } from '../src/store/project.probe.ts'
import { startWork } from '../src/store/project-activation.probe.ts'
import { activateTasks, draftFor, reportSessionUsage, reviewAs } from '../src/store/task.probe.ts'
import { direction } from '../src/store/proposal.probe.ts'
import { Authority, submit } from '../core/actions/project.ts'
import { cliQuestion, ownerAuthority, shortAnswer } from '../src/store/question.probe.ts'
import { readOpenProject, startChild } from '../core/actions/staff-session.ts'
import { recordTaskCommands, sendTask } from '../core/actions/task.ts'
import { runBudgetStatus } from '../core/derived/project/usage.ts'
import {
  addBudgetInput, BudgetMinutes, Direction, ProjectName, ReadPosition, TaskKey, TokenCount, parentOf, runBudget, runConcurrency,
  takeAsIsEligibility, type Budget, type Of, type Project,
} from '../core/schema/project.ts'
import { PROJECT_APPLICATION, PROJECT_FORMAT } from '../src/store/schema.ts'
import { journalGuidance } from '../src/store/project.ts'
import { foldWithHistory } from '../core/state/project.ts'
import { openProjectJournal } from '../src/store/project.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const bin = resolve(import.meta.dir, '../bin/work.js')
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'"
const cli = (args: readonly string[], dir: string, path: string, tty = false) => {
  const command = tty
    ? ['script', '-qec', [process.execPath, bin, ...args].map(quote).join(' '), '/dev/null']
    : [process.execPath, bin, ...args]
  const result = Bun.spawnSync(command, {
    cwd: dir, env: { ...process.env, WORK_DIR: dir }, timeout: 60_000,
  })
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}
const gitOwner = (dir: string) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}

const runDirection = Schema.decodeUnknownSync(Direction)({
  ...direction,
  name: 'Meter the run', summary: { lead: 'Work two items under one budget.', points: ['Each item is reported with its evidence.'] },
  brief: 'Work each item the run names.',
  standards: [],
  labels: ['mode', 'Item'],
  stages: [
    { ...direction.stages[0], name: 'Change set', role: host.key, brief: 'Name each item once.' },
    { ...direction.stages[0], name: 'Work', role: host.key, brief: 'Do the item.' },
    { ...direction.stages[0], name: 'Review', role: pipeline.key, brief: 'Review the item result.' },
  ],
  relations: [
    { name: 'Hand off', from: 'Change set', to: 'Work', kind: 'Delegation',
      summary: { lead: 'Hand each item to the work stage.', points: ['One item per part.'] },
      handsOver: 'Hand over the item.', expectsBack: 'Report each item result.' },
    { name: 'Review change set', from: 'Change set', to: 'Review', kind: 'Completion',
      summary: { lead: 'Review the change set.', points: ['Confirm the item list.'] },
      handsOver: 'Hand over the change set.', expectsBack: 'Report the review.' },
    { name: 'Review work', from: 'Work', to: 'Review', kind: 'Completion',
      summary: { lead: 'Review the item result.', points: ['Confirm the result against the direction.'] },
      handsOver: 'Hand over the item result.', expectsBack: 'Report the review.' },
    { name: 'Review completion', from: 'Review', to: 'Change set', kind: 'Completion',
      summary: { lead: 'Return the review to the change set.', points: ['Start the next run from the review.'] },
      handsOver: 'Hand the review back to the change set.', expectsBack: 'Report the next run.' },
  ],
})
const runKey = TaskKey.make('task:run-budget')
const itemA = TaskKey.make('task:item-a')
const itemB = TaskKey.make('task:item-b')
const part = (task: Of<typeof TaskKey>, item: string) => ({
  task, name: 'Item ' + item, summary: { lead: 'Do ' + item + '.', points: ['Do ' + item + '.'] }, brief: 'Do ' + item + '.', stage: 'Work',
  order: { _tag: 'Independent' as const }, why: 'One item.', reviewer: 'role:pipeline',
  labels: [{ name: 'Item', value: item }],
  artifact: { _tag: 'None' as const },
})
const plan = (...parts: ReturnType<typeof part>[]) => ({
  why: 'The run works two items.', reviewFit: 'One review reads both items.', parts,
})
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)
const budget = (tokens?: number, minutes?: number): Budget => ({
  tokens: tokens === undefined ? { _tag: 'Unlimited' } : { _tag: 'Limited', max: TokenCount.make(tokens) },
  minutes: minutes === undefined ? { _tag: 'Unlimited' } : { _tag: 'Limited', max: BudgetMinutes.make(minutes) },
})

const active = (journal: Parameters<typeof create>[0]) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const started = (yield* startWork(journal, yield* activateTasks(journal, opened.state, runDirection))).state
  return (yield* startFixtureSession(journal, started)).state
})

type RunSettings = {
  readonly budget?: Budget
  readonly concurrency?: number
  readonly mode?: string
  readonly basis?: Of<typeof TaskKey>
}
const runFor = (settings: RunSettings) => ({
  _tag: 'Run' as const,
  basis: settings.basis === undefined
    ? { _tag: 'None' as const }
    : { _tag: 'Previous' as const, task: settings.basis },
  budget: settings.budget ?? budget(100000, 1440),
  concurrency: settings.concurrency ?? 1,
})
const openRun = (
  journal: Parameters<typeof create>[0], project: Project, settings: RunSettings = {},
  parts = [part(itemA, 'A'), part(itemB, 'B')], key = runKey,
) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, key)
  return yield* Effect.result(ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, name: 'Metered run', summary: { lead: 'Work the items under a budget.', points: ['Work the items under a budget.'] }, brief: 'Work the items under a budget.',
      labels: settings.mode === undefined ? [] : [{ name: 'mode', value: settings.mode }],
      run: runFor(settings), partition: plan(...parts) },
  }))
})

const pickup = (journal: Parameters<typeof create>[0], project: Project, key: Of<typeof TaskKey>) =>
  Effect.result(staffInput(journal, { ...line(key), read: project.read, move: 'next', input: {} }))

const finishWorking = (journal: Parameters<typeof create>[0], project: Project, key: Of<typeof TaskKey>, item: string) =>
  Effect.gen(function* () {
    const phase = project.tasks.get(key)?.phase
    if (phase?._tag !== 'Working') throw new Error('Expected the item to run')
    const reported = (yield* staffInput(journal, {
      ...line(key), read: project.read, move: 'next',
      input: {
        attempt: Number(phase.attempt.number), answer: 'Finished ' + item,
        files: [{ path: 'output-' + item, image: { _tag: 'Present', contents: item }, changed: [{ first: 1, last: 1 }] }],
      },
    })).state
    const ready = (yield* recordTaskCommands(journal, key, reported.read, [])).state
    const assigned = (yield* startChild(journal, ready, key, session, 'Review')).state
    return (yield* submit(journal, {
      ...line(key), read: assigned.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned, line(key))) }))).state
  })

const addBudgetMove = (journal: Parameters<typeof create>[0], project: Project, who: 'owner' | 'staff', value: { tokens?: number; minutes?: number } = { tokens: 5 }) => {
  const input = addBudgetInput.make({ value: budget(value.tokens, value.minutes) })
  const request = { read: project.read, line: 'Task' as const, key: runKey, move: 'addBudget' as const, input }
  return Effect.result(who === 'owner' ? ownerInput(journal, request) : staffInput(journal, request))
}

// A run that picked up its first item, reported 5 tokens while holding it, and auto-raised Budget.
const spentRun = (journal: Parameters<typeof create>[0], limit: Budget = budget(5, 100)) => Effect.gen(function* () {
  let project = yield* active(journal)
  const opened = yield* openRun(journal, project, { budget: limit, concurrency: 1 })
  project = Result.getOrThrow(opened).state
  const picked = yield* pickup(journal, project, itemA)
  project = Result.getOrThrow(picked).state
  // Report 5 tokens while the session holds itemA -> credits runKey and auto-raises Budget!
  yield* reportSessionUsage(journal, TokenCount.make(5))
  project = yield* readOpenProject(journal)
  expect(project.tasks.get(runKey)?.phase._tag).toBe('Raised')
  return project
})

// The same raise after one part finished: the run keeps that result, so the owner may take
// the collection as is beside adding budget or dropping the run.
const spentRunWithPart = (journal: Parameters<typeof create>[0], limit: Budget = budget(5, 100)) => Effect.gen(function* () {
  let project = yield* active(journal)
  project = Result.getOrThrow(yield* openRun(journal, project, { budget: limit, concurrency: 1 })).state
  project = Result.getOrThrow(yield* pickup(journal, project, itemA)).state
  project = yield* finishWorking(journal, project, itemA, 'A')
  project = Result.getOrThrow(yield* pickup(journal, project, itemB)).state
  yield* reportSessionUsage(journal, TokenCount.make(5))
  project = yield* readOpenProject(journal)
  expect(project.tasks.get(runKey)?.phase._tag).toBe('Raised')
  return project
})

test('a run works within its budget and concurrency', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* active(journal)
    project = Result.getOrThrow(yield* openRun(journal, project, {
      budget: budget(100, 100), concurrency: 2, mode: 'Fast',
    })).state
    expect(runBudget(project.tasks.get(runKey)!)?.tokens).toEqual({ _tag: 'Limited', max: 100 })
    expect(runConcurrency(project.tasks.get(runKey)!)).toBe(2)
    expect(project.tasks.get(runKey)?.labels).toContainEqual({ name: 'mode', value: 'Fast' })
    expect(project.tasks.get(runKey)?.artifact).toEqual({ _tag: 'None' })
    project = Result.getOrThrow(yield* pickup(journal, project, itemA)).state
    project = Result.getOrThrow(yield* pickup(journal, project, itemB)).state
    expect(project.tasks.get(itemA)?.phase._tag).toBe('Working')
    expect(project.tasks.get(itemB)?.phase._tag).toBe('Working')
  })))))

test('a run refuses a pickup past its concurrency', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* active(journal)
    project = Result.getOrThrow(yield* openRun(journal, project, { concurrency: 1 })).state
    project = Result.getOrThrow(yield* pickup(journal, project, itemA)).state
    const refused = yield* pickup(journal, project, itemB)
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) expect(refused.failure.code).toBe('NoCapacity')
  })))))

test('a run refuses a pickup past its tokens, then the owner extends it from the CLI', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    const raised = yield* spentRun(journal, budget(5))
    expect(raised.tasks.get(runKey)?.phase._tag).toBe('Raised')
    const phase = raised.tasks.get(runKey)!.phase
    if (phase._tag === 'Raised') expect(takeAsIsEligibility(phase)).toBe('WrongMove')
    const empty = cli(['add-budget', runKey, '--on=' + raised.read, '--tokens=0', '--minutes=0'], dir, path, true)
    expect(empty.code).not.toBe(0)
    const unlimited = cli(['add-budget', runKey, '--on=' + raised.read, '--minutes=5'], dir, path, true)
    expect(unlimited.code).not.toBe(0)
    const added = cli(['add-budget', runKey, '--on=' + raised.read, '--tokens=5'], dir, path, true)
    expect(added.code, added.err + added.out).toBe(0)
    let project = yield* readOpenProject(journal)
    expect(project.tasks.get(runKey)?.phase._tag).toBe('Split')
    project = yield* finishWorking(journal, project, itemA, 'A')
    const picked = yield* pickup(journal, project, itemB)
    expect(Result.isSuccess(picked)).toBe(true)
  })))))

test('a spent run counts wall time as well as tokens', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* active(journal)
    project = Result.getOrThrow(yield* openRun(journal, project, { budget: budget(100, 1) })).state
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const opened = events.find((event) => event.line === 'Task' && event.key === runKey && event.from === null)!
    const history = Result.getOrThrow(foldWithHistory(events, null, journalGuidance(journal).snapshot())).history
    const soon = runBudgetStatus(project, project.tasks.get(runKey)!, events, opened.at, history)
    expect(soon.spent).toEqual({ _tag: 'Available' })
    const after = runBudgetStatus(project, project.tasks.get(runKey)!, events,
      Schema.decodeUnknownSync(Schema.DateTimeUtcFromString)('2099-01-01T00:00:00.000Z'), history)
    expect(after.spent).toEqual({ _tag: 'Used' })
    expect(after.limit.minutes).toEqual({ _tag: 'Limited', max: 1 })
  })))))

test('the page extends a budget with one unlimited dimension and refuses both unlimited', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    const raised = yield* spentRun(journal, budget(5))
    const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
    try {
      const post = (value: unknown) => fetch(new URL('/api/project/submissions', server.url), {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: server.url.origin },
        body: JSON.stringify({ read: raised.read, line: 'Task', key: runKey, move: 'addBudget', input: { value } }),
      })
      const empty = yield* Effect.promise(() => post({ tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Unlimited' } }))
      const emptyReply = (yield* Effect.promise(() => empty.json())) as { code: string }
      expect(empty.status).toBe(400)
      expect(emptyReply.code).toBe('InvalidInput')
      expect((yield* readOpenProject(journal)).tasks.get(runKey)?.phase._tag).toBe('Raised')
      const addedMinutes = yield* Effect.promise(() => post(budget(undefined, 5)))
      const minutesReply = (yield* Effect.promise(() => addedMinutes.json())) as { code: string }
      expect(addedMinutes.status).toBe(400)
      expect(minutesReply.code).toBe('InvalidInput')
      const addedTokens = yield* Effect.promise(() => post(budget(5, undefined)))
      expect(addedTokens.status).toBe(200)
      const project = yield* readOpenProject(journal)
      expect(project.tasks.get(runKey)?.phase._tag).toBe('Split')
    } finally { server.stop() }
  })))))

test('a staff session cannot add budget, and the owner can still drop the run', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* spentRun(journal, budget(5))
    const unlimited = yield* addBudgetMove(journal, raised, 'owner', { minutes: 5 })
    expect(Result.isFailure(unlimited)).toBe(true)
    if (Result.isFailure(unlimited)) expect(unlimited.failure.code).toBe('InvalidInput')
    const refused = yield* addBudgetMove(journal, raised, 'staff')
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) expect(refused.failure.code).toBe('WrongActor')
    const dropped = (yield* ownerInput(journal, { ...line(runKey), read: raised.read, move: 'drop',
      input: { why: 'The run cannot finish.', found: { _tag: 'None' } } })).state
    expect(dropped.tasks.get(runKey)?.phase._tag).toBe('Dropped')
  })))))

test('run settings and labels are checked when the run opens', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* active(journal)
    const cases: readonly Readonly<Record<string, unknown>>[] = [
      { run: { _tag: 'Run', basis: { _tag: 'None' }, budget: budget(1, 1), concurrency: 0 } },
      { run: { _tag: 'Run', basis: { _tag: 'None' }, budget: budget(1, 1), concurrency: 'abc' } },
      { run: { _tag: 'Run', basis: { _tag: 'None' }, budget: budget(), concurrency: 1 } },
      { run: { _tag: 'Run', basis: { _tag: 'None' },
        budget: { tokens: { _tag: 'Limited', max: 0 }, minutes: { _tag: 'Unlimited' } }, concurrency: 1 } },
      { run: { _tag: 'None' }, labels: [{ name: 'Item', value: budget(1, 1) }] },
      { run: { _tag: 'None' }, labels: [{ name: 'Unknown', value: 'x' }] },
    ]
    for (const override of cases) {
      const { key: draftKey, ...draft } = draftFor(project, runKey)
      const opened = yield* Effect.result(ownerInput(journal, {
        line: 'Task', key: draftKey, read: project.read, move: 'open',
        input: { _tag: 'Partition', ...draft, name: 'Metered run', summary: { lead: 'Work the items under a budget.', points: ['Work the items under a budget.'] }, brief: 'Work the items under a budget.',
          labels: [], run: { _tag: 'None' }, ...override, partition: plan(part(itemA, 'A'), part(itemB, 'B')) },
      }))
      expect(Result.isFailure(opened)).toBe(true)
      if (Result.isFailure(opened)) expect(opened.failure.code).toBe('InvalidInput')
    }
    expect(project.tasks.has(runKey)).toBe(false)
  })))))

test('an old format journal is refused', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    const old = join(dir, '.work', 'test', 'journal.db')
    mkdirSync(dirname(old), { recursive: true })
    const db = new Database(old)
    try {
      db.exec(`CREATE TABLE project_event (project TEXT, number INTEGER, event TEXT);
        PRAGMA application_id = ${PROJECT_APPLICATION};
        PRAGMA user_version = ${PROJECT_FORMAT - 1};`)
    } finally { db.close() }
    const refused = yield* Effect.result(openProjectJournal(
      pathToFileURL(dir), ProjectName.make('test'), 'Read').pipe(Effect.scoped))
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) {
      expect(refused.failure.code).toBe('InvalidInput')
      expect(String(refused.failure.why)).toMatch(new RegExp(`old format|format ${PROJECT_FORMAT}`, 'u'))
    }
  })))))

// Wall time is not an input a test can move through the CLI's own process, so the run's
// opening event and every later event are shifted back together by `minutes`: no later
// event is left stamped `now`.
const backdateRunOpen = (path: string, key: Of<typeof TaskKey>, minutes: number) => {
  const db = new Database(join(path, 'journal.db'))
  try {
    let shiftFrom: number | undefined
    for (const row of db.query<{ number: number; event: string }, []>('SELECT number, event FROM project_event ORDER BY number').all()) {
      const event = JSON.parse(row.event) as { line: string; key?: string; from: string | null; at: string }
      if (shiftFrom === undefined && event.line === 'Task' && event.key === key && event.from === null)
        shiftFrom = row.number
      if (shiftFrom === undefined) continue
      event.at = new Date(Date.parse(event.at) - minutes * 60_000).toISOString()
      db.query('UPDATE project_event SET event = ? WHERE number = ?').run(JSON.stringify(event), row.number)
    }
    if (shiftFrom === undefined) throw new Error('No run open event')
  } finally { db.close() }
}

// H2: wall time crosses the minute limit while parts are Sent. The staff's start is refused,
// but the run root is committed as Raised(Budget) in the same attempt, never stalling. The
// owner's wait shows the due add-budget step and the addition resumes the split.
test('a spent run raises Budget when wall time crosses while parts are Sent', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    let project = yield* active(journal)
    project = Result.getOrThrow(yield* openRun(journal, project, { budget: budget(undefined, 1), concurrency: 1 })).state
    backdateRunOpen(path, runKey, 5)
    const refused = yield* pickup(journal, project, itemA)
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) expect(refused.failure.code).toBe('WrongMove')
    project = yield* readOpenProject(journal)
    const root = project.tasks.get(runKey)
    expect(root?.phase._tag).toBe('Raised')
    if (root?.phase._tag === 'Raised') expect(root.phase.cause._tag).toBe('Budget')
    const waited = cli(['wait', '--on=' + project.read], dir, path, true)
    expect(waited.code, waited.err).toBe(0)
    expect(waited.out).toContain('work add-budget ' + runKey + ' --on=' + project.read)
    const added = cli(['add-budget', runKey, '--on=' + project.read, '--minutes=5'], dir, path, true)
    expect(added.code, added.err + added.out).toBe(0)
    const resumed = yield* readOpenProject(journal)
    expect(resumed.tasks.get(runKey)?.phase._tag).toBe('Split')
    const picked = yield* pickup(journal, resumed, itemA)
    expect(Result.isSuccess(picked)).toBe(true)
  })))))

// D2: a spent run's wall time crosses while parts are Sent and NO direct pickup is attempted
// (even while idle, with zero subsequent events): owner `work wait` still shows the due
// `work add-budget` step, and `work add-budget` raises and extends it so work resumes.
test('a spent minutes run never stalls when idle: work wait shows add-budget without any refused pickup', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    let project = yield* active(journal)
    project = Result.getOrThrow(yield* openRun(journal, project, { budget: budget(undefined, 1), concurrency: 1 })).state
    backdateRunOpen(path, runKey, 5)
    // No pickup attempted at all: owner runs work wait directly.
    const waited = cli(['wait', '--on=' + project.read], dir, path, true)
    expect(waited.code, waited.err).toBe(0)
    expect(waited.out).toContain('work add-budget ' + runKey + ' --on=' + project.read)
    const added = cli(['add-budget', runKey, '--on=' + project.read, '--minutes=10'], dir, path, true)
    expect(added.code, added.err + added.out).toBe(0)
    const resumed = yield* readOpenProject(journal)
    expect(resumed.tasks.get(runKey)?.phase._tag).toBe('Split')
    const picked = yield* pickup(journal, resumed, itemA)
    expect(Result.isSuccess(picked)).toBe(true)
  })))))

// D2: when Run 1's minutes expire while Run 2 writes an event, Run 1 is raised in the same
// transaction without any event naming Run 1.
test('a spent minutes run raises automatically when another run writes an event', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    const secondRun = TaskKey.make('task:run-other')
    const otherItem = TaskKey.make('task:other-item')
    let project = yield* active(journal)
    project = Result.getOrThrow(yield* openRun(journal, project, { budget: budget(undefined, 1) })).state
    backdateRunOpen(path, runKey, 5)
    // Run 2 opens its own run; Run 1 is never touched directly, yet raises Budget in the same transaction!
    const openedOther = yield* openRun(journal, project, {},
      [part(otherItem, 'Other')], secondRun)
    expect(Result.isSuccess(openedOther)).toBe(true)
    const after = yield* readOpenProject(journal)
    expect(after.tasks.get(runKey)?.phase._tag).toBe('Raised')
    const waited = cli(['wait', '--on=' + after.read], dir, path, true)
    expect(waited.code, waited.err).toBe(0)
    expect(waited.out).toContain('work add-budget ' + runKey + ' --on=' + after.read)
  })))))

// F1 + E2: the Project page uses the current clock (not the last event's timestamp) for
// run budget status and next-step words. With a fake browser clock and ZERO events written
// after the deadline (no backdating), advancing time past the 1m limit surfaces both the
// owner's next-step words and the Add budget form on an idle Sent root.
test('the page shows the add-budget form on an idle, spent Sent root using the current clock', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    const leafKey = TaskKey.make('task:idle-sent-root')
    let project = yield* active(journal)
    const { key: draftKey, ...draft } = draftFor(project, leafKey)
    const live = [...project.sessions.values()].find((held) => held._tag === 'Live')
    if (live?._tag !== 'Live') throw new Error('Missing live session')
    project = (yield* sendTask(journal, draftKey, project.read, {
      ...draft, name: 'Idle Sent run', summary: { lead: 'Wait with a 1-minute budget.', points: ['Wait with a 1-minute budget.'] }, brief: 'Wait with a 1-minute budget.',
      labels: [], artifact: { _tag: 'None' }, run: runFor({ budget: budget(undefined, 1) }),
    } as never).pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host' as const, session: live }) }))).state
    expect(project.tasks.get(leafKey)?.phase._tag).toBe('Sent')
    const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
    let browser
    try {
      browser = yield* Effect.promise(() => openProjectPage(server.url.href))
      yield* Effect.promise(() => browser.page.clock.install({ time: Date.now() }))
      yield* Effect.promise(() => browser.page.evaluate(() => { location.hash = '#board' }))
      yield* Effect.promise(() => browser.read(Number(project.read)))
      const card = browser.page.locator(`[id=${JSON.stringify(leafKey)}]`)
      const turn = browser.page.locator('section[aria-label="Your turn"]')
      // Before the 1-minute deadline, the Add budget form is not shown yet.
      expect(yield* Effect.promise(() => turn.getByLabel('Minutes to add').count())).toBe(0)
      // Advance the browser clock past the 1-minute limit with NO journal event written.
      yield* Effect.promise(() => browser.page.clock.fastForward(120_000))
      yield* Effect.promise(() => turn.getByRole('button', { name: 'Add budget', exact: true }).waitFor())
      // The card offers the owner's choice first; the fields open only after the choice.
      expect(yield* Effect.promise(() => turn.getByLabel('Minutes to add').count())).toBe(0)
      yield* Effect.promise(() => turn.getByRole('button', { name: 'Add budget', exact: true }).click())
      const input = turn.getByLabel('Minutes to add')
      yield* Effect.promise(() => input.waitFor())
      // The row is Your turn; open the task for its next-step words and budget meter.
      yield* Effect.promise(() => card.locator('.task-open').click())
      const text = yield* Effect.promise(() => card.innerText())
      expect(text).toContain('next: you choose the fix')
      expect(text).toContain('Run basis: None')
      expect(text).toContain('Run budget:')
      expect(text).toContain('Run concurrency: 1')
      expect(text).toContain('spent')
      yield* Effect.promise(() => input.fill('10'))
      // Also backdate the journal's open event so the server's real clock agrees the run is spent when POST arrives.
      backdateRunOpen(path, leafKey, 5)
      const addAt = (basis: number) => Effect.gen(function* () {
        yield* Effect.promise(() => turn.getByRole('button', { name: 'Add budget', exact: true }).click())
        let latest = yield* readOpenProject(journal)
        const deadline = Date.now() + 5000
        while (latest.read === basis && Date.now() < deadline) {
          yield* Effect.promise(() => Bun.sleep(25))
          latest = yield* readOpenProject(journal)
        }
        return latest
      })
      let updated = yield* addAt(Number(project.read))
      // The watcher may raise the idle, spent run between the page's clock and the click,
      // leaving the page's read behind. The raised run keeps the Add budget form; read the
      // current position and let the owner's step run once more.
      if (updated.tasks.get(leafKey)?.phase._tag !== 'Sent') {
        expect(updated.tasks.get(leafKey)?.phase._tag).toBe('Raised')
        yield* Effect.promise(() => browser.read(Number(updated.read)))
        yield* Effect.promise(() => turn.getByLabel('Minutes to add').fill('10'))
        updated = yield* addAt(Number(updated.read))
      }
      expect(updated.read).toBeGreaterThan(project.read)
      expect(updated.tasks.get(leafKey)?.phase._tag).toBe('Sent')
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
  })))))

// D9: one card at a time. The oldest wait is the budget raise, labelled by its reason; the
// question behind it appears only after the budget is settled, with no counter at one.
test('the board shows one owner wait at a time and settles to the next', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    let project = yield* spentRunWithPart(journal)
    yield* cliQuestion(journal, ownerAuthority, 'question', 'owner', project.read, Bun.YAML.stringify({
      key: 'question:after-budget', text: 'Which rule applies after the budget?',
      expects: shortAnswer, owner: { _tag: 'Project' },
    }))
    project = yield* readOpenProject(journal)
    const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
    let browser
    try {
      browser = yield* Effect.promise(() => openProjectPage(server.url.href))
      yield* Effect.promise(() => browser.read(Number(project.read)))
      yield* Effect.promise(() => browser.page.evaluate(() => { location.hash = '#board' }))
      const turn = browser.page.locator('section[aria-label="Your turn"]')
      yield* Effect.promise(() => turn.getByText('1 of 2 waiting', { exact: true }).waitFor())
      expect(yield* Effect.promise(() => turn.locator('.turn-list > li').count())).toBe(1)
      const first = yield* Effect.promise(() => turn.innerText())
      expect(first).toContain('Budget spent · Metered run')
      expect(first).not.toContain('system problem')
      for (const action of ['Add budget', 'Take as is', 'Drop'])
        expect(yield* Effect.promise(() => turn.getByRole('button', { name: action, exact: true }).count())).toBe(1)
      expect(first).not.toContain(runKey)
      expect(yield* Effect.promise(() => turn.getByRole('form', {
        name: 'Which rule applies after the budget?' }).count())).toBe(0)
      yield* Effect.promise(() => turn.getByRole('button', { name: 'Add budget', exact: true }).click())
      const tokens = turn.getByLabel('Tokens to add')
      yield* Effect.promise(() => tokens.waitFor())
      yield* Effect.promise(() => tokens.fill('10'))
      const basis = Number(project.read)
      yield* Effect.promise(() => turn.getByRole('button', { name: 'Add budget', exact: true }).click())
      let latest = yield* readOpenProject(journal)
      const deadline = Date.now() + 5000
      while (latest.read === basis && Date.now() < deadline) {
        yield* Effect.promise(() => Bun.sleep(25))
        latest = yield* readOpenProject(journal)
      }
      expect(latest.read).toBeGreaterThan(basis)
      yield* Effect.promise(() => browser.read(Number(latest.read)))
      const question = turn.getByRole('form', { name: 'Which rule applies after the budget?' })
      yield* Effect.promise(() => question.waitFor())
      expect(yield* Effect.promise(() => turn.getByText('1 of 2 waiting', { exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => turn.getByText('1 of 1 waiting', { exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => turn.locator('.turn-list > li').count())).toBe(1)
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
  })))))

// The budget raise keeps Take as is only when a retained result exists; an empty run offers
// just Add budget and Drop on its raise card.
test('the board budget raise offers Take as is only with a retained result', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    const project = yield* spentRun(journal)
    const phase = project.tasks.get(runKey)?.phase
    if (phase?._tag !== 'Raised') throw new Error('Expected the spent run raise')
    expect(takeAsIsEligibility(phase)).toBe('WrongMove')
    const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
    let browser
    try {
      browser = yield* Effect.promise(() => openProjectPage(server.url.href))
      yield* Effect.promise(() => browser.read(Number(project.read)))
      yield* Effect.promise(() => browser.page.evaluate(() => { location.hash = '#board' }))
      const turn = browser.page.locator('section[aria-label="Your turn"]')
      yield* Effect.promise(() => turn.getByText('Budget spent · Metered run', { exact: true }).waitFor())
      for (const action of ['Add budget', 'Drop'])
        expect(yield* Effect.promise(() => turn.getByRole('button', { name: action, exact: true }).count())).toBe(1)
      expect(yield* Effect.promise(() => turn.getByRole('button', { name: 'Take as is', exact: true }).count())).toBe(0)
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
  })))))
