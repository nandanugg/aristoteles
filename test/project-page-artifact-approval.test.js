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
import { Authority, submit } from '../core/actions/project.ts'
import { Submission, submissionParty } from '../core/schema/project.ts'
import { relayingHostSession } from '../core/state/act.ts'
import { sendTask } from '../core/actions/task.ts'
import { ApprovedFiles, ContextValue, Direction, Markdown, Name, ProposalKey, RelayedActKey, StaffSessionKey, TaskKey, boundHostSession, staffedIn } from '../core/schema/project.ts'
import { create, open, owner, session, staffInput, startSession, withJournal } from '../src/store/project.probe.ts'
import { cliProposal, direction, evidence, majorRisk } from '../src/store/proposal.probe.ts'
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
  const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value } })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) throw new Error('Missing direction proposal')
  const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
  const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
    input: { facts: evidence('Holds', 'Direction'), risk: majorRisk('An artifact is removed.') } },
  { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })
  expect(reviewed.state.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
  return reviewed.state
})

test('a direction acceptance on the page adds artifacts without replacing them and rechecks a removed one', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state, declared, ['Source', 'Report'])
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
      // The page shows the change read-only: the owner tells the host, which relays Accept.
      expect(yield* Effect.promise(() => dialog.getByText('Tell the host what you decide.', { exact: true }).count())).toBe(1)
      for (const action of ['Accept', 'Remove', 'Send back'])
        expect(yield* Effect.promise(() => dialog.getByRole('button', { name: action, exact: true }).count())).toBe(0)
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
    // The page server ends fixture sessions. Start a fresh bound host session, then relay the
    // owner's acceptance through its host as the read-only page directs.
    const stopped = yield* readOpenProject(journal)
    const restarted = yield* startSession(journal, stopped, {
      key: StaffSessionKey.make('session:' + '2'.repeat(32)), staff: session.staff,
      address: session.address, staffedIn: staffedIn(stopped),
    })
    const host = boundHostSession(restarted.state)
    if (!host) throw new Error('Missing bound host session for the relay')
    const relayed = yield* submit(journal, {
      read: restarted.state.read, line: 'Act', key: RelayedActKey.make('act:accept-artifacts'), _tag: 'relay',
      move: 'relay', input: { words: Markdown.make('Accept the new direction.'),
        move: { _tag: 'Accept', proposal: key } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session: host }) }))
    const accepted = relayed.state
    expect(accepted.phase._tag).toBe('Started')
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
