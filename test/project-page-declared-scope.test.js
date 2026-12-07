// The direction dialog shows the declared fact names and artifact set the owner accepts. A task
// may name only those facts; the shipped send command refuses an undeclared one.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect, Schema } from 'effect'
import { assignProposalReview } from '../core/actions/proposal.ts'
import { startProjectServer } from '../adapters/web/project-server.ts'
import { Direction } from '../core/schema/project.ts'
import { create, open, session, withJournal } from '../src/store/project.probe.ts'
import { activateTasks } from '../src/store/task.probe.ts'
import { startWork } from '../src/store/project-activation.probe.ts'
import { cliProposal, direction, evidence } from '../src/store/proposal.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const declared = Schema.decodeUnknownSync(Direction)({
  ...direction,
  facts: ['Audience', 'System'],
  artifacts: [
    { name: 'Report', summary: 'The published report', access: 'Write', count: 'One' },
    { name: 'Source', summary: 'The repository the report reads', access: 'Read', count: 'Many' },
  ],
})
const gitOwner = (dir) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}
const active = (journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  return (yield* startWork(journal, yield* activateTasks(journal, opened.state, declared))).state
})
const waitingDirection = (journal, project, key) => Effect.gen(function* () {
  const line = { line: 'Proposal', key }
  const opened = yield* cliProposal(journal, project, { ...line, move: 'open',
    input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: declared } })
  const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value: declared } })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) throw new Error('Missing direction proposal')
  const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
  return (yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
    input: { facts: evidence('Holds', 'Direction') } },
  { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })).state
})

test('the direction dialog shows the declared facts and artifact set', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(path)
    gitOwner(dir)
    const activeProject = yield* active(journal)
    const key = 'proposal:declared-scope'
    const project = yield* waitingDirection(journal, activeProject, key)
    expect(project.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')

    const server = yield* Effect.promise(() => startProjectServer(dir, { ARISTOTELES_DB: path }, 0))
    let browser
    try {
      browser = yield* Effect.promise(() => openProjectPage(server.url.href))
      yield* Effect.promise(() => browser.page.evaluate(() => { location.hash = '#onboarding' }))
      yield* Effect.promise(() => browser.read(Number(project.read)))
      const card = browser.page.locator(`[id=${JSON.stringify(key)}]`)
      yield* Effect.promise(() => card.getByRole('button', { name: 'Read direction', exact: true }).click())
      const dialog = browser.page.getByRole('dialog', { name: 'Direction', exact: true })
      const facts = dialog.getByRole('region', { name: 'Facts and targets' })
      yield* Effect.promise(() => facts.getByText('Audience', { exact: true }).waitFor())
      yield* Effect.promise(() => facts.getByText('System', { exact: true }).waitFor())
      const artifacts = facts.getByRole('list', { name: 'Declared targets' })
      yield* Effect.promise(() => artifacts.getByText('Report', { exact: true }).waitFor())
      yield* Effect.promise(() => artifacts.getByText('Source', { exact: true }).waitFor())
      yield* Effect.promise(() => artifacts.getByText('Write', { exact: true }).waitFor())
      yield* Effect.promise(() => artifacts.getByText('Read', { exact: true }).waitFor())
      yield* Effect.promise(() => artifacts.getByText('One', { exact: true }).waitFor())
      yield* Effect.promise(() => artifacts.getByText('Many', { exact: true }).waitFor())
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
  })))))
