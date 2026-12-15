import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { bootstrapSocket } from '../adapters/live/bootstrap.ts'
import { claudeProjectFolder } from '../adapters/live/usage-store.ts'
import { PROJECT_FORMAT } from '../src/store/schema.ts'
import { stopPageServer, trackPageServer, watchPageServers } from './page-server.ts'

watchPageServers()
const bin = resolve(import.meta.dir, '../bin/work.js')
const quote = (word) => "'" + word.replaceAll("'", "'\\''") + "'"
const terminal = (args) => ['script', '-qec', [process.execPath, bin, ...args].map(quote).join(' '), '/dev/null']
const project = () => {
  const dir = mkdtempSync(join(tmpdir(), 'work-cli-'))
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  return dir
}
const run = (args, { dir, env = {}, tty = false } = {}) => {
  const command = tty ? terminal(args) : [process.execPath, bin, ...args]
  const result = Bun.spawnSync(command, { cwd: dir, env: { ...process.env, WORK_DIR: dir, TMUX_PANE: '%1', ...env } })
  return {
    code: result.exitCode,
    out: result.stdout.toString().replaceAll('\r', ''),
    err: result.stderr.toString().replaceAll('\r', ''),
  }
}
const opening = (launch) => ({
  owner: { _tag: 'Human' },
  roles: {
    host: { key: 'role:host', name: 'Host', icon: 'https://example.test/icons/host.svg', responsibility: { number: 1, acceptedIn: 1,
      value: { summary: { lead: 'Send scoped work', points: ['Send scoped work'] }, introduction: 'Read the project.', duties: ['Send a task.'] } } },
    pipeline: { key: 'role:pipeline', name: 'Pipeline', icon: 'https://example.test/icons/pipeline.svg', responsibility: { number: 1, acceptedIn: 1,
      value: { summary: { lead: 'Review raised work', points: ['Review raised work'] }, introduction: 'Read the evidence.', duties: ['Record the cause.'] } } },
    work: [
      { key: 'role:writer', name: 'Writer', icon: 'https://example.test/icons/writer.svg', responsibility: { number: 1, acceptedIn: 1,
        value: { summary: { lead: 'Write the result', points: ['Write the result'] }, introduction: 'Read the brief.', duties: ['Write the result.'] } } },
    ],
  },
  staff: { _tag: 'Staff', key: 'staff:host', name: 'Host staff', roles: ['role:host'],
    subagents: { _tag: 'Present', count: 2, model: 'test-model', roles: ['role:host'] },
    model: 'test-model', launch, brief: { _tag: 'None' }, why: 'The host runs the project.', subscription: 'subscription:local' },
  subscription: { key: 'subscription:local', account: 'test', plan: 'fixed', usageWindow: 300,
    sessions: { _tag: 'Unlimited' }, estimate: { _tag: 'NoEstimate' } },
})
const put = (dir, name, value) => writeFileSync(join(dir, name), Bun.YAML.stringify(value))
const killServer = (dir) => Bun.spawnSync(['tmux', '-L', bootstrapSocket(dir), 'kill-server'])

test('the bin/work shim runs the CLI when bin is on PATH', () => {
  const root = resolve(import.meta.dir, '..')
  const result = Bun.spawnSync(['work', '--version'], {
    cwd: root, env: { ...process.env, PATH: join(root, 'bin') + ':' + process.env.PATH },
  })
  expect(result.exitCode).toBe(0)
  expect(result.stdout.toString()).toContain('aristoteles 0.1.0')
})

test('work help and --version name the install and recovery commands', () => {
  const dir = project()
  try {
    const help = run(['help'], { dir })
    expect(help.code).toBe(0)
    for (const line of [
      'work status',
      'work onboard check --file=project.yaml',
      'work onboard submit <token> --on=<read> --file=proposal.yaml',
      'work act relay <token> --on=<read> --file=act.yaml',
      'work usage --model',
      'work start [--project=<name>] [--detach]',
      'work stop',
      'work doctor',
      'work session ack <session>',
      'work session collect <session>',
      'work --version',
    ]) expect(help.out).toContain(line)
    for (const removed of [
      'work onboard accept',
      'work onboard remove',
      'work onboard send-back',
      'work activation',
      'work add-budget',
      'work take-as-is',
      '--tokens=',
    ]) expect(help.out).not.toContain(removed)
    const version = run(['--version'], { dir })
    expect(version.code).toBe(0)
    expect(version.out).toContain('aristoteles 0.1.0')
    expect(version.out).toContain('code root ' + resolve(import.meta.dir, '..'))
    expect(version.out).toContain('journal format ' + PROJECT_FORMAT)
    expect(version.out).toContain('bun ' + Bun.version)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('onboard check reads a valid opening file without a journal, and names the first bad field', () => {
  const dir = project()
  try {
    put(dir, 'project.yaml', opening('sleep 1'))
    const valid = run(['onboard', 'check', '--file=project.yaml'], { dir })
    expect(valid.code).toBe(0)
    expect(valid.out).toContain('OK · project.yaml is a valid opening file.')
    expect(existsSync(join(dir, '.work', 'test'))).toBe(false)
    expect(existsSync(join(dir, '.work'))).toBe(false)

    const extra = { ...opening('sleep 1'), people: [] }
    put(dir, 'bad.yaml', extra)
    const people = run(['onboard', 'check', '--file=bad.yaml'], { dir })
    expect(people.code).toBe(1)
    expect(people.err).toContain('["people"]')

    const noPipeline = opening('sleep 1')
    delete noPipeline.roles.pipeline
    put(dir, 'no-pipeline.yaml', noPipeline)
    const roles = run(['onboard', 'check', '--file=no-pipeline.yaml'], { dir })
    expect(roles.code).toBe(1)
    expect(roles.err).toContain('pipeline')

    const noWork = opening('sleep 1')
    noWork.roles.work = []
    put(dir, 'no-work.yaml', noWork)
    const projectRoles = run(['onboard', 'check', '--file=no-work.yaml'], { dir })
    expect(projectRoles.code).toBe(0)
    expect(projectRoles.out).toContain('OK · no-work.yaml is a valid opening file.')

    const missing = run(['onboard', 'check', '--file=missing.yaml'], { dir })
    expect(missing.code).toBe(1)
    expect(missing.err).toContain('Cannot read')
    expect(missing.err).toContain('missing.yaml')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('onboard check refuses unfilled REPLACE values and names them', () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  try {
    const placeholder = opening('REPLACE-launch-template --model {model} --session-id {session} {prompt}')
    placeholder.staff.model = 'REPLACE-model'
    placeholder.subscription = { ...opening('sleep 1').subscription,
      account: 'REPLACE-account', plan: 'REPLACE-plan' }
    put(dir, 'placeholder.yaml', placeholder)
    const check = run(['onboard', 'check', '--file=placeholder.yaml'], { dir })
    expect(check.code).toBe(1)
    for (const [path, value] of [
      ['staff.model', 'REPLACE-model'],
      ['staff.launch', 'REPLACE-launch-template --model {model} --session-id {session} {prompt}'],
      ['subscription.account', 'REPLACE-account'],
      ['subscription.plan', 'REPLACE-plan'],
    ]) expect(check.err).toContain(`${path} is ${value}`)
    expect(check.err).toContain('replace the REPLACE values in placeholder.yaml before opening')

    const open = run(['onboard', 'open', '--project=test', '--file=placeholder.yaml'], { dir, tty: true, env: { } })
    expect(open.code).toBe(1)
    expect(open.out + open.err).toContain('staff.model is REPLACE-model')

    const prose = opening('sleep 1')
    prose.roles.host.responsibility.value.duties = ['Replace the value when the brief changes.']
    put(dir, 'prose.yaml', prose)
    expect(run(['onboard', 'check', '--file=prose.yaml'], { dir }).code).toBe(0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the owner gate names a staff token, and the host opens without a TTY', () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  try {
    put(dir, 'project.yaml', opening('sleep 1'))
    const token = run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir,
      env: { ARISTOTELES_TOKEN: 'run.' + 'a'.repeat(32) + '.' + 'b'.repeat(64) } })
    expect(token.code).toBe(1)
    expect(token.err).toContain('without a staff session or token')

    const noTty = run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir,
      env: { } })
    expect(noTty.code).toBe(0)
    expect(noTty.out).toContain('Committed event 1.')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('start refuses a folder with no project and doctor reports the host tools', () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  try {
    const start = run(['start', '--detach'], { dir, env: { WORK_NO_OPEN: '1' } })
    expect(start.code).toBe(1)
    expect(start.err).toContain('No project is open here. Start one with `work session start --project=<name>`')
    put(dir, 'project.yaml', opening('sleep 1'))
    expect(run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir, tty: true, env: { } }).code).toBe(0)
    const page = run(['start', '--detach'], { dir, env: { WORK_NO_OPEN: '1' } })
    expect(page.code).toBe(0)
    expect(page.out).toContain('Project page http')
    trackPageServer(db, dir)
    run(['stop'], { dir, env: { } })
    const doctor = run(['doctor'], { dir, env: { } })
    expect(doctor.code).toBe(0)
    expect(doctor.out).toContain('ok   bun')
    expect(doctor.out).toContain('ok   git')
    expect(doctor.out).toContain('ok   tmux')
    expect(doctor.out).toContain('ok   page       plain detached (WORK_PAGE_PLAIN is set)')
    expect(doctor.out).toContain('ok   page tools')
    expect(doctor.out).not.toContain('flock')
    expect(doctor.out).toContain('format ' + PROJECT_FORMAT)
  } finally {
    stopPageServer(db, dir)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('doctor fails the page tools check when the page environment has neither tmux nor t3', () => {
  const dir = project()
  const home = mkdtempSync(join(tmpdir(), 'doctor-home-'))
  const empty = mkdtempSync(join(tmpdir(), 'doctor-path-'))
  try {
    const doctor = run(['doctor'], { dir, env: { HOME: home, PATH: empty, T3CODE_HOME: join(home, '.t3') } })
    expect(doctor.code).toBe(1)
    expect(doctor.out).toContain('FAIL page tools')
    expect(doctor.out).toContain('neither tmux nor t3 resolves from the page')
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(empty, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  }
})

test('doctor names a missing user bus for the plain page', () => {
  const dir = project()
  try {
    const env = { ...process.env, WORK_DIR: dir, WORK_PAGE_PLAIN: '1' }
    delete env.XDG_RUNTIME_DIR
    const result = Bun.spawnSync([process.execPath, bin, 'doctor'], { cwd: dir, env })
    const out = result.stdout.toString().replaceAll('\r', '')
    expect(result.exitCode).toBe(0)
    expect(out).toContain('no user bus (XDG_RUNTIME_DIR is unset)')
    expect(out).toContain('a plain page stops at logout unless lingering is on')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('doctor fails the page check when neither systemd nor a plain page can work', () => {
  const dir = project()
  mkdirSync(join(dir, '.work', 'test'), { recursive: true })
  writeFileSync(join(dir, '.work', 'test', 'project-ui'), 'not a folder\n')
  try {
    const doctor = run(['doctor', '--project=test'], { dir, env: { WORK_PAGE_PLAIN: '1' } })
    expect(doctor.code).toBe(1)
    expect(doctor.out).toContain('FAIL page       unavailable (')
    expect(doctor.out).toContain('the page record folder cannot be written')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('session launch warns about a dead pane, and observe reports starting then ended', () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  try {
    put(dir, 'project.yaml', opening('sleep 0.5 # {prompt}'))
    const env = { }
    expect(run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir, tty: true, env }).code).toBe(0)
    const launch = run(['session', 'launch', 'staff:host'], { dir, tty: true, env })
    expect(launch.code).toBe(0)
    expect(launch.out).toContain('The session was created, but its pane exited. Check the staff launch template sleep 0.5 # {prompt}.')
    const key = /Staff session (session:[a-f0-9]{32})/u.exec(launch.out)?.[1]
    expect(key).toBeDefined()
    const observe = run(['session', 'observe', key], { dir, tty: true, env })
    expect(observe.code).toBe(0)
    expect(observe.out).toContain('The session has ended.')
  } finally { killServer(dir); rmSync(dir, { recursive: true, force: true }) }
}, 20_000)

test('session launch keeps a live pane and observe reports it', () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  const launchScript = join(dir, 'staff-launch')
  const escape = (word) => quote(word)
  try {
    writeFileSync(launchScript, `#!/bin/sh
if [ -n "$ARISTOTELES_LAUNCH_NONCE" ]; then
  ${escape(process.execPath)} ${escape(bin)} session ack "$ARISTOTELES_SESSION" || exit 1
fi
sleep 30
`, { mode: 0o700 })
    put(dir, 'project.yaml', opening(launchScript))
    const env = { }
    expect(run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir, tty: true, env }).code).toBe(0)
    const launch = run(['session', 'launch', 'staff:host'], { dir, tty: true, env })
    expect(launch.code).toBe(0)
    expect(launch.out).not.toContain('pane exited')
    expect(launch.out).toContain('The session is live.')
    expect(launch.out).not.toContain('starting in its pane')
    const key = /Staff session (session:[a-f0-9]{32})/u.exec(launch.out)?.[1]
    expect(key).toBeDefined()
    const observe = run(['session', 'observe', key], { dir, tty: true, env })
    expect(observe.code).toBe(0)
    expect(observe.out).toContain('The session is still live.')
  } finally { killServer(dir); rmSync(dir, { recursive: true, force: true }) }
})

test('a pane that exits before it acknowledges is reported', () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  try {
    put(dir, 'project.yaml', opening('sleep 5 # {prompt}'))
    const env = { }
    expect(run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir, tty: true, env }).code).toBe(0)
    // The launch waits for the pane's words up to the project's host wait. This pane never
    // acknowledges and exits, so the wait reports the exit instead of claiming it is starting.
    const launch = run(['session', 'launch', 'staff:host'], { dir, tty: true, env })
    expect(launch.code).toBe(0)
    expect(launch.out).toContain('The session was created, but its pane exited.')
    expect(launch.out).not.toContain('The session is live.')
    const key = /Staff session (session:[a-f0-9]{32})/u.exec(launch.out)?.[1]
    expect(key).toBeDefined()
    const observe = run(['session', 'observe', key], { dir, tty: true, env })
    expect(observe.code).toBe(0)
    expect(observe.out).toContain('The session has ended.')
  } finally { killServer(dir); rmSync(dir, { recursive: true, force: true }) }
}, 20_000)

test('usage prints the per-model derivation and records a measured total on the session', () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  const launchScript = join(dir, 'staff-launch')
  const events = () => {
    const database = new Database(join(db, 'journal.db'), { readonly: true })
    try {
      return database.query('SELECT event FROM project_event ORDER BY number').all()
        .map(({ event }) => JSON.parse(event))
    } finally { database.close() }
  }
  try {
    writeFileSync(launchScript, `#!/bin/sh
if [ -n "$ARISTOTELES_LAUNCH_NONCE" ]; then
  ${quote(process.execPath)} ${quote(bin)} session ack "$ARISTOTELES_SESSION" || exit 1
fi
sleep 30
`, { mode: 0o700 })
    put(dir, 'project.yaml', opening(launchScript))
    const env = { }
    expect(run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir, tty: true, env }).code).toBe(0)
    const launch = run(['session', 'launch', 'staff:host'], { dir, tty: true, env })
    expect(launch.code).toBe(0)
    expect(launch.out).toContain('The session is live.')
    const key = /Staff session (session:[a-f0-9]{32})/u.exec(launch.out)?.[1]
    expect(key).toBeDefined()

    // The view: every subscription's window and its models, with No estimate until a report.
    const view = run(['usage', '--model'], { dir, env })
    expect(view.code).toBe(0)
    expect(view.out).toContain('subscription:local · fixed · test · 300-minute window')
    expect(view.out).toContain('No recorded usage.')
    expect(view.out).toContain('No estimate')

    // Manual usage reporting moved to a relayed Usage act; the old CLI flags are refused.
    const refused = run(['usage', key, '--tokens=1200'], { dir, env })
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('InvalidInput')

    // The session ends first; a relayed Usage act corrects that ended observation and stops nothing.
    expect(run(['session', 'end', key], { dir, tty: true, env }).code).toBe(0)
    const hostEnv = { ...env, WORK_NO_OPEN: '1', TMUX: '', TMUX_PANE: '%1' }
    const started = run(['session', 'start', '--project=test', '--noguide'], { dir, env: hostEnv })
    expect({ code: started.code, err: started.err }).toMatchObject({ code: 0, err: '' })
    trackPageServer(db, dir)
    const token = /ARISTOTELES_TOKEN=(\S+)/u.exec(started.out)?.[1]
    expect(token).toBeString()
    put(dir, 'usage-act.yaml', {
      key: 'act:usage-1',
      words: 'The owner corrects the measured token total for the ended session.',
      move: { _tag: 'Usage', session: key, tokens: 1200 },
    })
    const before = events()
    const recorded = run(['act', 'relay', token, '--on=' + before.at(-1).number, '--file=usage-act.yaml'], {
      dir, env: hostEnv,
    })
    expect({ code: recorded.code, err: recorded.err }).toMatchObject({ code: 0, err: '' })
    expect(recorded.out).toContain('Committed event')
    // The relayed Usage act appends the Act and its Session.report; it does not append an end.
    const after = events()
    expect(after.length).toBe(before.length + 2)
    expect(after.at(-1)).toMatchObject({
      line: 'Session', from: 'Ended', move: 'report',
      input: { usage: { _tag: 'Reported', tokens: 1200 } },
    })

    // Reading the view again is a read: no event, the same derivation.
    const again = run(['usage', '--model'], { dir, env })
    expect(again.code).toBe(0)
    expect(again.out).toContain('test-model · 1200 tokens')
    expect(again.out).toContain('Estimate ')
    expect(again.out).toContain('% of the usage window')
    expect(events().length).toBe(after.length)
  } finally { stopPageServer(db, dir); killServer(dir); rmSync(dir, { recursive: true, force: true }) }
}, 20_000)

test('session end reads the CLI store automatically and a relayed Usage act overrides the report', () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  const home = join(dir, 'home')
  const launchScript = join(dir, 'claude')
  const env = { HOME: home, XDG_DATA_HOME: join(home, 'data'), CODEX_HOME: join(home, 'codex') }
  const launchId = () => readFileSync(join(dir, 'launch-session'), 'utf8')
  const claudeStore = (id) => {
    const folder = join(home, '.claude', 'projects', claudeProjectFolder(dir))
    mkdirSync(folder, { recursive: true })
    return join(folder, id + '.jsonl')
  }
  const assistant = (id, input, output) => JSON.stringify({
    type: 'assistant', sessionId: id,
    message: { usage: { input_tokens: input, output_tokens: output } },
  }) + '\n'
  try {
    // The script records the exact {session} the launcher substituted, so the fixture is
    // written at the launch UUID rather than at a UUID the reader chose for itself.
    writeFileSync(launchScript, `#!/bin/sh
if [ "$1" = "--session" ]; then
  printf '%s' "$2" > "$WORK_DIR/launch-session"
fi
if [ -n "$ARISTOTELES_LAUNCH_NONCE" ]; then
  ${quote(process.execPath)} ${quote(bin)} session ack "$ARISTOTELES_SESSION" || exit 1
fi
sleep 30
`, { mode: 0o700 })
    put(dir, 'project.yaml', opening(launchScript + ' --session {session} {prompt}'))
    expect(run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir, tty: true, env }).code).toBe(0)

    // The CLI's own store is the only usage evidence: no --tokens is passed here.
    const launch = run(['session', 'launch', 'staff:host'], { dir, tty: true, env })
    expect(launch.code).toBe(0)
    expect(launch.out).toContain('The session is live.')
    const key = /Staff session (session:[a-f0-9]{32})/u.exec(launch.out)?.[1]
    expect(key).toBeDefined()
    const firstLaunch = launchId()
    writeFileSync(claudeStore(firstLaunch), assistant(firstLaunch, 700, 77))
    const live = run(['usage', '--model'], { dir, env })
    expect(live.code).toBe(0)
    expect(live.out).toContain('No recorded usage.')

    const ended = run(['session', 'end', key], { dir, tty: true, env })
    expect(ended.code).toBe(0)
    const afterEnd = run(['usage', '--model'], { dir, env })
    expect(afterEnd.code).toBe(0)
    expect(afterEnd.out).toContain('test-model · 777 tokens')

    // A second session's store says 9999; the explicit owner total must win.
    const second = run(['session', 'launch', 'staff:host'], { dir, tty: true, env })
    expect(second.code).toBe(0)
    const other = /Staff session (session:[a-f0-9]{32})/u.exec(second.out)?.[1]
    expect(other).toBeDefined()
    const secondLaunch = launchId()
    expect(secondLaunch).not.toBe(firstLaunch)
    writeFileSync(claudeStore(secondLaunch), assistant(secondLaunch, 9_000, 999))
    expect(run(['session', 'end', other], { dir, tty: true, env }).code).toBe(0)
    const hostEnv = { ...env, WORK_NO_OPEN: '1', TMUX: '', TMUX_PANE: '%1' }
    const started = run(['session', 'start', '--project=test', '--noguide'], { dir, env: hostEnv })
    expect({ code: started.code, err: started.err }).toMatchObject({ code: 0, err: '' })
    trackPageServer(db, dir)
    const token = /ARISTOTELES_TOKEN=(\S+)/u.exec(started.out)?.[1]
    expect(token).toBeString()
    const status = JSON.parse(run(['status', '--noguide'], { dir, env }).out)
    put(dir, 'usage-override.yaml', {
      key: 'act:usage-override',
      words: 'The owner overrides the measured total for the second session.',
      move: { _tag: 'Usage', session: other, tokens: 1200 },
    })
    const recorded = run(['act', 'relay', token, '--on=' + status.read, '--file=usage-override.yaml'], {
      dir, env: hostEnv,
    })
    expect({ code: recorded.code, err: recorded.err }).toMatchObject({ code: 0, err: '' })
    expect(recorded.out).toContain('Committed event')
    const afterOverride = run(['usage', '--model'], { dir, env })
    expect(afterOverride.out).toContain('test-model · 1977 tokens')
    expect(afterOverride.out).not.toContain('9999')
  } finally { stopPageServer(db, dir); killServer(dir); rmSync(dir, { recursive: true, force: true }) }
}, 20_000)

test('stop leaves another project page running', async () => {
  const first = project()
  const second = project()
  const firstDb = join(first, '.work', 'test')
  const secondDb = join(second, '.work', 'test')
  try {
    for (const [dir, db] of [[first, firstDb], [second, secondDb]]) {
      put(dir, 'project.yaml', opening('sleep 1'))
      expect(run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir, tty: true, env: { } }).code).toBe(0)
    }
    const one = run(['start', '--detach'], { dir: first, env: { WORK_NO_OPEN: '1' } })
    const two = run(['start', '--detach'], { dir: second, env: { WORK_NO_OPEN: '1' } })
    expect(one.code).toBe(0)
    expect(two.code).toBe(0)
    trackPageServer(firstDb, first)
    trackPageServer(secondDb, second)
    const firstUrl = /Project page (http:[^\s]+)/u.exec(one.out)?.[1]
    const secondUrl = /Project page (http:[^\s]+)/u.exec(two.out)?.[1]
    expect((await fetch(new URL('health', secondUrl))).status).toBe(200)
    const stop = run(['stop'], { dir: first, env: { } })
    expect(stop.code).toBe(0)
    expect((await fetch(new URL('health', secondUrl))).status).toBe(200)
    expect(run(['stop'], { dir: second, env: { } }).code).toBe(0)
  } finally {
    stopPageServer(firstDb, first)
    stopPageServer(secondDb, second)
    rmSync(first, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  }
}, 20_000)

test('the page keeps one port across a stop and start', async () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  const env = { WORK_NO_OPEN: '1' }
  try {
    put(dir, 'project.yaml', opening('sleep 1'))
    expect(run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir, tty: true, env }).code).toBe(0)
    const first = run(['start', '--detach'], { dir, env })
    expect(first.code).toBe(0)
    const firstRecord = trackPageServer(db, dir)
    const file = pagePortFile(dir)
    expect(Number(readFileSync(file, 'utf8'))).toBe(firstRecord.port)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(run(['stop'], { dir, env }).code).toBe(0)
    expect(existsSync(file)).toBe(true)
    const second = run(['start', '--detach'], { dir, env })
    expect(second.code).toBe(0)
    expect(second.out).toContain('Project page http://127.0.0.1:' + firstRecord.port + '/')
    expect(second.out).not.toContain('The recorded port')
    expect(trackPageServer(db, dir).port).toBe(firstRecord.port)
    expect(Number(readFileSync(file, 'utf8'))).toBe(firstRecord.port)
  } finally {
    stopPageServer(db, dir)
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)

test('a taken recorded port is replaced and the page says so', async () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  const env = { WORK_NO_OPEN: '1' }
  let blocker
  try {
    put(dir, 'project.yaml', opening('sleep 1'))
    expect(run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir, tty: true, env }).code).toBe(0)
    expect(run(['start', '--detach'], { dir, env }).code).toBe(0)
    const recorded = trackPageServer(db, dir).port
    expect(run(['stop'], { dir, env }).code).toBe(0)
    const file = pagePortFile(dir)
    // Hold the recorded port as another process would, so the start must choose a new one.
    blocker = Bun.serve({ hostname: '::', port: recorded, fetch: () => new Response('busy') })
    const next = run(['start', '--detach'], { dir, env })
    expect({ code: next.code, err: next.err }).toMatchObject({ code: 0, err: '' })
    expect(next.out).toContain(`The recorded port ${recorded} is taken; the page now uses `)
    const replacement = Number(/page now uses (\d+)\./u.exec(next.out)?.[1])
    expect(replacement).toBeGreaterThan(0)
    expect(replacement).not.toBe(recorded)
    expect(trackPageServer(db, dir).port).toBe(replacement)
    expect(Number(readFileSync(file, 'utf8'))).toBe(replacement)
  } finally {
    blocker?.stop(true)
    stopPageServer(db, dir)
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)

test('WORK_PORT overrides the recorded port', async () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  const env = { WORK_NO_OPEN: '1' }
  try {
    put(dir, 'project.yaml', opening('sleep 1'))
    expect(run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir, tty: true, env }).code).toBe(0)
    expect(run(['start', '--detach'], { dir, env }).code).toBe(0)
    const recorded = trackPageServer(db, dir).port
    expect(run(['stop'], { dir, env }).code).toBe(0)
    let chosen
    do {
      const probe = Bun.serve({ hostname: '::', port: 0, fetch: () => new Response() })
      chosen = Number(probe.port)
      probe.stop(true)
    } while (chosen === recorded)
    const next = run(['start', '--detach'], { dir, env: { ...env, WORK_PORT: String(chosen) } })
    expect({ code: next.code, err: next.err }).toMatchObject({ code: 0, err: '' })
    expect(next.out).toContain('WORK_PORT is set; the page uses ' + chosen +
      ' instead of the recorded port ' + recorded + '.')
    expect(next.out).toContain('Project page http://127.0.0.1:' + chosen + '/')
    expect(trackPageServer(db, dir).port).toBe(chosen)
    expect(Number(readFileSync(pagePortFile(dir), 'utf8'))).toBe(chosen)
    expect(run(['stop'], { dir, env }).code).toBe(0)
  } finally {
    stopPageServer(db, dir)
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)

test('page startup removes retired skill links in a configured model folder', () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  const env = { WORK_NO_OPEN: '1' }
  try {
    put(dir, 'project.yaml', opening('sleep 1'))
    expect(run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir, tty: true, env }).code).toBe(0)
    const folder = join(dir, 'custom-skills')
    mkdirSync(folder)
    writeFileSync(join(dir, 'aristoteles.yaml'), 'models:\n  example:\n    skills: custom-skills\n')
    for (const skill of ['assess', 'work', 'role-fitness'])
      symlinkSync(resolve(import.meta.dir, '../skills', skill), join(folder, skill), 'dir')
    mkdirSync(join(folder, 'team-notes'))
    writeFileSync(join(folder, 'team-notes', 'SKILL.md'), 'our own skill\n')
    const started = run(['start', '--detach', '--noguide'], { dir, env })
    expect(started.code).toBe(0)
    trackPageServer(db, dir)
    expect(started.out).not.toContain('[guide')
    expect(lstatSync(join(folder, 'aristoteles')).isSymbolicLink()).toBe(true)
    for (const skill of ['assess', 'work', 'role-fitness'])
      expect(() => lstatSync(join(folder, skill)), skill).toThrow()
    expect(readFileSync(join(folder, 'team-notes', 'SKILL.md'), 'utf8')).toBe('our own skill\n')
  } finally {
    stopPageServer(db, dir)
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)

test('plain work prints the onboarding step and hook stopped writes an idempotent marker', () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  try {
    put(dir, 'project.yaml', opening('sleep 1'))
    const env = { }
    expect(run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir, tty: true, env }).code).toBe(0)
    const plain = run([], { dir, env })
    expect(plain.code).toBe(0)
    expect(plain.out).toContain('Onboarding:')
    expect(plain.out).toContain('Next: Directions')
    const silent = run(['--noguide'], { dir, env })
    expect(silent.out).toContain('Onboarding:')
    expect(silent.out).not.toContain('[guide')

    const runKey = 'a'.repeat(32)
    const marker = join(dir, '.work', 'test', 'hooks', 'stopped', runKey)
    const first = run(['hook', 'stopped', runKey], { dir, env })
    expect(first.code).toBe(0)
    expect(existsSync(marker)).toBe(true)
    expect(readFileSync(marker, 'utf8')).toBe('')
    const again = run(['hook', 'stopped', runKey], { dir, env })
    expect(again.code).toBe(0)
    expect(again.out).toContain('already marked')
    expect(run(['hook', 'stopped', 'not-a-run'], { dir, env }).code).toBe(1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('removed owner-terminal commands are refused and the hook marker stays inside the project', () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  const outside = mkdtempSync(join(tmpdir(), 'hook-out-'))
  try {
    put(dir, 'project.yaml', opening('sleep 1'))
    const env = { }
    expect(run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir, tty: true, env }).code).toBe(0)
    const removedAccept = run(['onboard', 'accept', 'proposal:test', '--on=1'], { dir, env })
    expect(removedAccept.code).toBe(1)
    expect(removedAccept.err).toContain('InvalidInput')
    const removedStart = run(['project', 'start', '--on=1'], { dir, env })
    expect(removedStart.code).toBe(1)
    expect(removedStart.err).toContain('InvalidInput')

    const hooks = join(dir, '.work', 'test', 'hooks')
    mkdirSync(hooks, { recursive: true })
    symlinkSync(outside, join(hooks, 'stopped'))
    const linked = run(['hook', 'stopped', 'b'.repeat(32)], { dir, env })
    expect(linked.code).toBe(1)
    expect(readdirSync(outside)).toEqual([])
    rmSync(join(hooks, 'stopped'), { force: true })
    writeFileSync(join(hooks, 'stopped'), 'not a directory\n')
    const file = run(['hook', 'stopped', 'c'.repeat(32)], { dir, env })
    expect(file.code).toBe(1)
    expect(file.err).toContain('plain directory')
  } finally {
    rmSync(outside, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  }
})

const pageRecord = (dir) => {
  const record = readdirSync(join(dir, '.work', 'test', 'project-ui')).find((name) => name.endsWith('.json'))
  return JSON.parse(readFileSync(join(dir, '.work', 'test', 'project-ui', record), 'utf8'))
}
const pagePortFile = (dir) => {
  const name = readdirSync(join(dir, '.work', 'test', 'project-ui')).find((entry) => entry.endsWith('.port'))
  if (!name) throw new Error('No Project page port file in ' + join(dir, '.work', 'test', 'project-ui'))
  return join(dir, '.work', 'test', 'project-ui', name)
}

test('session start leaves the project page answering from a pane and a T3 thread', async () => {
  const t3 = mkdtempSync(join(tmpdir(), 'work-t3-'))
  mkdirSync(join(t3, 'userdata'), { recursive: true })
  writeFileSync(join(t3, 'userdata', 'environment-id'), 'environment-1\n')
  const cases = [
    // No reachable tmux server under this process: the host's pane is unknown, not ended.
    { label: 'pane', env: { TMUX: '', TMUX_PANE: '%1' } },
    { label: 'thread', env: { T3CODE_HOME: t3, T3CODE_THREAD_ID: 'host-thread' } },
  ]
  try {
    for (const testCase of cases) {
      const dir = project()
      const db = join(dir, '.work', 'test')
      const env = { WORK_NO_OPEN: '1', ...testCase.env }
      try {
        const started = run(['session', 'start', '--project=test', '--noguide'], { dir, env })
        expect({ label: testCase.label, code: started.code, err: started.err })
          .toMatchObject({ label: testCase.label, code: 0, err: '' })
        trackPageServer(db, dir)
        const url = /Project page (http:[^\s]+)/u.exec(started.out)?.[1]
        expect(url, testCase.label).toBeString()
        // The starting command has exited; the page it started still answers.
        expect((await fetch(new URL('health', url))).status, testCase.label).toBe(200)
        expect(pageRecord(dir).pid, testCase.label).toBeGreaterThan(0)
        // The page's own watcher must not retire the host run the token names.
        const token = /ARISTOTELES_TOKEN=(\S+)/u.exec(started.out)?.[1]
        await Bun.sleep(400)
        const status = run(['status', '--noguide'], { dir, env: { ...env, ARISTOTELES_TOKEN: token } })
        expect({ label: testCase.label, code: status.code, err: status.err })
          .toMatchObject({ label: testCase.label, code: 0, err: '' })
      } finally {
        stopPageServer(db, dir)
        rmSync(dir, { recursive: true, force: true })
      }
    }
  } finally { rmSync(t3, { recursive: true, force: true }) }
}, 30_000)

test('a dead project page gives wait and plain work the restart line', async () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  const env = { WORK_NO_OPEN: '1' }
  try {
    put(dir, 'project.yaml', opening('sleep 1'))
    expect(run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir, tty: true, env }).code).toBe(0)
    expect(run(['start', '--detach'], { dir, env }).code).toBe(0)
    trackPageServer(db, dir)
    process.kill(pageRecord(dir).pid, 'SIGKILL')
    await Bun.sleep(100)
    const waited = run(['wait', '--noguide'], { dir, env })
    expect(waited.code).toBe(0)
    expect(waited.out.match(/work start --detach/gu) ?? []).toHaveLength(1)
    const plain = run(['--noguide'], { dir, env })
    expect(plain.code).toBe(0)
    expect(plain.out.match(/work start --detach/gu) ?? []).toHaveLength(1)
  } finally {
    stopPageServer(db, dir)
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)

test('stop ends this project page and a second stop reports no page', async () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  try {
    put(dir, 'project.yaml', opening('sleep 1'))
    const env = { }
    expect(run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir, tty: true, env }).code).toBe(0)
    const start = run(['start', '--detach'], { dir, env: { ...env, WORK_NO_OPEN: '1' } })
    expect(start.code).toBe(0)
    trackPageServer(db, dir)
    const url = /Project page (http:[^\s]+)/u.exec(start.out)?.[1]
    expect(url).toBeDefined()
    expect((await fetch(new URL('health', url))).status).toBe(200)
    const stop = run(['stop'], { dir, env })
    expect(stop.code).toBe(0)
    expect(stop.out).toContain('Stopped Project page')
    await Bun.sleep(100)
    let live = true
    try { await fetch(new URL('health', url), { signal: AbortSignal.timeout(300) }) } catch { live = false }
    expect(live).toBe(false)
    const again = run(['stop'], { dir, env })
    expect(again.code).toBe(0)
    expect(again.out).toContain('No Project page is running for this directory.')
  } finally {
    stopPageServer(db, dir)
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)

test('stop names a record whose page is dead as stopped, not stale', async () => {
  const dir = project()
  const db = join(dir, '.work', 'test')
  const env = { }
  try {
    put(dir, 'project.yaml', opening('sleep 1'))
    expect(run(['onboard', 'open', '--project=test', '--file=project.yaml'], { dir, tty: true, env }).code).toBe(0)
    expect(run(['start', '--detach'], { dir, env: { ...env, WORK_NO_OPEN: '1' } }).code).toBe(0)
    trackPageServer(db, dir)
    process.kill(pageRecord(dir).pid, 'SIGKILL')
    await Bun.sleep(100)
    const stop = run(['stop'], { dir, env })
    expect(stop.code).toBe(0)
    expect(stop.out).toContain('Stopped the Project page.')
    expect(stop.out).not.toContain('stale')
  } finally {
    stopPageServer(db, dir)
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)
