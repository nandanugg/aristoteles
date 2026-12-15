// A later direction version's artifacts are part of its B18 difference: the card shows the
// added and removed artifacts, acceptance adds to the approved set without replacing it, and
// work using a removed artifact is rechecked. Project.next no longer approves artifacts after
// activation.
import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { dirname } from 'node:path'
import { startProjectServer } from '../adapters/web/project-server.ts'
import { readOpenProject } from '../core/actions/staff-session.ts'
import { assignProposalReview } from '../core/actions/proposal.ts'
import { Authority } from '../core/actions/project.ts'
import { sendTask } from '../core/actions/task.ts'
import { ApprovedFiles, ContextValue, Direction, Name, ProposalKey, TaskKey, staffedIn } from '../core/schema/project.ts'
import { create, open, owner, session, staffInput, startSession, withJournal } from '../src/store/project.probe.ts'
import { startWork } from '../src/store/project-activation.probe.ts'
import { cliProposal, direction, evidence } from '../src/store/proposal.probe.ts'
import { activateTasks, artifactQuote, draftFor } from '../src/store/task.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const declared = Schema.decodeUnknownSync(Direction)({
  ...Schema.encodeSync(Direction)(direction),
  artifacts: [
    { name: 'Source', brief: 'The source read', access: 'Read', count: 'Many' },
    { name: 'Report', brief: 'The published report', access: 'Write', count: 'One' },
  ],
})
const revised = (artifacts) => Schema.decodeUnknownSync(Direction)({
  ...Schema.encodeSync(Direction)(declared), artifacts,
})
const files = Schema.decodeUnknownSync(ApprovedFiles)([
  { path: 'AGENTS.md', hash: 'a'.repeat(64), before: 'Unmarked' },
])
const latestDirection = (project) => {
  const accepted = [...project.proposals.values()].findLast(({ phase, subject }) =>
    phase._tag === 'Accepted' && subject.value._tag === 'Direction')
  if (accepted?.phase._tag !== 'Accepted' || accepted.subject.value._tag !== 'Direction')
    throw new Error('Missing an accepted direction')
  return { kind: 'Direction', name: accepted.subject.value.name, number: accepted.phase.number }
}

// Open a task naming an artifact and report a write citing it.
const writeTask = (journal, named, live) => Effect.gen(function* () {
  const project = yield* readOpenProject(journal)
  const key = TaskKey.make('task:' + named.toLowerCase())
  const { key: _key, ...base } = draftFor(project)
  yield* sendTask(journal, key, project.read, {
    ...base, labels: [], artifact: { _tag: 'Named', name: Name.make(named), instance: ContextValue.make('shared') },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session: live }) }))
  const begun = yield* staffInput(journal, {
    read: (yield* readOpenProject(journal)).read, line: 'Task', key, move: 'next', input: {},
  }, live)
  const reported = yield* staffInput(journal, {
    read: begun.state.read, line: 'Task', key, move: 'next',
    input: { attempt: 1, answer: 'Result', found: { _tag: 'Partly', evidence: [
      { ...artifactQuote, source: { _tag: 'Artifact', name: Name.make(named) } }] },
    files: [{ path: 'artifact', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }] },
  }, live)
  return { key, state: reported.state }
})

// Draft, submit and review a direction proposal so the owner's card waits on the page.
const waitingDirection = (journal, project, key, value) => Effect.gen(function* () {
  const line = { line: 'Proposal', key }
  const opened = yield* cliProposal(journal, project, { ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'Version', version: latestDirection(project) }, value,
  } })
  const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value, risk: { _tag: 'None' } } })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) throw new Error('Missing direction proposal')
  const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
  const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
    input: { facts: evidence('Holds', 'Direction') } },
  { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })
  expect(reviewed.state.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
  return reviewed.state
})

test('a direction acceptance on the page adds artifacts without replacing them and rechecks a removed one', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state, declared, ['Source', 'Report'])
    const started = (yield* startWork(journal, active)).state
    // Open work using Report, which the next direction version removes.
    const reportTask = yield* writeTask(journal, 'Report', session)
    const v2 = revised([declared.artifacts[0], { name: 'Ledger', brief: 'The ledger write', access: 'Write', count: 'One' }])
    const key = ProposalKey.make('proposal:artifacts-v2')
    const project = yield* waitingDirection(journal, started, key, v2)
    expect(Bun.spawnSync(['git', 'init', '-q', dirname(dirname(path))]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', dirname(dirname(path)), 'config', 'user.name', owner.name]).exitCode).toBe(0)
    const server = yield* Effect.promise(() => startProjectServer(dirname(dirname(path)), 'test', {}, 0))
    let browser
    try {
      // The post-activation artifact approval is gone: the HTTP route refuses Project.next.
      const refused = yield* Effect.promise(() => fetch(new URL('/api/project/submissions', server.url), {
        method: 'POST', headers: { origin: server.url.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ read: project.read, line: 'Project', move: 'next',
          input: { files } }),
      }))
      expect(refused.status).toBe(409)
      expect((yield* Effect.promise(() => refused.json())).code).toBe('WrongMove')
      // After activation the direction's artifact difference belongs to the Directions screen:
      // onboarding itself is the view-only setup page and shows no artifact list.
      browser = yield* Effect.promise(() => openProjectPage(new URL('#directions', server.url).href))
      yield* Effect.promise(() => browser.read(Number(project.read)))
      const directions = browser.page.locator('section[aria-label="Directions"]')
      yield* Effect.promise(() => directions.waitFor())
      const card = directions.locator('button.review-card[data-state="WaitingForOwner"]')
        .filter({ hasText: 'Write a document' }).first()
      yield* Effect.promise(() => card.dispatchEvent('click'))
      const dialog = browser.page.getByRole('dialog', { name: 'Direction', exact: true })
      const changes = dialog.locator('[aria-label="Artifact changes"]')
      yield* Effect.promise(() => changes.waitFor())
      const words = yield* Effect.promise(() => changes.innerText())
      expect(words).toContain('+ Ledger')
      expect(words).toContain('- Report')
      yield* Effect.promise(() => dialog.getByRole('button', { name: 'Accept', exact: true }).click())
      let accepted = yield* readOpenProject(journal)
      const deadline = Date.now() + 5000
      while ((accepted.phase._tag !== 'Active' && accepted.phase._tag !== 'Started' ||
          !accepted.phase.artifacts.includes(Name.make('Ledger'))) && Date.now() < deadline) {
        yield* Effect.promise(() => Bun.sleep(25))
        accepted = yield* readOpenProject(journal)
      }
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
    const accepted = yield* readOpenProject(journal)
    if (accepted.phase._tag !== 'Active' && accepted.phase._tag !== 'Started') throw new Error('Phase changed')
    // The added artifact joined the set; the earlier approved artifact was not replaced.
    expect(accepted.phase.artifacts).toContain(Name.make('Source'))
    expect(accepted.phase.artifacts).toContain(Name.make('Ledger'))
    // A write naming the added artifact is admitted. The server ends fixture sessions, so a
    // fresh host session serves the run when the old one stopped.
    let live = [...accepted.sessions.values()].find((held) => held._tag === 'Live')
    if (!live) {
      const restored = yield* readOpenProject(journal)
      const key = 'session:' + '2'.repeat(32)
      const restarted = yield* startSession(journal, restored, {
        key, staff: session.staff, address: session.address, staffedIn: staffedIn(restored),
      })
      live = [...restarted.state.sessions.values()].find((held) => held._tag === 'Live' && held.key === key)
    }
    const written = yield* writeTask(journal, 'Ledger', live)
    expect(written.state.tasks.get(written.key)?.phase._tag).toBe('ReadyToReview')
    // The Report work was rechecked by the acceptance.
    const events = yield* journal.eventsAfter(0)
    expect(events.some((event) => event.line === 'Task' && event.key === reportTask.key &&
      event.move === 'recheck')).toBe(true)
  })))))
