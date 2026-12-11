import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Effect, Schema } from 'effect'
import { bootstrapSocket } from '../adapters/live/bootstrap.ts'
import { ProposalKey, ReadPosition, StaffingPlan } from '../core/schema/project.ts'
import { create, open, staff, subscription } from '../src/store/project.probe.ts'
import { cliProposal, direction, proposeStaffing } from '../src/store/proposal.probe.ts'

const bin = resolve(import.meta.dir, '../bin/work.js')
const quote = (word) => "'" + word.replaceAll("'", "'\\''") + "'"
const terminal = (args) => ['script', '-qec', [process.execPath, bin, ...args].map(quote).join(' '), '/dev/null']
const project = () => {
  const scratch = mkdtempSync(join(tmpdir(), 'owner-pty-'))
  const dir = join(scratch, 'repo')
  mkdirSync(dir)
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  return { scratch, dir, db: join(scratch, 'project.db') }
}
// The AI's own shell has no token and no terminal; a staff pane has the token its launch wrote.
const run = (args, { dir, db, env = {}, tty = false } = {}) => {
  const command = tty ? terminal(args) : [process.execPath, bin, ...args]
  const childEnv = { ...process.env, WORK_DIR: dir, ARISTOTELES_DB: db, ...env }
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
// Onboarding staffing and direction proposals wait for the owner directly; no fresh reviewer
// serves them. The shipped CLI then launches the real staff session whose token moves we check.
const reviewedOnboarding = (dir, db, worker) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(db, 'Create', pathToFileURL(dir))
  const opened = yield* create(journal, [], worker)

  const staffingKey = ProposalKey.make('proposal:staffing')
  const staffingLine = { line: 'Proposal', key: staffingKey }
  const plan = { staff: new Map([[worker.key, worker]]), subscriptions: new Map([[subscription.key, subscription]]) }
  const staffingValue = { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' }
  const proposedStaffing = yield* proposeStaffing(journal, opened.state, plan, staffingKey)
  const submittedStaffing = yield* cliProposal(journal, proposedStaffing.state,
    { ...staffingLine, move: 'submit', input: { value: staffingValue, risk: { _tag: 'None' } } })
  const directionKey = ProposalKey.make('proposal:direction')
  const directionLine = { line: 'Proposal', key: directionKey }
  const openedDirection = yield* cliProposal(journal, submittedStaffing.state, { ...directionLine, move: 'open',
    input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: direction } })
  const submittedDirection = yield* cliProposal(journal, openedDirection.state,
    { ...directionLine, move: 'submit', input: { value: direction, risk: { _tag: 'None' } } })
  for (const key of [staffingKey, directionKey])
    if (submittedDirection.state.proposals.get(key)?.phase._tag !== 'WaitingForOwner')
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
