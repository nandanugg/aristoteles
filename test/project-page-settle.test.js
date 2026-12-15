// A child task's drop or settle is the sender's (the parent role's staff), not the owner's. The
// served page must not offer the owner a form the submission refuses; it names the sender. The
// HTTP checks prove the refused path the page used to invite, and the root test keeps the
// owner's own Dropped settle form working.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect } from 'effect'
import { startProjectServer } from '../adapters/web/project-server.ts'
import { Authority, submit } from '../core/actions/project.ts'
import { observeSession, readOpenProject } from '../core/actions/staff-session.ts'
import { Brief, Markdown, Name, Rationale, RelayedActKey, StaffSessionKey, TaskKey, boundHostSession, staffedIn } from '../core/schema/project.ts'
import {
  create, host, open, ownerInput, pipeline, session, staffInput, startSession, withJournal,
} from '../src/store/project.probe.ts'
import { activateTasks, artifactQuote, draftFor, send } from '../src/store/task.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const part = (key, stage, order = { _tag: 'Independent' }) => ({
  task: TaskKey.make('task:' + key),
  name: Name.make('Part ' + key),
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: Brief.make('Complete the part.'),
  stage,
  order,
  why: Rationale.make('This part fits one attempt.'),
  reviewer: 'role:pipeline',
  labels: [],
  artifact: { _tag: 'None' },
})
const plan = (parts) => ({ why: 'Separate the work by purpose.', reviewFit: 'Review the handoff in one pass.', parts })
const active = (journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  return yield* activateTasks(journal, opened.state)
})
const gitOwner = (dir) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}

test('a child Sent, Raised or Dropped task names its sender and refuses the owner', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    let project = yield* active(journal)

    const parentKey = TaskKey.make('task:child-settle-parent')
    const first = TaskKey.make('task:child-settle')
    const second = TaskKey.make('task:child-settle-second')
    const third = TaskKey.make('task:child-settle-third')
    const { key: parentDraftKey, ...draft } = draftFor(project, parentKey, host, pipeline)
    const stage = draft.stage
    project = (yield* ownerInput(journal, {
      read: project.read, line: 'Task', key: parentDraftKey, move: 'open',
      input: { _tag: 'Partition', ...draft, partition: plan([
        part('child-settle', stage),
        part('child-settle-second', stage, { _tag: 'Serial', after: [first], needs: 'Finished' }),
        part('child-settle-third', stage),
      ]) },
    })).state
    project = (yield* staffInput(journal, { read: project.read, line: 'Task', key: first, move: 'next', input: {} }, session)).state
    project = (yield* staffInput(journal, { read: project.read, line: 'Task', key: third, move: 'next', input: {} }, session)).state
    project = (yield* staffInput(journal, {
      read: project.read, line: 'Task', key: third, move: 'raise',
      input: { attempt: 1, reason: 'TooBig', evidence: [artifactQuote] },
    }, session)).state
    const why = Rationale.make('The child is no longer needed.')
    // The child's sender is the parent role's staff, so the stop request is theirs.
    project = (yield* staffInput(journal, {
      read: project.read, line: 'Task', key: first, move: 'drop',
      input: { why, found: { _tag: 'None' } },
    }, session)).state
    project = (yield* observeSession(journal, project, session.key, 'Ended')).state
    expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'None' } })
    expect(project.tasks.get(second)?.phase).toMatchObject({ _tag: 'Sent' })
    expect(project.tasks.get(third)?.phase).toMatchObject({ _tag: 'Raised' })

    const server = yield* Effect.promise(() => startProjectServer(dir, 'test', {}, 0))
    try {
      yield* Effect.promise(async () => {
        const browser = await openProjectPage(server.url.href)
        try {
          await browser.page.evaluate(() => { location.hash = '#board' })
          await browser.read(Number(project.read))
          const card = browser.page.getByRole('article', { name: 'Part child-settle', exact: true })
          await card.waitFor()
          await card.locator('.task-open').click()
          await card.locator('.state', { hasText: 'Dropped' }).waitFor()
          expect(await card.getByRole('button', { name: 'Report the finding', exact: true }).count()).toBe(0)
          await card.getByText('Only the sender, Worker, can report the finding.', { exact: true }).waitFor()
          await card.getByText('the sender reports the finding', { exact: false }).waitFor()

          const sent = browser.page.getByRole('article', { name: 'Part child-settle-second', exact: true })
          await sent.locator('.task-open').click()
          await sent.locator('.state', { hasText: 'Sent' }).waitFor()
          expect(await sent.getByRole('button', { name: 'Drop task', exact: true }).count()).toBe(0)
          expect(await sent.getByRole('textbox', { name: 'Why drop this task?', exact: true }).count()).toBe(0)
          await sent.getByText('Only the sender, Worker, can drop this task.', { exact: true }).waitFor()

          const raised = browser.page.getByRole('article', { name: 'Part child-settle-third', exact: true })
          await raised.locator('.task-open').click()
          await raised.locator('.state', { hasText: 'Raised' }).waitFor()
          expect(await raised.getByRole('button', { name: 'Drop task', exact: true }).count()).toBe(0)
          await raised.getByText('Only the sender, Worker, can drop this task.', { exact: true }).waitFor()

          const post = (key, reason, found) => fetch(new URL('/api/project/submissions', server.url), {
            method: 'POST',
            headers: { origin: server.url.origin, 'content-type': 'application/json' },
            body: JSON.stringify({
              read: project.read, line: 'Task', key, move: 'drop',
              input: { why: reason, found },
            }),
          })
          for (const [key, reason, found] of [
            [first, why, { _tag: 'Finished', evidence: [artifactQuote] }],
            [second, why, { _tag: 'None' }],
            [third, Rationale.make('The owner cannot drop this child.'), { _tag: 'None' }],
          ]) {
            const response = await post(key, reason, found)
            expect(response.status).toBe(403)
            expect((await response.json()).code).toBe('WrongActor')
          }
        } finally {
          await browser.close()
        }
      })
    } finally {
      server.stop()
    }
  })))))

test('a root Dropped task shows the read-only wait and the host relays the settle finding', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    let project = yield* active(journal)
    const key = TaskKey.make('task:root-settle')
    project = (yield* send(journal, project.read, key, host, pipeline)).state
    project = (yield* staffInput(journal, {
      read: project.read, line: 'Task', key, move: 'next', input: {},
    }, session)).state
    const why = Rationale.make('The root task is no longer needed.')
    project = (yield* ownerInput(journal, {
      read: project.read, line: 'Task', key, move: 'drop',
      input: { why, found: { _tag: 'None' } },
    })).state
    project = (yield* observeSession(journal, project, session.key, 'Ended')).state
    expect(project.tasks.get(key)?.phase).toMatchObject({
      _tag: 'Dropped', found: { _tag: 'None' }, lastAttempt: { _tag: 'Attempted', number: 1 },
    })

    const server = yield* Effect.promise(() => startProjectServer(dir, 'test', {}, 0))
    try {
      yield* Effect.promise(async () => {
        const browser = await openProjectPage(server.url.href)
        try {
          await browser.page.evaluate(() => { location.hash = '#board' })
          await browser.read(Number(project.read))
          const card = browser.page.getByRole('article', { name: 'First work', exact: true })
          await card.locator('.task-open').click()
          await card.locator('.state', { hasText: 'Dropped' }).waitFor()
          expect(await card.getByRole('button', { name: 'Report the finding', exact: true }).count()).toBe(0)
          expect(await card.locator('form, input, select, textarea').count()).toBe(0)
          await card.getByText('Tell the host what you found to settle the drop.', { exact: true }).waitFor()
        } finally {
          await browser.close()
        }
      })
    } finally {
      server.stop()
    }

    // The page server ends fixture sessions: start a fresh bound host and relay the finding.
    const stopped = yield* readOpenProject(journal)
    const restarted = yield* startSession(journal, stopped, {
      key: StaffSessionKey.make('session:' + '2'.repeat(32)), staff: session.staff,
      address: session.address, staffedIn: staffedIn(stopped),
    })
    const live = boundHostSession(restarted.state)
    if (!live) throw new Error('Missing bound host session')
    const settled = yield* submit(journal, {
      read: restarted.state.read, line: 'Act', key: RelayedActKey.make('act:settle-root-drop'), _tag: 'relay',
      move: 'relay', input: {
        words: Markdown.make('The result is finished; settle the drop.'),
        move: { _tag: 'Drop', task: key, why, found: { _tag: 'Finished', evidence: [artifactQuote] } },
      },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session: live }) }))
    expect(settled.state.tasks.get(key)?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'Finished' } })
  })))))
