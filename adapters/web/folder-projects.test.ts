import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DateTime, Effect } from 'effect'
import { Authority } from '../../core/actions/project.ts'
import { readProjectWithHistory, startChild } from '../../core/actions/staff-session.ts'
import { sendTask } from '../../core/actions/task.ts'
import { openTickets, projectCard } from '../../core/derived/project/folder-projects.ts'
import { ownerWaits } from '../../core/derived/project/owner-waits.ts'
import {
  Name, ProjectName, Rationale, TaskKey, type Of, type Project,
} from '../../core/schema/project.ts'
import {
  openEmptyProjectJournal, PROJECT_APPLICATION, PROJECT_FORMAT,
} from '../../core/services/project.ts'
import type { Journal } from '../../core/services/project.ts'
import { pageRecordUrl } from '../live/project-page.ts'
import {
  activateTasks, commandOutcomes, draftFor, promptDirection, reportReview, resultInput, reviewAs, send, taskKey,
  toWorking,
} from '../../src/store/task.probe.ts'
import {
  create, open, ownerInput, session, staffInput, startTestServer, withJournal,
} from '../../src/store/project.probe.ts'
import { listFolderProjects, openFolderProject } from './folder-projects.ts'

const areaIn = (dir: string, name: string) => join(dir, '.work', name)

const sendNamed = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, name: string,
) => Effect.gen(function* () {
  const { key: _key, ...draft } = draftFor(project, key)
  return yield* sendTask(journal, key, project.read, { ...draft, name: Name.make(name) }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session } as const) }),
  )
})

// A started project with one raised root task: an open ticket and an owner wait for its sender.
const makeAlpha = (area: string) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(area)
  const created = yield* create(journal)
  const active = yield* activateTasks(journal, created.state, promptDirection)
  const sent = yield* send(journal, active.read)
  const raised = yield* staffInput(journal, {
    read: sent.state.read, line: 'Task', key: taskKey, move: 'tooBig',
    input: { reason: 'TooBig', why: Rationale.make('This is too broad.') },
  })
  return raised.state
})))

// A later project in the folder opens straight to Started on the shared workflow, with no tasks.
const makeBeta = (area: string) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(area)
  return (yield* create(journal)).state
})))

const addBroken = (dir: string) => {
  const area = areaIn(dir, 'broken')
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, 'journal.db'), 'not a database')
}

const addOld = (dir: string) => {
  const area = areaIn(dir, 'old')
  mkdirSync(area, { recursive: true })
  const db = new Database(join(area, 'journal.db'))
  try {
    db.exec(`CREATE TABLE project_event (row);
      PRAGMA application_id = ${PROJECT_APPLICATION};
      PRAGMA user_version = ${PROJECT_FORMAT - 1};`)
  } finally {
    db.close()
  }
}

const addUnopened = (dir: string) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  yield* openEmptyProjectJournal(dir, ProjectName.make('ghost'))
})))

test('open tickets are current root tasks in journal order and dropped tasks are left out', () => withJournal(async (path) => {
  const tickets = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    const active = yield* activateTasks(journal, created.state, promptDirection)
    const first = yield* sendNamed(journal, active, TaskKey.make('task:first'), 'First ticket')
    const second = yield* sendNamed(journal, first.state, TaskKey.make('task:second'), 'Second ticket')
    expect(openTickets(second.state).map(String)).toEqual(['First ticket', 'Second ticket'])
    const dropped = yield* ownerInput(journal, {
      read: second.state.read, line: 'Task', key: TaskKey.make('task:first'), move: 'drop',
      input: { why: Rationale.make('Not needed.'), found: { _tag: 'None' } },
    })
    return openTickets(dropped.state).map(String)
  })))
  expect(tickets).toEqual(['Second ticket'])
}))

test('a Requested root task is still an open ticket', () => withJournal(async (path) => {
  const tickets = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const requested = yield* ownerInput(journal, {
      read: working.state.read, line: 'Task', key: taskKey, move: 'drop',
      input: { why: Rationale.make('Stop it.'), found: { _tag: 'None' } },
    })
    expect(requested.state.tasks.get(taskKey)?.phase._tag).toBe('Requested')
    return openTickets(requested.state).map(String)
  })))
  expect(tickets).toEqual(['First work'])
}))

test('a Done root task is not an open ticket', () => withJournal(async (path) => {
  const tickets = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal, promptDirection)
    const reported = yield* staffInput(journal, resultInput(working.state.read))
    const entered = yield* commandOutcomes(journal, reported.state.read)
    const assigned = yield* startChild(journal, entered.state, taskKey, session, 'Review')
    const done = yield* reportReview(journal, assigned.state, 'Holds',
      { line: 'Task', key: taskKey }, reviewAs(assigned.state))
    expect(done.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    return openTickets(done.state).map(String)
  })))
  expect(tickets).toEqual([])
}))

test('projectCard derives waits with ownerWaits for the owner', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  const alpha = areaIn(dir, 'alpha')
  await makeAlpha(alpha)
  const loaded = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(alpha, 'Read')
    return yield* readProjectWithHistory(journal)
  })))
  const now = DateTime.makeUnsafe(1_700_000_000_000)
  const waits = ownerWaits(loaded.project, loaded.project.owner, loaded.events, now, loaded.history)
  const card = projectCard(ProjectName.make('alpha'), loaded.project, loaded.events, loaded.history, now)
  expect(card.waits).toEqual(waits)
  expect(card.tickets.map(String)).toEqual(['First work'])
  expect(card.waits.map(({ subject, for: duty }) => ({ subject: subject._tag, duty })))
    .toEqual([{ subject: 'Task', duty: 'Split' }])
}))

test('listFolderProjects lists readable projects sorted, skips bad journals and does not write', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  const alpha = areaIn(dir, 'alpha')
  const beta = areaIn(dir, 'beta')
  await makeAlpha(alpha)
  await makeBeta(beta)
  addBroken(dir)
  addOld(dir)
  await addUnopened(dir)
  const files = [
    join(alpha, 'journal.db'),
    join(dir, '.aristoteles', 'guidance.db'),
    join(areaIn(dir, 'broken'), 'journal.db'),
    join(areaIn(dir, 'old'), 'journal.db'),
    join(areaIn(dir, 'ghost'), 'journal.db'),
  ]
  const before = files.map((file) => readFileSync(file))
  const cards = await listFolderProjects(dir, process.env)
  expect(cards.map(({ name }) => String(name))).toEqual(['alpha', 'beta'])
  expect(cards.map((card) => Object.keys(card).sort()))
    .toEqual([['name', 'tickets', 'waits'], ['name', 'tickets', 'waits']])
  expect(cards[0]!.tickets.map(String)).toEqual(['First work'])
  expect(cards[0]!.waits).toHaveLength(1)
  expect(cards[0]!.waits[0]).toMatchObject({
    subject: { _tag: 'Task', task: { key: taskKey, name: 'First work' } }, for: 'Split',
  })
  expect(cards[1]).toEqual({ name: ProjectName.make('beta'), tickets: [], waits: [] })
  expect(files.map((file) => readFileSync(file))).toEqual(before)
}))

test('the projects route returns folder cards with only the card fields and checks the host', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  const alpha = areaIn(dir, 'alpha')
  await makeAlpha(alpha)
  await makeBeta(areaIn(dir, 'beta'))
  addBroken(dir)
  const server = await startTestServer(alpha, {}, 0)
  try {
    const response = await fetch(new URL('/api/project/projects', server.url))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = await response.json() as {
      readonly projects: readonly {
        readonly name: string
        readonly tickets: readonly string[]
        readonly waits: readonly {
          readonly subject: { readonly _tag: string; readonly task?: { readonly key: string; readonly name: string; readonly questions: unknown } }
          readonly for: string
        }[]
      }[]
    }
    expect(Object.keys(body)).toEqual(['projects'])
    expect(body.projects.map((card) => card.name)).toEqual(['alpha', 'beta'])
    expect(body.projects.map((card) => Object.keys(card).sort()))
      .toEqual([['name', 'tickets', 'waits'], ['name', 'tickets', 'waits']])
    expect(body.projects[0]!.tickets).toEqual(['First work'])
    expect(body.projects[0]!.waits).toHaveLength(1)
    expect(body.projects[0]!.waits[0]).toMatchObject({
      subject: { _tag: 'Task', task: { key: taskKey, name: 'First work' } }, for: 'Split',
    })
    expect(Array.isArray(body.projects[0]!.waits[0]!.subject.task?.questions)).toBe(true)
    expect(body.projects[1]).toEqual({ name: 'beta', tickets: [], waits: [] })
    const foreign = await fetch(new URL('/api/project/projects', server.url), {
      headers: { host: 'attacker.invalid' },
    })
    expect(foreign.status).toBe(403)
  } finally {
    server.stop()
  }
}))

test('the open route refuses a missing, invalid or unknown project name', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  const alpha = areaIn(dir, 'alpha')
  await makeAlpha(alpha)
  const server = await startTestServer(alpha, {}, 0)
  try {
    for (const query of ['', '?project=Bad_Name']) {
      const response = await fetch(new URL('/open' + query, server.url), { redirect: 'manual' })
      expect(response.status).toBe(400)
      expect(await response.text()).not.toBe('')
    }
    const missing = await fetch(new URL('/open?project=gamma', server.url), { redirect: 'manual' })
    expect(missing.status).toBe(409)
    expect(await missing.text()).toContain('gamma')
  } finally {
    server.stop()
  }
}))

test('the open route redirects to the current project and to a running sibling', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  const alpha = areaIn(dir, 'alpha')
  await makeAlpha(alpha)
  await makeBeta(areaIn(dir, 'beta'))
  const server = await startTestServer(alpha, {}, 0)
  const sibling = await startTestServer(areaIn(dir, 'beta'), {}, 0)
  try {
    const record = fileURLToPath(pageRecordUrl(dir, ProjectName.make('beta')))
    mkdirSync(dirname(record), { recursive: true })
    writeFileSync(record, JSON.stringify({ pid: process.pid, port: Number(sibling.url.port) }), { mode: 0o600 })
    const same = await fetch(new URL('/open?project=alpha', server.url), { redirect: 'manual' })
    expect(same.status).toBe(302)
    expect(same.headers.get('location')).toBe('/')
    const other = await fetch(new URL('/open?project=beta', server.url), { redirect: 'manual' })
    expect(other.status).toBe(302)
    expect(other.headers.get('location')).toBe(sibling.url.href)
  } finally {
    sibling.stop()
    server.stop()
  }
}))

test('openFolderProject starts a stopped sibling with WORK_NO_OPEN and redirects once its page answers', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  const alpha = areaIn(dir, 'alpha')
  await makeAlpha(alpha)
  await makeBeta(areaIn(dir, 'beta'))
  const sibling = await startTestServer(areaIn(dir, 'beta'), {}, 0)
  try {
    const calls: Array<{
      readonly dir: string
      readonly name: ProjectName
      readonly argv: readonly string[]
      readonly env: Readonly<Record<string, string | undefined>>
    }> = []
    const response = await openFolderProject(dir, ProjectName.make('alpha'), 'beta',
      { ...process.env, WORK_PAGE_PLAIN: '1' }, async (callDir, name, argv, env) => {
        calls.push({ dir: callDir, name, argv: [...argv], env })
        const record = fileURLToPath(pageRecordUrl(dir, ProjectName.make('beta')))
        mkdirSync(dirname(record), { recursive: true })
        writeFileSync(record, JSON.stringify({ pid: process.pid, port: Number(sibling.url.port) }), { mode: 0o600 })
        return 0
      })
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(sibling.url.href)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.dir).toBe(dir)
    expect(String(calls[0]!.name)).toBe('beta')
    expect(calls[0]!.argv).toEqual(['start', '--detach', '--project=beta'])
    expect(calls[0]!.env.WORK_NO_OPEN).toBe('1')
  } finally {
    sibling.stop()
  }
}))

test('openFolderProject reports a failed sibling page start with 409 or 503 text', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  const alpha = areaIn(dir, 'alpha')
  await makeAlpha(alpha)
  await makeBeta(areaIn(dir, 'beta'))
  const unavailable = await openFolderProject(dir, ProjectName.make('alpha'), 'beta',
    process.env, async () => 3)
  expect(unavailable.status).toBe(503)
  expect(await unavailable.text()).toContain('beta')
  const refused = await openFolderProject(dir, ProjectName.make('alpha'), 'beta',
    process.env, async () => 1)
  expect(refused.status).toBe(409)
  expect(await refused.text()).toContain('beta')
}))
