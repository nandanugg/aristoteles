import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Effect, Schema } from 'effect'
import { bootstrapSocket } from '../adapters/live/bootstrap.ts'
import { assignProposalReview } from '../core/actions/proposal.ts'
import { observeSession } from '../core/actions/staff-session.ts'
import { ApprovedFiles, ProposalKey, ReadPosition, StaffingPlan, StaffSessionKey, staffedIn } from '../core/schema/project.ts'
import { create, open, ownerInput, session, staff, startSession, subscription } from '../src/store/project.probe.ts'
import { cliProposal, direction, evidence, majorRisk, proposeStaffing } from '../src/store/proposal.probe.ts'

const bin = resolve(import.meta.dir, '../bin/work.js')
const quote = (word) => "'" + word.replaceAll("'", "'\\''") + "'"
const terminal = (args) => ['script', '-qec', [process.execPath, bin, ...args].map(quote).join(' '), '/dev/null']
const project = () => {
  const scratch = mkdtempSync(join(tmpdir(), 'owner-pty-'))
  const dir = join(scratch, 'repo')
  mkdirSync(dir)
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  return { scratch, dir, db: join(dir, '.work', 'test') }
}
// The AI's own shell has no token and no terminal; a staff pane has the token its launch wrote.
const run = (args, { dir, db, env = {}, tty = false } = {}) => {
  const command = tty ? terminal(args) : [process.execPath, bin, ...args]
  const childEnv = { ...process.env, WORK_DIR: dir, ...env }
  for (const name of ['ARISTOTELES_TOKEN', 'ARISTOTELES_SESSION', 'TMUX', 'TMUX_PANE', 'TMUX_SOCKET'])
    if (!(name in env)) delete childEnv[name]
  const result = Bun.spawnSync(command, { cwd: dir, env: childEnv })
  return {
    code: result.exitCode,
    out: result.stdout.toString().replaceAll('\r', ''),
    err: result.stderr.toString().replaceAll('\r', ''),
  }
}
const events = (dir, db) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(db, 'Read', pathToFileURL(dir))
  return yield* journal.eventsAfter(ReadPosition.make(0))
})))
// Activate the project so its post-activation proposals wait for the owner after fresh review;
// onboarding drafts are accepted only together by Accept and activate.
const reviewedOnboarding = (dir, db, worker) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(db, 'Create', pathToFileURL(dir))
  const opened = yield* create(journal, [], worker)

  const initStaffingKey = ProposalKey.make('proposal:init-staffing')
  const plan = { staff: new Map([[worker.key, worker]]), subscriptions: new Map([[subscription.key, subscription]]) }
  const staffingValue = { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' }
  const initStaffingDraft = yield* proposeStaffing(journal, opened.state, plan, initStaffingKey)
  const initStaffingSubmitted = yield* cliProposal(journal, initStaffingDraft.state,
    { line: 'Proposal', key: initStaffingKey, move: 'submit', input: { value: staffingValue } })
  const initDirectionKey = ProposalKey.make('proposal:init-direction')
  const initDirectionDraft = yield* cliProposal(journal, initStaffingSubmitted.state, {
    line: 'Proposal', key: initDirectionKey, move: 'open',
    input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: direction },
  })
  const initDirectionSubmitted = yield* cliProposal(journal, initDirectionDraft.state,
    { line: 'Proposal', key: initDirectionKey, move: 'submit', input: { value: direction } })
  const files = Schema.decodeUnknownSync(ApprovedFiles)([{ path: 'AGENTS.md', hash: 'a'.repeat(64), before: 'Unmarked' }])
  const activating = yield* ownerInput(journal, { read: initDirectionSubmitted.state.read, line: 'Project', move: 'next', input: { files } })
  const bootKey = StaffSessionKey.make('session:pty-boot')
  const started = yield* startSession(journal, activating.state, {
    key: bootKey, staff: worker.key, address: session.address, staffedIn: staffedIn(activating.state),
  })
  const live = started.state.sessions.get(bootKey)
  if (live?._tag !== 'Live') throw new Error('Missing bootstrap session')

  const reviewToOwner = (project, key, value, kind) => Effect.gen(function* () {
    const line = { line: 'Proposal', key }
    const submitted = yield* cliProposal(journal, project, { ...line, move: 'submit', input: { value } })
    const proposal = submitted.state.proposals.get(key)
    if (!proposal) throw new Error('Missing proposal ' + key)
    const assigned = yield* assignProposalReview(journal, proposal, live, submitted.state.read)
    return (yield* cliProposal(journal, assigned.state, {
      ...line, move: 'review', input: { findings: evidence('Holds', kind), risk: majorRisk('Owner review required.') },
    }, { _tag: 'Review', session: live, ...line, queuedIn: proposal.changedIn })).state
  })

  const staffingKey = ProposalKey.make('proposal:staffing')
  const proposedStaffing = yield* proposeStaffing(journal, started.state, plan, staffingKey)
  const reviewedStaffing = yield* reviewToOwner(proposedStaffing.state, staffingKey, staffingValue, 'Staffing')
  const directionKey = ProposalKey.make('proposal:direction')
  const openedDirection = yield* cliProposal(journal, reviewedStaffing, {
    line: 'Proposal', key: directionKey, move: 'open',
    input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: direction },
  })
  const reviewedDirection = yield* reviewToOwner(openedDirection.state, directionKey, direction, 'Direction')
  const ended = yield* observeSession(journal, reviewedDirection, bootKey, 'Ended')
  for (const key of [staffingKey, directionKey])
    if (ended.state.proposals.get(key)?.phase._tag !== 'WaitingForOwner')
      throw new Error('The fixture proposal ' + key + ' is not waiting for the owner.')
  return { read: (yield* journal.eventsAfter(ReadPosition.make(0))).at(-1).number, staffingKey, directionKey }
})))

test('the owner terminal accepts and sends back while the AI shell is refused', async () => {
  const { scratch, dir, db } = project()
  const tokenFile = join(scratch, 'staff-token')
  const launch = join(scratch, 'staff-launch')
  try {
    writeFileSync(launch, `#!/bin/sh
set -e
if [ -n "$ARISTOTELES_LAUNCH_NONCE" ]; then
  ${quote(process.execPath)} ${quote(bin)} session ack "$ARISTOTELES_SESSION" >/dev/null 2>&1
fi
printf '%s' "$ARISTOTELES_TOKEN" > ${quote(tokenFile)}
exec sleep 60
`, { mode: 0o700 })
    const worker = { ...staff, launch }
    const fixture = await reviewedOnboarding(dir, db, worker)
    expect((await events(dir, db)).at(-1).number).toBe(fixture.read)

    const refused = run(['onboard', 'accept', fixture.staffingKey, '--on=' + fixture.read], { dir, db })
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('WrongActor')
    expect(refused.err).toContain('The owner’s terminal is required for this choice.')
    expect((await events(dir, db)).at(-1).number).toBe(fixture.read)

    const accepted = run(['onboard', 'accept', fixture.staffingKey, '--on=' + fixture.read], { dir, db, tty: true })
    expect(accepted.code).toBe(0)
    expect(accepted.out).toContain('Committed event ' + (fixture.read + 1) + '.')
    const afterAccept = await events(dir, db)
    expect(afterAccept.find(({ number }) => number === fixture.read + 1)).toMatchObject({
      line: 'Proposal', key: fixture.staffingKey, from: 'WaitingForOwner', move: 'accept', actor: { _tag: 'Human' },
    })
    expect(afterAccept.find(({ number }) => number === fixture.read + 2))
      .toMatchObject({ line: 'Project', move: 'apply' })
    const afterAcceptRead = afterAccept.at(-1).number

    const sentBack = run(['onboard', 'send-back', fixture.directionKey,
      '--why=The direction needs a narrower rule.', '--on=' + afterAcceptRead], { dir, db, tty: true })
    expect(sentBack.code).toBe(0)
    expect(sentBack.out).toContain('Committed event ' + (afterAcceptRead + 1) + '.')
    const afterSendBack = await events(dir, db)
    expect(afterSendBack.find(({ number }) => number === afterAcceptRead + 1)).toMatchObject({
      line: 'Proposal', key: fixture.directionKey, from: 'WaitingForOwner', move: 'sendBack',
      actor: { _tag: 'Human' }, input: { why: 'The direction needs a narrower rule.' },
    })

    const launched = run(['session', 'launch', worker.key], { dir, db, env: { TMUX_PANE: '%1' } })
    expect(launched.code).toBe(0)
    const sessionKey = /Staff session (session:[a-f0-9]{32})/u.exec(launched.out)?.[1]
    expect(sessionKey).toBeDefined()
    const deadline = Date.now() + 10_000
    while (!existsSync(tokenFile) && Date.now() < deadline) await Bun.sleep(50)
    expect(existsSync(tokenFile)).toBe(true)
    const token = readFileSync(tokenFile, 'utf8')
    expect(token).toMatch(/^run\.[a-f0-9]{32}\.[a-f0-9]{64}$/u)

    const current = (await events(dir, db)).at(-1).number
    writeFileSync(join(dir, 'token-direction.yaml'), Bun.YAML.stringify({
      line: 'Proposal', key: 'proposal:token-direction', move: 'open',
      input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: direction },
    }))
    const moved = run(['onboard', 'submit', '--on=' + current, '--file=token-direction.yaml'],
      { dir, db, env: { ARISTOTELES_TOKEN: token } })
    expect(moved.code).toBe(0)
    expect(moved.out).toContain('Committed event ' + (current + 1) + '.')
    expect((await events(dir, db)).find(({ number }) => number === current + 1)).toMatchObject({
      line: 'Proposal', key: 'proposal:token-direction', from: null, move: 'open',
      actor: { _tag: 'Session', key: sessionKey },
    })
  } finally {
    Bun.spawnSync(['tmux', '-L', bootstrapSocket(dir), 'kill-server'])
    rmSync(scratch, { recursive: true, force: true })
  }
}, 40_000)
