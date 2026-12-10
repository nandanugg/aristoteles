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
    PAGE_STUB_LOG: log })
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
