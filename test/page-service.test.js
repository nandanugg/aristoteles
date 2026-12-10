// A page started without the test switch is a transient systemd user service. No test creates a
// real unit: a stub `systemd-run` starts the page as the service would, and a stub `systemctl`
// records the stop. The fallback tests prove the plain detached process when the probe fails.
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pageLaunchWords, pageUnit } from '../adapters/live/project-page.ts'
import { owner, host, pipeline, staff, subscription } from '../src/store/project.probe.ts'
import { stopPageServer, trackPageServer, watchPageServers } from './page-server.ts'

watchPageServers()
const bin = resolve(import.meta.dir, '../bin/work.js')

const project = () => {
  const dir = mkdtempSync(join(tmpdir(), 'page-service-'))
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  writeFileSync(join(dir, 'project.yaml'), Bun.YAML.stringify({
    owner: { _tag: 'Human', name: owner.name },
    roles: [host, pipeline],
    staff: { ...staff, roles: [host.key, pipeline.key], launch: 'sleep 1' },
    subscription,
  }))
  return dir
}
const run = (args, dir, env) => {
  const result = Bun.spawnSync([process.execPath, bin, ...args], {
    cwd: dir, env: { WORK_DIR: dir, ...env },
  })
  return {
    code: result.exitCode,
    out: result.stdout.toString().replaceAll('\r', ''),
    err: result.stderr.toString().replaceAll('\r', ''),
  }
}
const stubs = (folder, systemdRun, systemctl) => {
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'systemd-run'), systemdRun, { mode: 0o755 })
  writeFileSync(join(folder, 'systemctl'), systemctl, { mode: 0o755 })
}
const plainEnv = (env) => {
  const copy = { ...process.env, ...env }
  delete copy.WORK_PAGE_PLAIN
  return copy
}

// The service stub parses the same options the start path passes, then runs the trailing command
// in the working directory as a background process, as systemd would outside the caller's tree.
const SYSTEMD_RUN = `#!/bin/sh
{
  for arg in "$@"; do printf 'call=%s\\n' "$arg"; done
} >> "$PAGE_STUB_LOG"
unit=; workdir=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --wait) exit 0 ;;
    --user|--collect) shift ;;
    --unit=*) unit=\${1#--unit=}; shift ;;
    --property=*) prop=\${1#--property=}; workdir=\${prop#WorkingDirectory=}; shift ;;
    --setenv=*) kv=\${1#--setenv=}; export "$kv"; shift ;;
    *) break ;;
  esac
done
{
  printf 'run=unit %s\\n' "$unit"
  for arg in "$@"; do printf 'run=arg %s\\n' "$arg"; done
} >> "$PAGE_STUB_LOG"
cd "$workdir" || exit 1
nohup "$@" >> "$PAGE_STUB_LOG" 2>&1 &
exit 0
`
const SYSTEMCTL = `#!/bin/sh
{ for arg in "$@"; do printf 'ctl=%s\\n' "$arg"; done; } >> "$PAGE_STUB_LOG"
exit 0
`
// The state stub answers is-active from a file, and reset-failed/stop clear it, as a user
// manager would. It proves the start clears a leftover unit and the stop reads its state.
const SYSTEMCTL_STATE = `#!/bin/sh
{ for arg in "$@"; do printf 'ctl=%s\\n' "$arg"; done; } >> "$PAGE_STUB_LOG"
case "$2" in
  is-active) cat "$PAGE_UNIT_STATE"; exit 0 ;;
  reset-failed|stop) printf 'inactive' > "$PAGE_UNIT_STATE" ;;
esac
exit 0
`
const SYSTEMCTL_FAIL = `#!/bin/sh
{ for arg in "$@"; do printf 'ctl=%s\\n' "$arg"; done; } >> "$PAGE_STUB_LOG"
printf 'active'
if [ "$2" = stop ]; then printf 'the unit refused to stop' >&2; exit 1; fi
exit 0
`
// A systemd-run that accepts the job and exits, without a page behind it, as a service that
// failed after the start would.
const SYSTEMD_RUN_NOOP = `#!/bin/sh
{ for arg in "$@"; do printf 'call=%s\\n' "$arg"; done; } >> "$PAGE_STUB_LOG"
exit 0
`

test('a systemd page runs in a transient unit and stop stops that unit', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'page-systemd-'))
  const dir = project()
  const db = join(dir, 'journal.db')
  const stub = join(scratch, 'bin')
  const log = join(scratch, 'calls.log')
  const unit = pageUnit(dir, { ARISTOTELES_DB: db })
  stubs(stub, SYSTEMD_RUN, SYSTEMCTL)
  writeFileSync(log, '')
  const env = plainEnv({ PATH: stub + ':' + process.env.PATH, ARISTOTELES_DB: db, WORK_NO_OPEN: '1',
    PAGE_STUB_LOG: log, TMUX: '%7' })
  try {
    expect(run(['onboard', 'open', '--file=project.yaml'], dir, env).code).toBe(0)
    const doctor = run(['doctor'], dir, env)
    expect(doctor.code).toBe(0)
    expect(doctor.out).toContain('ok   page       systemd --user (' + unit + ')')
    const started = run(['start', '--detach'], dir, { ...env, ARISTOTELES_TOKEN: 'run.' + 'a'.repeat(32) + '.' + 'b'.repeat(64) })
    expect({ code: started.code, err: started.err }).toMatchObject({ code: 0, err: '' })
    trackPageServer(db, dir)
    const url = /Project page (http:[^\s]+)/u.exec(started.out)?.[1]
    expect(url).toBeString()
    expect((await fetch(new URL('health', url))).status).toBe(200)
    const called = readFileSync(log, 'utf8')
    expect(called).toContain('run=unit ' + unit)
    expect(called).toContain('call=--user')
    expect(called).toContain('call=--collect')
    expect(called).toContain('call=--property=WorkingDirectory=' + dir)
    expect(called).toContain('call=--setenv=WORK_DIR=' + dir)
    expect(called).toContain('call=--setenv=WORK_NO_OPEN=1')
    expect(called).toContain('call=--setenv=ARISTOTELES_DB=' + db)
    // The unit carries the page's launch environment: its tools and the tmux pane it serves.
    expect(called).toContain('call=--setenv=PATH=' + env.PATH)
    expect(called).toContain('call=--setenv=TMUX=%7')
    expect(called).not.toContain('ARISTOTELES_TOKEN')
    expect(called).not.toContain('b'.repeat(64))
    const stopped = run(['stop'], dir, env)
    expect(stopped.code).toBe(0)
    expect(stopped.out).toContain('Stopped Project page')
    expect(readFileSync(log, 'utf8')).toContain('ctl=--user\nctl=stop\nctl=' + unit)
  } finally {
    stopPageServer(db, dir)
    rmSync(dir, { recursive: true, force: true })
    rmSync(scratch, { recursive: true, force: true })
  }
}, 30_000)

test('a failing systemd user probe falls back to a plain detached page', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'page-plain-'))
  const dir = project()
  const db = join(dir, 'journal.db')
  const stub = join(scratch, 'bin')
  stubs(stub, '#!/bin/sh\nexit 1\n', SYSTEMCTL)
  const env = plainEnv({ PATH: stub + ':' + process.env.PATH, ARISTOTELES_DB: db, WORK_NO_OPEN: '1',
    PAGE_STUB_LOG: join(scratch, 'calls.log') })
  try {
    expect(run(['onboard', 'open', '--file=project.yaml'], dir, env).code).toBe(0)
    const doctor = run(['doctor'], dir, env)
    expect(doctor.code).toBe(0)
    expect(doctor.out).toContain('ok   page       plain detached (systemd --user is not available)')
    const started = run(['start', '--detach'], dir, env)
    expect({ code: started.code, err: started.err }).toMatchObject({ code: 0, err: '' })
    trackPageServer(db, dir)
    const url = /Project page (http:[^\s]+)/u.exec(started.out)?.[1]
    expect(url).toBeString()
    expect((await fetch(new URL('health', url))).status).toBe(200)
    expect(run(['stop'], dir, env).code).toBe(0)
  } finally {
    stopPageServer(db, dir)
    rmSync(dir, { recursive: true, force: true })
    rmSync(scratch, { recursive: true, force: true })
  }
}, 30_000)

test('a host without systemd-run reports the plain page and does not probe', () => {
  const dir = mkdtempSync(join(tmpdir(), 'page-no-systemd-'))
  const empty = join(dir, 'empty')
  mkdirSync(empty)
  try {
    expect(pageLaunchWords(dir, { PATH: empty })).toBe('plain detached (systemd-run is not on PATH)')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a page with no writable record folder is unavailable, not plain', () => {
  const dir = mkdtempSync(join(tmpdir(), 'page-no-record-'))
  const empty = join(dir, 'empty')
  mkdirSync(empty)
  mkdirSync(join(dir, '.work'))
  // A plain page cannot write its record when the folder's name is a file.
  writeFileSync(join(dir, '.work', 'project-ui'), 'not a folder\n')
  try {
    expect(pageLaunchWords(dir, { PATH: empty }))
      .toBe('unavailable (systemd-run is not on PATH; the page record folder cannot be written)')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a failed unit with the same name is reset before the start', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'page-stale-'))
  const dir = project()
  const db = join(dir, 'journal.db')
  const stub = join(scratch, 'bin')
  const log = join(scratch, 'calls.log')
  const state = join(scratch, 'unit.state')
  const unit = pageUnit(dir, { ARISTOTELES_DB: db })
  stubs(stub, SYSTEMD_RUN, SYSTEMCTL_STATE)
  writeFileSync(log, '')
  writeFileSync(state, 'failed')
  const env = plainEnv({ PATH: stub + ':' + process.env.PATH, ARISTOTELES_DB: db, WORK_NO_OPEN: '1',
    PAGE_STUB_LOG: log, PAGE_UNIT_STATE: state })
  try {
    expect(run(['onboard', 'open', '--file=project.yaml'], dir, env).code).toBe(0)
    const started = run(['start', '--detach'], dir, env)
    expect({ code: started.code, err: started.err }).toMatchObject({ code: 0, err: '' })
    trackPageServer(db, dir)
    const called = readFileSync(log, 'utf8')
    expect(called).toContain('ctl=--user\nctl=reset-failed\nctl=' + unit)
    expect(called.indexOf('ctl=reset-failed')).toBeLessThan(called.indexOf('run=unit ' + unit))
    // The start never runs the availability probe; doctor owns it.
    expect(called).not.toContain('call=--wait')
    expect(run(['stop'], dir, env).code).toBe(0)
  } finally {
    stopPageServer(db, dir)
    rmSync(dir, { recursive: true, force: true })
    rmSync(scratch, { recursive: true, force: true })
  }
}, 30_000)

test('a unit that starts but never serves is stopped before the plain fallback', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'page-unit-noop-'))
  const dir = project()
  const db = join(dir, 'journal.db')
  const stub = join(scratch, 'bin')
  const log = join(scratch, 'calls.log')
  const state = join(scratch, 'unit.state')
  stubs(stub, SYSTEMD_RUN_NOOP, SYSTEMCTL_STATE)
  writeFileSync(log, '')
  writeFileSync(state, 'inactive')
  const env = plainEnv({ PATH: stub + ':' + process.env.PATH, ARISTOTELES_DB: db, WORK_NO_OPEN: '1',
    PAGE_STUB_LOG: log, PAGE_UNIT_STATE: state })
  try {
    expect(run(['onboard', 'open', '--file=project.yaml'], dir, env).code).toBe(0)
    const started = run(['start', '--detach'], dir, env)
    expect({ code: started.code, err: started.err }).toMatchObject({ code: 0, err: '' })
    const url = /Project page (http:[^\s]+)/u.exec(started.out)?.[1]
    expect(url).toBeString()
    expect((await fetch(new URL('health', url))).status).toBe(200)
    trackPageServer(db, dir)
    // The accepted unit did not answer, so it was stopped before the plain page started.
    expect(readFileSync(log, 'utf8')).toContain('ctl=--user\nctl=stop\nctl=' +
      pageUnit(dir, { ARISTOTELES_DB: db }))
    expect(run(['stop'], dir, env).code).toBe(0)
  } finally {
    stopPageServer(db, dir)
    rmSync(dir, { recursive: true, force: true })
    rmSync(scratch, { recursive: true, force: true })
  }
}, 40_000)

test('stop reports a running unit with no record as stopped', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'page-unit-stop-'))
  const dir = mkdtempSync(join(tmpdir(), 'page-unit-dir-'))
  const db = join(dir, 'journal.db')
  const stub = join(scratch, 'bin')
  const log = join(scratch, 'calls.log')
  const state = join(scratch, 'unit.state')
  stubs(stub, SYSTEMD_RUN_NOOP, SYSTEMCTL_STATE)
  writeFileSync(log, '')
  writeFileSync(state, 'active')
  const env = plainEnv({ PATH: stub + ':' + process.env.PATH, ARISTOTELES_DB: db, PAGE_STUB_LOG: log,
    PAGE_UNIT_STATE: state })
  try {
    const stopped = run(['stop'], dir, env)
    expect({ code: stopped.code, err: stopped.err }).toMatchObject({ code: 0, err: '' })
    expect(stopped.out).toContain('Stopped the Project page.')
    expect(readFileSync(log, 'utf8')).toContain('ctl=--user\nctl=stop\nctl=' +
      pageUnit(dir, { ARISTOTELES_DB: db }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('an active unit is reported instead of starting a second page', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'page-active-'))
  const dir = project()
  const db = join(dir, 'journal.db')
  const stub = join(scratch, 'bin')
  const log = join(scratch, 'calls.log')
  const state = join(scratch, 'unit.state')
  stubs(stub, SYSTEMD_RUN, SYSTEMCTL_STATE)
  writeFileSync(log, '')
  writeFileSync(state, 'active')
  const env = plainEnv({ PATH: stub + ':' + process.env.PATH, ARISTOTELES_DB: db, WORK_NO_OPEN: '1',
    PAGE_STUB_LOG: log, PAGE_UNIT_STATE: state })
  try {
    expect(run(['onboard', 'open', '--file=project.yaml'], dir, env).code).toBe(0)
    const started = run(['start', '--detach'], dir, env)
    expect(started.code).toBe(3)
    expect(started.err).toContain('is active, but it has no port record')
    expect(readFileSync(log, 'utf8')).not.toContain('run=')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(scratch, { recursive: true, force: true })
  }
}, 30_000)

test('a failed systemd stop is reported and the page is stopped by pid too', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'page-stop-fail-'))
  const dir = project()
  const db = join(dir, 'journal.db')
  const stub = join(scratch, 'bin')
  const log = join(scratch, 'calls.log')
  stubs(stub, SYSTEMD_RUN, SYSTEMCTL_FAIL)
  writeFileSync(log, '')
  try {
    const plain = { ...process.env, ARISTOTELES_DB: db, WORK_NO_OPEN: '1' }
    expect(run(['onboard', 'open', '--file=project.yaml'], dir, plain).code).toBe(0)
    expect(run(['start', '--detach'], dir, plain).code).toBe(0)
    const pid = trackPageServer(db, dir).pid
    const env = { ...process.env, ARISTOTELES_DB: db, PATH: stub + ':' + process.env.PATH, PAGE_STUB_LOG: log }
    const stopped = run(['stop'], dir, env)
    expect(stopped.code).toBe(3)
    expect(stopped.err).toContain('did not stop: the unit refused to stop')
    expect(stopped.err).toContain('is still running')
    // The pid is stopped even though the unit refused to stop.
    expect(() => process.kill(pid, 0)).toThrow()
  } finally {
    stopPageServer(db, dir)
    rmSync(dir, { recursive: true, force: true })
    rmSync(scratch, { recursive: true, force: true })
  }
}, 30_000)
