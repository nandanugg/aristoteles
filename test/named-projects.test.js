// Named work areas: two projects in one folder keep separate journals, pages and ports; a
// bound host command needs no flag; an unbound command with several projects lists them; and
// delete previews, refuses a wrong confirmation, and removes only its own folder. The shared
// guidance store is the folder's, so listing and showing it needs no project at all.
import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Effect, Schema } from 'effect'
import { observeSession, readOpenProject } from '../core/actions/staff-session.ts'
import { activateTasks } from '../src/store/task.probe.ts'
import { EventNumber, HostWait, Name, RetryLimit, Timestamp } from '../src/domain/project/values.ts'
import { openGuidanceStore } from '../src/store/guidance.ts'
import { host, open as openProbe, openingStaff, owner, pipeline, session, staff, subscription } from '../src/store/project.probe.ts'
import { stopPageServer, trackPageServer, watchPageServers } from './page-server.ts'

watchPageServers()

const bin = resolve(import.meta.dir, '../bin/work.js')
const folder = () => mkdtempSync(join(tmpdir(), 'named-projects-'))
const run = (dir, args, env = {}) => {
  const childEnv = { ...process.env, WORK_DIR: dir, WORK_NO_OPEN: '1', ...env }
  for (const name of ['ARISTOTELES_TOKEN', 'ARISTOTELES_SESSION', 'TMUX', 'TMUX_PANE']) delete childEnv[name]
  for (const [key, value] of Object.entries(env)) childEnv[key] = value
  const result = Bun.spawnSync([process.execPath, bin, ...args], { cwd: dir, env: childEnv, stdin: 'ignore' })
  return {
    code: result.exitCode,
    out: result.stdout.toString().replaceAll('\r', ''),
    err: result.stderr.toString().replaceAll('\r', ''),
  }
}
// Complete onboarding for the first project so a second project may open.
const activate = async (dir, name) => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* openProbe(join(dir, '.work', name))
    const project = yield* readOpenProject(journal)
    const active = yield* activateTasks(journal, project)
    yield* observeSession(journal, active, session.key, 'Ended')
  })))
}
const open = (dir, name) => {
  writeFileSync(join(dir, 'project.yaml'), Bun.YAML.stringify({
    owner, roles: { host, pipeline, work: [] },
    staff: { ...openingStaff(staff), roles: [host.key, pipeline.key], launch: 'sleep 60' },
    subscription,
  }))
  const opened = run(dir, ['onboard', 'open', '--project=' + name, '--file=project.yaml'], { TMUX_PANE: '%1' })
  expect({ name, code: opened.code, err: opened.err }).toMatchObject({ name, code: 0, err: '' })
}
// One shared store per folder, seeded with one accepted Settings item.
const seedGuidance = async (dir, item) => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const store = yield* openGuidanceStore(dir, 'Create')
    yield* store.append({
      kind: 'Settings', name: Name.make(item),
      acceptedAt: Schema.decodeUnknownSync(Timestamp)('2026-12-13T00:00:00.000Z'),
      value: { _tag: 'Settings', retryLimit: RetryLimit.make(2), hostWait: HostWait.make(30) },
      source: Name.make('project:alpha'), acceptedIn: EventNumber.make(1),
    })
  })))
}
const guidanceShow = (dir, args) => {
  const shown = run(dir, ['guidance', 'show', 'Settings/settings', ...args, '--noguide'])
  expect({ code: shown.code, err: shown.err }).toMatchObject({ code: 0, err: '' })
  return JSON.parse(shown.out)
}

test('guidance list and show read the folder store with no project', async () => {
  const dir = folder()
  try {
    expect(run(dir, ['guidance', 'list', '--noguide']))
      .toMatchObject({ code: 0, out: 'No shared guidance yet.\n' })
    expect(existsSync(join(dir, '.aristoteles', 'guidance.db'))).toBe(false)
    await seedGuidance(dir, 'settings')
    const list = run(dir, ['guidance', 'list', '--noguide'])
    expect({ code: list.code, err: list.err }).toMatchObject({ code: 0, err: '' })
    expect(list.out).toContain('Settings/settings v1  Settings')
    expect(guidanceShow(dir, [])).toMatchObject({ kind: 'Settings', name: 'settings', version: 1 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('two named projects keep separate journals and pages, and a bound host needs no flag', async () => {
  const dir = folder()
  const alphaDb = join(dir, '.work', 'alpha', 'journal.db')
  const betaDb = join(dir, '.work', 'beta', 'journal.db')
  try {
    expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
    open(dir, 'alpha')
    await activate(dir, 'alpha')
    open(dir, 'beta')
    expect(existsSync(join(dir, '.work', 'alpha', 'journal.db'))).toBe(true)
    expect(existsSync(join(dir, '.work', 'beta', 'journal.db'))).toBe(true)

    // The shared guidance store is the folder's: two projects read one store with no flag,
    // and --project does not change which store is read or what it holds.
    await seedGuidance(dir, 'settings')
    const store = join(dir, '.aristoteles', 'guidance.db')
    const before = readFileSync(store)
    const noFlag = run(dir, ['guidance', 'list', '--noguide'])
    expect({ code: noFlag.code, err: noFlag.err }).toMatchObject({ code: 0, err: '' })
    expect(noFlag.out).toContain('Settings/settings v1  Settings')
    const unnamed = guidanceShow(dir, [])
    expect(guidanceShow(dir, ['--project=alpha'])).toMatchObject(unnamed)
    expect(guidanceShow(dir, ['--project=beta'])).toMatchObject(unnamed)
    expect(run(dir, ['guidance', 'list', '--project=alpha', '--noguide']).out).toBe(noFlag.out)
    expect(readFileSync(store).equals(before)).toBe(true)

    // Unbound in a folder with two projects: refused, and both names are listed.
    const ambiguous = run(dir, ['status'])
    expect(ambiguous.code).toBe(1)
    expect(ambiguous.err).toContain('alpha')
    expect(ambiguous.err).toContain('beta')
    expect(ambiguous.err).toContain('--project=<name>')

    // Binding is derived from the runner the host started in; no flag is needed after it.
    const bound = run(dir, ['session', 'start', '--project=alpha', '--noguide'], { TMUX_PANE: '%7' })
    expect({ code: bound.code, err: bound.err }).toMatchObject({ code: 0, err: '' })
    trackPageServer(alphaDb, dir)
    const withoutFlag = run(dir, ['status'], { TMUX_PANE: '%7' })
    const explicit = run(dir, ['status', '--project=alpha'])
    expect(withoutFlag.code).toBe(0)
    expect(withoutFlag.out).toBe(explicit.out)

    const alpha = run(dir, ['start', '--detach', '--project=alpha'])
    const beta = run(dir, ['start', '--detach', '--project=beta'])
    expect({ code: alpha.code, err: alpha.err }).toMatchObject({ code: 0, err: '' })
    expect({ code: beta.code, err: beta.err }).toMatchObject({ code: 0, err: '' })
    trackPageServer(alphaDb, dir)
    trackPageServer(betaDb, dir)
    const alphaUrl = new URL(/Project page (http:[^\s]+)/u.exec(alpha.out)?.[1])
    const betaUrl = new URL(/Project page (http:[^\s]+)/u.exec(beta.out)?.[1])
    expect(alphaUrl.port).not.toBe(betaUrl.port)
    expect(await (await fetch(new URL('health', alphaUrl))).json()).toMatchObject({ name: 'alpha' })
    expect(await (await fetch(new URL('health', betaUrl))).json()).toMatchObject({ name: 'beta' })
    expect(run(dir, ['stop', '--project=alpha']).code).toBe(0)
    expect(run(dir, ['stop', '--project=beta']).code).toBe(0)
  } finally {
    run(dir, ['stop', '--project=alpha'])
    run(dir, ['stop', '--project=beta'])
    stopPageServer(alphaDb, dir)
    stopPageServer(betaDb, dir)
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)

test('a named project page is tracked by its journal and stopped with its pid dead', async () => {
  const dir = folder()
  const alphaDb = join(dir, '.work', 'alpha', 'journal.db')
  try {
    expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
    open(dir, 'alpha')
    await activate(dir, 'alpha')
    const started = run(dir, ['start', '--detach', '--project=alpha'])
    expect({ code: started.code, err: started.err }).toMatchObject({ code: 0, err: '' })
    const record = trackPageServer(alphaDb, dir)
    const url = new URL(/Project page (http:[^\s]+)/u.exec(started.out)?.[1])
    expect((await fetch(new URL('health', url))).status).toBe(200)
    stopPageServer(alphaDb, dir)
    expect(() => process.kill(record.pid, 0)).toThrow()
    let live = true
    try { await fetch(new URL('health', url), { signal: AbortSignal.timeout(300) }) } catch { live = false }
    expect(live).toBe(false)
  } finally {
    stopPageServer(alphaDb, dir)
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)
