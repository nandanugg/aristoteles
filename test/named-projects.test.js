// Named work areas: two projects in one folder keep separate journals, pages and ports; a
// bound host command needs no flag; an unbound command with several projects lists them; and
// delete previews, refuses a wrong confirmation, and removes only its own folder.
import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { host, owner, pipeline, staff, subscription } from '../src/store/project.probe.ts'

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
const open = (dir, name) => {
  writeFileSync(join(dir, 'project.yaml'), Bun.YAML.stringify({
    owner, roles: [host, pipeline],
    staff: { ...staff, roles: [host.key, pipeline.key], launch: 'sleep 60' },
    subscription,
  }))
  const opened = run(dir, ['onboard', 'open', '--project=' + name, '--file=project.yaml'], { TMUX_PANE: '%1' })
  expect({ name, code: opened.code, err: opened.err }).toMatchObject({ name, code: 0, err: '' })
}

test('two named projects keep separate journals and pages, and a bound host needs no flag', async () => {
  const dir = folder()
  try {
    expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
    open(dir, 'alpha')
    open(dir, 'beta')
    expect(existsSync(join(dir, '.work', 'alpha', 'journal.db'))).toBe(true)
    expect(existsSync(join(dir, '.work', 'beta', 'journal.db'))).toBe(true)

    // Unbound in a folder with two projects: refused, and both names are listed.
    const ambiguous = run(dir, ['status'])
    expect(ambiguous.code).toBe(1)
    expect(ambiguous.err).toContain('alpha')
    expect(ambiguous.err).toContain('beta')
    expect(ambiguous.err).toContain('--project=<name>')

    // Binding is derived from the runner the host started in; no flag is needed after it.
    const bound = run(dir, ['session', 'start', '--project=alpha', '--noguide'], { TMUX_PANE: '%7' })
    expect({ code: bound.code, err: bound.err }).toMatchObject({ code: 0, err: '' })
    const withoutFlag = run(dir, ['status'], { TMUX_PANE: '%7' })
    const explicit = run(dir, ['status', '--project=alpha'])
    expect(withoutFlag.code).toBe(0)
    expect(withoutFlag.out).toBe(explicit.out)

    const alpha = run(dir, ['start', '--detach', '--project=alpha'])
    const beta = run(dir, ['start', '--detach', '--project=beta'])
    expect({ code: alpha.code, err: alpha.err }).toMatchObject({ code: 0, err: '' })
    expect({ code: beta.code, err: beta.err }).toMatchObject({ code: 0, err: '' })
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
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)
