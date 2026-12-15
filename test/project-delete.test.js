// Delete one named project: preview, exact confirmation, and only its own folder removed.
import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { observeSession, readOpenProject } from '../core/actions/staff-session.ts'
import { activateTasks } from '../src/store/task.probe.ts'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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
  return { code: result.exitCode, out: result.stdout.toString().replaceAll('\r', ''), err: result.stderr.toString().replaceAll('\r', '') }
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
    owner, roles: { host, pipeline, work: [] }, staff: { ...openingStaff(staff), roles: [host.key, pipeline.key], launch: 'sleep 60' }, subscription,
  }))
  const opened = run(dir, ['onboard', 'open', '--project=' + name, '--file=project.yaml'], { TMUX_PANE: '%1' })
  expect({ name, code: opened.code, err: opened.err }).toMatchObject({ name, code: 0, err: '' })
}

test('delete previews, refuses a wrong confirmation, and removes only its own folder', async () => {
  const dir = folder()
  const alphaDb = join(dir, '.work', 'alpha', 'journal.db')
  try {
    expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
    open(dir, 'alpha')
    await activate(dir, 'alpha')
    open(dir, 'beta')
    // Only the bound host of the project can delete it.
    expect(run(dir, ['project', 'delete', 'alpha']).code).toBe(1)

    const bound = run(dir, ['session', 'start', '--project=alpha', '--noguide'], { TMUX_PANE: '%9' })
    expect({ code: bound.code, err: bound.err }).toMatchObject({ code: 0, err: '' })
    trackPageServer(alphaDb, dir)
    const before = run(dir, ['project', 'delete', 'alpha'], { TMUX_PANE: '%9' })
    expect(before.code).toBe(0)
    expect(before.out).toContain(join(dir, '.work', 'alpha'))
    expect(before.out).toContain('--confirm=alpha')
    expect(existsSync(join(dir, '.work', 'alpha', 'journal.db'))).toBe(true)
    expect(existsSync(join(dir, '.work', 'beta', 'journal.db'))).toBe(true)

    const wrong = run(dir, ['project', 'delete', 'alpha', '--confirm=beta'], { TMUX_PANE: '%9' })
    expect(wrong.code).toBe(1)
    expect(existsSync(join(dir, '.work', 'alpha', 'journal.db'))).toBe(true)

    const deleted = run(dir, ['project', 'delete', 'alpha', '--confirm=alpha'], { TMUX_PANE: '%9' })
    expect({ code: deleted.code, err: deleted.err }).toMatchObject({ code: 0, err: '' })
    expect(deleted.out).toContain('Deleted')
    expect(existsSync(join(dir, '.work', 'alpha'))).toBe(false)
    expect(existsSync(join(dir, '.work', 'beta', 'journal.db'))).toBe(true)
    const other = run(dir, ['status', '--project=beta'])
    expect(other.code).toBe(0)
    expect(other.out).not.toContain('No project is open')
  } finally {
    run(dir, ['stop', '--project=beta'])
    stopPageServer(alphaDb, dir)
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)
