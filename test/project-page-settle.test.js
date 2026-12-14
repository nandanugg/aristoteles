// A child task's drop or settle is the sender's (the parent role's staff), not the owner's. The
// served page must not offer the owner a form the submission refuses; it names the sender. The
// HTTP checks prove the refused path the page used to invite, and the root test keeps the
// owner's own Dropped settle form working.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect } from 'effect'
import { startProjectServer } from '../adapters/web/project-server.ts'
import { observeSession } from '../core/actions/staff-session.ts'
import { Brief, Name, Rationale, TaskKey } from '../core/schema/project.ts'
import {
  create, host, open, ownerInput, pipeline, session, staffInput, withJournal,
} from '../src/store/project.probe.ts'
import { activateTasks, artifactQuote, draftFor, send } from '../src/store/task.probe.ts'
import { startWork } from '../src/store/project-activation.probe.ts'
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
  return (yield* startWork(journal, yield* activateTasks(journal, opened.state))).state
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
          await card.getByText('Dropped', { exact: true }).waitFor()
          expect(await card.getByRole('button', { name: 'Report the finding', exact: true }).count()).toBe(0)
          await card.getByText('Only the sender, Worker, can report the finding.', { exact: true }).waitFor()
          await card.getByText('the sender reports the finding', { exact: false }).waitFor()

          const sent = browser.page.getByRole('article', { name: 'Part child-settle-second', exact: true })
          await sent.locator('.task-open').click()
          await sent.getByText('Sent', { exact: true }).waitFor()
          expect(await sent.getByRole('button', { name: 'Drop task', exact: true }).count()).toBe(0)
          expect(await sent.getByRole('textbox', { name: 'Why drop this task?', exact: true }).count()).toBe(0)
          await sent.getByText('Only the sender, Worker, can drop this task.', { exact: true }).waitFor()

          const raised = browser.page.getByRole('article', { name: 'Part child-settle-third', exact: true })
          await raised.locator('.task-open').click()
          await raised.getByText('Raised', { exact: true }).waitFor()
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

test('a root Dropped task shows Report the finding and the owner settles it', () =>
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
          await card.getByText('Dropped', { exact: true }).waitFor()
          await card.getByRole('button', { name: 'Report the finding', exact: true }).waitFor()
          await card.getByRole('combobox', { name: 'What did this attempt find?' }).selectOption('Finished')
          await card.getByRole('textbox', { name: 'File you looked at', exact: true }).fill('artifact')
          await card.getByRole('textbox', { name: 'First line', exact: true }).fill('1')
          await card.getByRole('textbox', { name: 'Last line', exact: true }).fill('1')
          await card.getByRole('textbox', { name: 'What it showed', exact: true }).fill('7')
          await card.getByRole('button', { name: 'Report the finding', exact: true }).click()
          await card.getByText('Found: Finished', { exact: true }).waitFor()
          expect(await card.getByRole('button', { name: 'Report the finding', exact: true }).count()).toBe(0)
          const settled = (await (await fetch(new URL('/api/project/snapshot', server.url))).json())
            .project.tasks.find((task) => task.key === key)
          expect(settled.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'Finished' } })
        } finally {
          await browser.close()
        }
      })
    } finally {
      server.stop()
    }
  })))))
