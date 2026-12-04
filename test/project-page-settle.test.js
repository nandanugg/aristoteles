// A child task's drop is settled by its sender (the parent role's staff), not the owner. The
// served page must not offer the owner a form the submission refuses; it names the sender. The
// HTTP check proves the refused path the page used to invite.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect } from 'effect'
import { startProjectServer } from '../adapters/web/project-server.ts'
import { observeSession } from '../core/actions/staff-session.ts'
import { Goal, Name, Rationale, TaskKey } from '../core/schema/project.ts'
import {
  create, host, open, ownerInput, pipeline, session, staffInput, withJournal,
} from '../src/store/project.probe.ts'
import { activateTasks, artifactQuote, draftFor } from '../src/store/task.probe.ts'
import { startWork } from '../src/store/project-activation.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const part = (key, role = host.key, order = { _tag: 'Independent' }) => ({
  task: TaskKey.make('task:' + key),
  name: Name.make('Part ' + key),
  goal: Goal.make('Complete the part.'),
  role,
  order,
  why: Rationale.make('This part fits one attempt.'),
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

test('a child Dropped task names its sender and refuses the owner’s settle', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(path)
    gitOwner(dir)
    let project = yield* active(journal)

    const parentKey = TaskKey.make('task:child-settle-parent')
    const first = TaskKey.make('task:child-settle')
    const second = TaskKey.make('task:child-settle-second')
    const { key: parentDraftKey, ...draft } = draftFor(project, parentKey, host, pipeline)
    project = (yield* ownerInput(journal, {
      read: project.read, line: 'Task', key: parentDraftKey, move: 'open',
      input: { _tag: 'Partition', ...draft, partition: plan([
        part('child-settle', host.key),
        part('child-settle-second', host.key, { _tag: 'Serial', after: [first], needs: 'Finished' }),
      ]) },
    })).state
    project = (yield* staffInput(journal, { read: project.read, line: 'Task', key: first, move: 'next', input: {} }, session)).state
    const why = Rationale.make('The child is no longer needed.')
    // The child's sender is the parent role's staff, so the stop request is theirs.
    project = (yield* staffInput(journal, {
      read: project.read, line: 'Task', key: first, move: 'drop',
      input: { why, found: { _tag: 'None' } },
    }, session)).state
    project = (yield* observeSession(journal, project, session.key, 'Ended')).state
    expect(project.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'None' } })
    expect(project.tasks.get(second)?.phase).toMatchObject({ _tag: 'Sent' })

    const server = yield* Effect.promise(() => startProjectServer(dir, { ARISTOTELES_DB: path }, 0))
    try {
      yield* Effect.promise(async () => {
        const browser = await openProjectPage(server.url.href)
        try {
          await browser.page.evaluate(() => { location.hash = '#board' })
          await browser.read(Number(project.read))
          const card = browser.page.getByRole('article', { name: 'Part child-settle', exact: true })
          await card.waitFor()
          await card.getByText('Dropped', { exact: true }).waitFor()
          expect(await card.getByRole('button', { name: 'Report the finding', exact: true }).count()).toBe(0)
          await card.getByText('Only the sender, Worker, can report the finding.', { exact: true }).waitFor()
          await card.getByText('the sender reports the finding', { exact: false }).waitFor()

          const response = await fetch(new URL('/api/project/submissions', server.url), {
            method: 'POST',
            headers: { origin: server.url.origin, 'content-type': 'application/json' },
            body: JSON.stringify({
              read: project.read, line: 'Task', key: first, move: 'drop',
              input: { why, found: { _tag: 'Finished', evidence: [artifactQuote] } },
            }),
          })
          expect(response.status).toBe(403)
          expect((await response.json()).code).toBe('WrongActor')
        } finally {
          await browser.close()
        }
      })
    } finally {
      server.stop()
    }
  })))))
