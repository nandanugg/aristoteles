// The owner may approve more targets after activation with the same approval act, and a
// task runs against a newly approved target.
import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { dirname } from 'node:path'
import { startProjectServer } from '../adapters/web/project-server.ts'
import { readOpenProject } from '../core/actions/staff-session.ts'
import { Authority } from '../core/actions/project.ts'
import { sendTask } from '../core/actions/task.ts'
import { ContextValue, Direction, Name, TaskKey, staffedIn } from '../core/schema/project.ts'
import { create, open, owner, session, staffInput, startSession, withJournal } from '../src/store/project.probe.ts'
import { startWork } from '../src/store/project-activation.probe.ts'
import { direction } from '../src/store/proposal.probe.ts'
import { activateTasks, artifactQuote, begin, draftFor, send } from '../src/store/task.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const declared = Schema.decodeUnknownSync(Direction)({
  ...Schema.encodeSync(Direction)(direction),
  targets: [
    { name: 'Source', summary: 'The source read', access: 'Read', count: 'Many' },
    { name: 'Report', summary: 'The published report', access: 'Write', count: 'One' },
  ],
})

test('the owner approves a later target on the page and a task runs against it', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    // Source is approved at activation; Report is declared but not approved.
    const active = yield* activateTasks(journal, opened.state, declared, ['Source'])
    const started = yield* startWork(journal, active)
    const first = yield* send(journal, started.state.read)
    yield* begin(journal, first.state.read)
    expect(Bun.spawnSync(['git', 'init', '-q', dirname(path)]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', dirname(path), 'config', 'user.name', owner.name]).exitCode).toBe(0)
    const server = yield* Effect.promise(() => startProjectServer(dirname(path), { ARISTOTELES_DB: path }, 0))
    let browser
    let project = yield* readOpenProject(journal)
    try {
      browser = yield* Effect.promise(() => openProjectPage(server.url.href))
      yield* Effect.promise(() => browser.read(Number(project.read)))
      const page = browser.page
      yield* Effect.promise(() => page.getByRole('button', { name: 'Settings', exact: true }).click())
      const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
      yield* Effect.promise(() => dialog.getByRole('tab', { name: 'Settings', exact: true }).click())
      const targets = dialog.locator('[aria-label="Approved targets"]')
      const report = targets.getByRole('checkbox', { name: /Report/u })
      yield* Effect.promise(() => report.waitFor())
      expect(yield* Effect.promise(() => report.isChecked())).toBe(false)
      yield* Effect.promise(() => report.check())
      yield* Effect.promise(() => targets.getByRole('button', { name: 'Approve targets', exact: true }).click())
      const deadline = Date.now() + 5000
      while ((project.phase._tag !== 'Active' && project.phase._tag !== 'Started' ||
          !project.phase.targets.includes(Name.make('Report'))) && Date.now() < deadline) {
        yield* Effect.promise(() => Bun.sleep(25))
        project = yield* readOpenProject(journal)
      }
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
    if (project.phase._tag !== 'Active' && project.phase._tag !== 'Started') throw new Error('Phase changed')
    expect(project.phase.targets).toEqual([Name.make('Source'), Name.make('Report')])
    // A task naming the newly approved target now runs. The server ends fixture sessions,
    // so a fresh one serves the run after it stops.
    const secondKey = 'session:' + '2'.repeat(32)
    const restored = yield* readOpenProject(journal)
    yield* startSession(journal, restored, {
      key: secondKey, staff: session.staff, pane: session.pane, staffedIn: staffedIn(restored),
    })
    const live = yield* readOpenProject(journal)
    const second = [...live.sessions.values()].find((held) => held._tag === 'Live' && held.key === secondKey)
    const key = TaskKey.make('task:approved')
    const { key: _key, ...base } = draftFor(live)
    yield* sendTask(journal, key, live.read, {
      ...base, facts: [{ name: Name.make('Report'), value: ContextValue.make('shared') }],
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session: second }) }))
    const begun = yield* staffInput(journal, {
      read: (yield* readOpenProject(journal)).read, line: 'Task', key, move: 'next', input: {},
    }, second)
    const reported = yield* staffInput(journal, {
      read: begun.state.read, line: 'Task', key, move: 'next',
      input: { attempt: 1, summary: 'Result', found: { _tag: 'Partly', evidence: [
        { ...artifactQuote, target: { _tag: 'Target', name: Name.make('Report') } }] },
      files: [{ path: 'artifact', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }] },
    }, second)
    expect(reported.state.tasks.get(key).phase._tag).toBe('ReadyToReview')
  })))))
