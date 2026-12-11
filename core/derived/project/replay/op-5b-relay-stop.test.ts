import { expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Effect, Schema } from 'effect'
import { startProjectServer } from '../../../../adapters/web/project-server.ts'
import { bootstrapSocket, observeBootstrap } from '../../../../adapters/live/bootstrap.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { create, open, session, staff, staffInput, subscription, withJournal } from '../../../../src/store/project.probe.ts'
import { acceptSettings, acceptStaffing, cliProposal, settingsValue } from '../../../../src/store/proposal.probe.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { Direction, GuidanceText, ProposalKey, Rationale, RelayedActKey, boundHostSession , AiStaff } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { digest } from '../../../services/project.ts'
import {
  activateTasks, artifactQuote, begin, commandOutcomes, promptDirection, reportReview, resultInput, send, taskKey, taskLine,
} from '../../../../src/store/task.probe.ts'

// Review 9 finding 3 / brief 5 C3-C4: an owner-confirmed relayed drop runs the same preflight
// as the owner's direct drop. The interposed tmux kill reads the journal before the append and
// must already find the durable stop intent; the released proposal review then lands Removed
// in the same append. Before the fix the accept appended first (read 36 before the kill) and
// wrote no intent.

const proposalKey = ProposalKey.make('proposal:fix')
const proposalLine = { line: 'Proposal', key: proposalKey } as const
const act = RelayedActKey.make('act:owner-drop')
const why = Rationale.make('The pending fix does not change the result.')
const shellStaff = Schema.decodeUnknownSync(AiStaff)({ ...staff, launch: 'sh -c "sleep 90"' })
const fixValue = Direction.make({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({ ...standard,
    rules: standard.rules.map((rule) => ({ ...rule, text: GuidanceText.make('Use a clear result. Revision 1') })),
  })),
})

const shellProject = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [], shellStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[shellStaff.key, shellStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = yield* activateTasks(journal, staffed, promptDirection)
  return (yield* startWork(journal, active)).state
})
const working = (journal: Journal) => Effect.gen(function* () {
  const project = yield* shellProject(journal)
  const sent = yield* send(journal, project.read)
  const configured = yield* acceptSettings(journal, sent.state, settingsValue(0))
  return (yield* begin(journal, configured.read)).state
})
// A started task raised by a Breaks review, assessed, and given a fix proposal whose review
// child is assigned but has not reported yet.
const pendingFixReview = (journal: Journal) => Effect.gen(function* () {
  const project = yield* working(journal)
  const task = project.tasks.get(taskKey)
  if (task?.phase._tag !== 'Working') throw new Error('Expected an active attempt')
  const reported = yield* staffInput(journal, resultInput(project.read, 7, task.phase.attempt.number))
  const { state: queued } = yield* commandOutcomes(journal, reported.state.read)
  const { state: assigned } = yield* startChild(journal, queued, taskKey, session, 'Review')
  const raised = (yield* reportReview(journal, assigned, 'Breaks')).state
  const assessed = (yield* staffInput(journal, {
    ...taskLine, move: 'assess', read: raised.read, input: { missed: 'Guidance', why },
  })).state
  const submitted = (yield* cliProposal(journal, assessed, {
    ...proposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: taskKey }, risk: { _tag: 'Risky', why: 'It changes the direction beyond a scoped addition.' }, value: fixValue },
  }, { _tag: 'Staff', session })).state
  const proposal = submitted.proposals.get(proposalKey)
  const live = submitted.sessions.get(session.key)
  if (proposal?.phase._tag !== 'Reviewing' || proposal.phase.assignment._tag !== 'Waiting' || live?._tag !== 'Live')
    throw new Error('Expected the fix proposal to wait for a review')
  const reviewed = (yield* assignProposalReview(journal, proposal, live, submitted.read)).state
  const phase = reviewed.proposals.get(proposalKey)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected the assigned fix review')
  return { state: reviewed, queuedIn: phase.assignment.queuedIn }
})

const token = (run: string) => 'run.' + run + '.' + '8'.repeat(64)
const reviewRecord = (run: string, queuedIn: number, line: object) => ({
  _tag: 'Review', session: { _tag: 'Session', key: session.key }, verifier: digest(token(run)), queuedIn, line,
})
const runArea = (dir: string, journal: Journal, path: string) =>
  join(dir, '.work', 'project-runs', digest(journal.directory.href + '\0' + path))
const stopArea = (dir: string, journal: Journal, path: string) =>
  join(dir, '.work', 'project-stops', digest(journal.directory.href + '\0' + path))
const boot = (dir: string, key: string) => {
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  const started = mux('new-session', '-d', '-s', 'boot-' + key, 'sleep 90')
  if (started.exitCode !== 0) throw new Error('Could not start the fake pane ' + key)
  return mux
}
const relayDrop = (journal: Journal, read: number) => Effect.gen(function* () {
  const project = yield* readOpenProject(journal)
  const host = boundHostSession(project)
  if (!host) throw new Error('Expected the bound host')
  return yield* submit(journal, {
    read, line: 'Act', key: act, move: 'relay',
    input: { words: 'Drop it.', move: { _tag: 'Drop', task: taskKey, why, found: { _tag: 'Partly', evidence: [artifactQuote] } } },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host' as const, session: host }) }))
})

test('the owner HTTP yes on a relayed drop stops the fix review before it appends', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(path)
    const journal = yield* open(path)
    const { state, queuedIn } = yield* pendingFixReview(journal)
    const relayed = yield* relayDrop(journal, Number(state.read))
    expect(relayed.state.proposals.get(proposalKey)?.phase).toMatchObject({ _tag: 'Reviewing' })
    expect(relayed.state.acts.get(act)).toMatchObject({ phase: { _tag: 'Asked' } })
    const child = '9'.repeat(32)
    const area = runArea(directory, journal, path)
    mkdirSync(area, { recursive: true })
    writeFileSync(join(area, child + '.json'), JSON.stringify(reviewRecord(child, queuedIn, { _tag: 'Proposal', key: proposalKey })))
    const mux = boot(directory, child)
    // The bound staff session keeps the project's periodic observer from ending it.
    boot(directory, session.key.slice('session:'.length))
    expect(Bun.spawnSync(['git', 'init', '-q', directory]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', directory, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
    // The interposer reads the journal immediately before the real kill: the staged accept
    // must have written its intent and appended nothing yet.
    const shim = join(directory, 'shim')
    mkdirSync(shim)
    const seen = join(directory, 'before-stop')
    const real = Bun.which('tmux')
    if (!real) throw new Error('Missing tmux')
    writeFileSync(join(shim, 'tmux'), [
      '#!/bin/sh',
      'if [ "$5" = kill-session ] && [ "$7" = "=boot-' + child + '" ]; then',
      '  python3 - "$REVIEW_DB" "$REVIEW_STOP" > "$REVIEW_SEEN" <<\'PYSQL\'',
      'import os, sqlite3, sys',
      'intent = os.path.isdir(sys.argv[2]) and len(os.listdir(sys.argv[2])) > 0',
      'print("read", sqlite3.connect(sys.argv[1]).execute("select max(number) from project_event").fetchone()[0],',
      '      "intent", "yes" if intent else "no")',
      'PYSQL',
      'fi',
      'exec "$REVIEW_TMUX" "$@"',
      '',
    ].join('\n'), { mode: 0o700 })
    const saved = process.env.PATH
    process.env.PATH = shim + ':' + saved
    process.env.REVIEW_DB = path
    process.env.REVIEW_TMUX = real
    process.env.REVIEW_SEEN = seen
    process.env.REVIEW_STOP = stopArea(directory, journal, path)
    const server = yield* Effect.promise(() => startProjectServer(directory, { ARISTOTELES_DB: path }, 0))
    try {
      expect(observeBootstrap(directory, child)).toBe('live')
      const response = yield* Effect.promise(() => fetch(new URL('/api/project/submissions', server.url), {
        method: 'POST',
        headers: { origin: server.url.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ read: relayed.state.read, line: 'Act', key: act, move: 'accept', input: {} }),
      }))
      expect(response.status).toBe(200)
      const later = yield* readOpenProject(journal)
      expect(later.proposals.get(proposalKey)?.phase._tag).toBe('Removed')
      expect(later.tasks.get(taskKey)?.phase._tag).toBe('Dropped')
      for (let index = 0; index < 70 && !existsSync(seen); index++)
        yield* Effect.promise(() => Bun.sleep(30))
      expect(existsSync(seen)).toBe(true)
      expect(readFileSync(seen, 'utf8').trim()).toBe('read ' + String(relayed.state.read) + ' intent yes')
      // Act accept, the move Task drop and the Proposal remove land in that one append.
      expect(Number(later.read)).toBe(Number(relayed.state.read) + 3)
      // The stop landed before the append; a successful append clears its intent.
      expect(existsSync(stopArea(directory, journal, path)) ? readdirSync(stopArea(directory, journal, path)) : []).toEqual([])
      expect(observeBootstrap(directory, child)).toBe('ended')
      expect(existsSync(join(area, child + '.json'))).toBe(false)
    } finally {
      server.stop()
      process.env.PATH = saved
      delete process.env.REVIEW_DB; delete process.env.REVIEW_TMUX; delete process.env.REVIEW_SEEN; delete process.env.REVIEW_STOP
      chmodSync(area, 0o700)
      mux('kill-server')
    }
  })))), 60_000)
