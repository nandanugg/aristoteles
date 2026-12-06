// A run's own facts: a concurrency limit and a budget of tokens and wall minutes. The engine
// refuses a pickup past either limit; the run's sender raises Budget and the owner extends the
// limit with work add-budget or the page. The spend is each session's reported growth after
// the run opened, never a sum of attempts.
import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Effect, Result, Schema } from 'effect'
import { create, host, open, ownerInput, session, staffInput, startFixtureSession, withJournal } from '../src/store/project.probe.ts'
import { startWork } from '../src/store/project-activation.probe.ts'
import { activateTasks, draftFor, reportSessionUsage, reviewAs } from '../src/store/task.probe.ts'
import { direction } from '../src/store/proposal.probe.ts'
import { Authority, submit } from '../core/actions/project.ts'
import { readOpenProject, startChild } from '../core/actions/staff-session.ts'
import { recordTaskCommands } from '../core/actions/task.ts'
import { runBudgetStatus } from '../core/derived/project/usage.ts'
import {
  addBudgetInput, BudgetMinutes, Direction, Name, TaskKey, TokenCount, parentOf, runBudgetFact, runConcurrency,
  takeAsIsEligibility, type Of, type Project,
} from '../core/schema/project.ts'
import { PROJECT_APPLICATION, PROJECT_FORMAT } from '../src/store/schema.ts'
import { openProjectJournal } from '../src/store/project.ts'
import { Env } from '../src/services/io.ts'
import { startProjectServer } from '../adapters/web/project-server.ts'

const bin = resolve(import.meta.dir, '../bin/work.js')
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'"
const cli = (args: readonly string[], dir: string, path: string, tty = false) => {
  const command = tty
    ? ['script', '-qec', [process.execPath, bin, ...args].map(quote).join(' '), '/dev/null']
    : [process.execPath, bin, ...args]
  const result = Bun.spawnSync(command, {
    cwd: dir, env: { ...process.env, WORK_DIR: dir, ARISTOTELES_DB: path }, timeout: 60_000,
  })
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}
const gitOwner = (dir: string) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}

const runDirection = Schema.decodeUnknownSync(Direction)({
  ...direction,
  name: 'Meter the run', summary: 'Work two items under one budget.',
  text: 'Work each item the run names.',
  standards: [],
  facts: ['budget', 'concurrency', 'mode', 'Item'],
  stages: [
    { ...direction.stages[0], name: 'Change set', work: 'Name each item once.' },
    { ...direction.stages[0], name: 'Work', work: 'Do the item.' },
  ],
})
const runKey = TaskKey.make('task:run-budget')
const itemA = TaskKey.make('task:item-a')
const itemB = TaskKey.make('task:item-b')
const part = (task: Of<typeof TaskKey>, item: string) => ({
  task, name: 'Item ' + item, goal: 'Do ' + item + '.', role: host.key,
  order: { _tag: 'Independent' as const }, why: 'One item.', facts: [{ name: 'Item', value: item }],
})
const plan = (...parts: ReturnType<typeof part>[]) => ({
  why: 'The run works two items.', reviewFit: 'One review reads both items.', parts,
})
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)
const budget = (tokens: number, minutes: number) => ({ tokens: TokenCount.make(tokens), minutes: BudgetMinutes.make(minutes) })

const active = (journal: Parameters<typeof create>[0]) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const started = (yield* startWork(journal, yield* activateTasks(journal, opened.state, runDirection))).state
  return (yield* startFixtureSession(journal, started)).state
})

const openRun = (
  journal: Parameters<typeof create>[0], project: Project, facts: readonly { readonly name: string; readonly value: unknown }[],
  parts = [part(itemA, 'A'), part(itemB, 'B')], key = runKey,
) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, key)
  return yield* Effect.result(ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, name: 'Metered run', goal: 'Work the items under a budget.', facts, partition: plan(...parts) },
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
        attempt: Number(phase.attempt.number), summary: 'Finished ' + item,
        files: [{ path: 'artifact-' + item, image: { _tag: 'Present', contents: item }, changed: [{ first: 1, last: 1 }] }],
      },
    })).state
    const ready = (yield* recordTaskCommands(journal, key, reported.read, [])).state
    const assigned = (yield* startChild(journal, ready, key, session, 'Review')).state
    return (yield* submit(journal, {
      ...line(key), read: assigned.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned, line(key))) }))).state
  })

const evidence = {
  _tag: 'Quote' as const, file: 'artifact-A', lines: { first: 1, last: 1 }, text: 'A',
  source: { _tag: 'None' as const }, target: { _tag: 'None' as const },
}
const raiseBudget = (journal: Parameters<typeof create>[0], project: Project) => ownerInput(journal, {
  read: project.read, line: 'Task', key: runKey, move: 'raise',
  input: { attempt: 1, reason: 'Budget', evidence: [evidence], found: { _tag: 'None' } },
})
const addBudgetMove = (journal: Parameters<typeof create>[0], project: Project, who: 'owner' | 'staff', value = { tokens: 5, minutes: 0 }) => {
  const input = addBudgetInput.make({ value: budget(value.tokens, value.minutes) })
  const request = { read: project.read, line: 'Task' as const, key: runKey, move: 'addBudget' as const, input }
  return Effect.result(who === 'owner' ? ownerInput(journal, request) : staffInput(journal, request))
}

// A run that picked up its first item, finished it, reported 5 tokens and raised Budget.
const spentRun = (journal: Parameters<typeof create>[0]) => Effect.gen(function* () {
  let project = yield* active(journal)
  const opened = yield* openRun(journal, project, [
    { name: 'budget', value: budget(5, 100) }, { name: 'concurrency', value: '1' },
  ])
  project = Result.getOrThrow(opened).state
  const picked = yield* pickup(journal, project, itemA)
  project = Result.getOrThrow(picked).state
  project = yield* finishWorking(journal, project, itemA, 'A')
  yield* reportSessionUsage(journal, TokenCount.make(5))
  project = yield* readOpenProject(journal)
  const refused = yield* pickup(journal, project, itemB)
  expect(Result.isFailure(refused)).toBe(true)
  if (Result.isFailure(refused)) {
    expect(refused.failure.code).toBe('WrongMove')
    expect(String(refused.failure.why)).toContain('budget')
  }
  return (yield* ownerInput(journal, raiseBudgetInput(project))).state
})
const raiseBudgetInput = (project: Project) => ({
  read: project.read, line: 'Task' as const, key: runKey, move: 'raise' as const,
  input: { attempt: 1, reason: 'Budget' as const, evidence: [evidence], found: { _tag: 'None' as const } },
})

test('a run works within its budget and concurrency', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* active(journal)
    project = Result.getOrThrow(yield* openRun(journal, project, [
      { name: 'budget', value: budget(100, 100) }, { name: 'concurrency', value: '2' }, { name: 'mode', value: 'Fast' },
    ])).state
    expect(runBudgetFact(project.tasks.get(runKey)!)?.tokens).toBe(100)
    expect(runConcurrency(project.tasks.get(runKey)!)).toBe(2)
    project = Result.getOrThrow(yield* pickup(journal, project, itemA)).state
    project = Result.getOrThrow(yield* pickup(journal, project, itemB)).state
    expect(project.tasks.get(itemA)?.phase._tag).toBe('Working')
    expect(project.tasks.get(itemB)?.phase._tag).toBe('Working')
  })))))

test('a run refuses a pickup past its concurrency', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* active(journal)
    project = Result.getOrThrow(yield* openRun(journal, project, [{ name: 'concurrency', value: '1' }])).state
    project = Result.getOrThrow(yield* pickup(journal, project, itemA)).state
    const refused = yield* pickup(journal, project, itemB)
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) expect(refused.failure.code).toBe('NoCapacity')
  })))))

test('a run refuses a pickup past its tokens, then the owner extends it from the CLI', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(path)
    gitOwner(dir)
    const raised = yield* spentRun(journal)
    expect(raised.tasks.get(runKey)?.phase._tag).toBe('Raised')
    const phase = raised.tasks.get(runKey)!.phase
    if (phase._tag === 'Raised') expect(takeAsIsEligibility(phase)).toBe('WrongMove')
    const empty = cli(['add-budget', runKey, '--on=' + raised.read, '--tokens=0', '--minutes=0'], dir, path, true)
    expect(empty.code).not.toBe(0)
    const added = cli(['add-budget', runKey, '--on=' + raised.read, '--tokens=5', '--minutes=0'], dir, path, true)
    expect(added.code, added.err + added.out).toBe(0)
    const project = yield* readOpenProject(journal)
    expect(project.tasks.get(runKey)?.phase._tag).toBe('Split')
    const picked = yield* pickup(journal, project, itemB)
    expect(Result.isSuccess(picked)).toBe(true)
  })))))

test('a spent run counts wall time as well as tokens', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* active(journal)
    project = Result.getOrThrow(yield* openRun(journal, project, [
      { name: 'budget', value: budget(100, 1) },
    ])).state
    const later = project.tasks.get(runKey)!.at
    const events = yield* journal.eventsAfter(project.read)
    const soon = runBudgetStatus(project, project.tasks.get(runKey)!, events, later)
    expect(soon.spent).toBe('Available')
    const after = runBudgetStatus(project, project.tasks.get(runKey)!, events,
      Schema.decodeUnknownSync(Schema.DateTimeUtcFromString)('2099-01-01T00:00:00.000Z'))
    expect(after.spent).toBe('Used')
    expect(after.limit.minutes).toBe(1)
  })))))

test('the page extends a budget with zero in one field and refuses zero in both', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(path)
    gitOwner(dir)
    const raised = yield* spentRun(journal)
    const server = yield* Effect.promise(() => startProjectServer(dir, { ARISTOTELES_DB: path }, 0))
    try {
      const post = (value: { tokens: number; minutes: number }) => fetch(new URL('/api/project/submissions', server.url), {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: server.url.origin },
        body: JSON.stringify({ read: raised.read, line: 'Task', key: runKey, move: 'addBudget',
          input: addBudgetInput.make({ value: budget(value.tokens, value.minutes) }) }),
      })
      const empty = yield* Effect.promise(() => post({ tokens: 0, minutes: 0 }))
      const emptyReply = (yield* Effect.promise(() => empty.json())) as { code: string }
      expect(empty.status).toBe(400)
      expect(emptyReply.code).toBe('InvalidInput')
      expect((yield* readOpenProject(journal)).tasks.get(runKey)?.phase._tag).toBe('Raised')
      const zeroTokens = yield* Effect.promise(() => post({ tokens: 0, minutes: 5 }))
      expect(zeroTokens.status).toBe(200)
      const project = yield* readOpenProject(journal)
      expect(project.tasks.get(runKey)?.phase._tag).toBe('Split')
    } finally { server.stop() }
  })))))

test('a staff session cannot add budget, and the owner can still drop the run', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* spentRun(journal)
    const refused = yield* addBudgetMove(journal, raised, 'staff')
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) expect(refused.failure.code).toBe('WrongActor')
    const nonOwner = yield* Effect.result(submit(journal, {
      read: raised.read, line: 'Task', key: runKey, move: 'addBudget',
      input: addBudgetInput.make({ value: budget(100, 1) }),
    }).pipe(Effect.provideService(Authority, {
      actor: Effect.succeed({ _tag: 'Human', actor: { _tag: 'Human' }, name: Name.make('Other') }),
    })))
    expect(Result.isFailure(nonOwner)).toBe(true)
    if (Result.isFailure(nonOwner)) expect(nonOwner.failure.code).toBe('WrongActor')
    const dropped = (yield* ownerInput(journal, { ...line(runKey), read: raised.read, move: 'drop',
      input: { why: 'The run cannot finish.', found: { _tag: 'None' } } })).state
    expect(dropped.tasks.get(runKey)?.phase._tag).toBe('Dropped')
  })))))

test('a run fact is checked when the run opens', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* active(journal)
    const cases: readonly (readonly { name: string; value: unknown }[])[] = [
      [{ name: 'concurrency', value: '0' }],
      [{ name: 'concurrency', value: 'abc' }],
      [{ name: 'budget', value: 'fast' }],
      [{ name: 'mode', value: budget(1, 1) }],
      [{ name: 'Item', value: budget(1, 1) }],
    ]
    for (const facts of cases) {
      const opened = yield* openRun(journal, project, facts)
      expect(Result.isFailure(opened)).toBe(true)
      if (Result.isFailure(opened)) expect(opened.failure.code).toBe('InvalidInput')
    }
    expect(project.tasks.has(runKey)).toBe(false)
  })))))

test('an old format journal is refused', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(path)
    const old = join(dir, '.work', 'journal.db')
    mkdirSync(dirname(old), { recursive: true })
    const db = new Database(old)
    try {
      db.exec(`CREATE TABLE project_event (project TEXT, number INTEGER, event TEXT);
        PRAGMA application_id = ${PROJECT_APPLICATION};
        PRAGMA user_version = ${PROJECT_FORMAT - 1};`)
    } finally { db.close() }
    const refused = yield* Effect.result(openProjectJournal(pathToFileURL(dir), 'Read').pipe(
      Effect.provideService(Env, { vars: {} }), Effect.scoped))
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) {
      expect(refused.failure.code).toBe('InvalidInput')
      expect(String(refused.failure.why)).toMatch(new RegExp(`old format|format ${PROJECT_FORMAT}`, 'u'))
    }
  })))))
