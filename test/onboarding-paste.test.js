// The three-line paste prompt in the README still runs end to end: the host opens the project
// from its own shell with its own staff card and the default Host and Pipeline roles, starts the
// page, and the owner's first page is Set up -> Directions. No AI agent is launched.
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openProjectPage } from './browser/project-first-task.check.js'
import { stopPageServer, trackPageServer, watchPageServers } from './page-server.ts'

watchPageServers()
const bin = resolve(import.meta.dir, '../bin/work.js')
const readme = readFileSync(resolve(import.meta.dir, '../README.md'), 'utf8')

test('the 3-line paste prompt opens the project and serves the setup page', async () => {
  const prompt = /```text\n([\s\S]*?)```/u.exec(readme)?.[1]
  expect(prompt).toBeString()
  expect(prompt).toContain('work guide')
  expect(prompt).toContain('work session start')

  const scratch = mkdtempSync(join(tmpdir(), 'onboarding-paste-'))
  const dir = join(scratch, 'repo')
  const db = join(dir, '.work', 'test')
  mkdirSync(dir)
  writeFileSync(join(dir, 'AGENTS.md'), 'Review the local output.\n')
  writeFileSync(join(dir, 'aristoteles.yaml'), 'models:\n  local:\n    skills: .claude/skills\n')
  expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: dir }).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  const env = { ...process.env, WORK_DIR: dir, WORK_NO_OPEN: '1' }
  for (const key of ['TMUX', 'TMUX_PANE', 'ARISTOTELES_SESSION', 'ARISTOTELES_TOKEN']) delete env[key]
  const run = (args, extra = {}) => {
    const child = Bun.spawn([process.execPath, bin, ...args], {
      cwd: dir, env: { ...env, ...extra }, stdout: 'pipe', stderr: 'pipe',
    })
    return Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      .then(([out, err, code]) => ({ out: out.replaceAll('\r', ''), err, code }))
  }
  const socket = 'onboarding-paste-' + Math.random().toString(36).slice(2)
  let browser
  try {
    expect(Bun.spawnSync(['tmux', '-L', socket, 'new-session', '-d', '-s', 'host', 'sleep', '60']).exitCode).toBe(0)
    const pane = Bun.spawnSync(['tmux', '-L', socket, 'list-panes', '-F', '#{pane_id}', '-t', 'host']).stdout.toString().trim()
    const socketPath = Bun.spawnSync(['tmux', '-L', socket, 'list-panes', '-F', '#{socket_path}', '-t', 'host'])
      .stdout.toString().split('\n')[0]
    const started = await run(['session', 'start', '--project=test', '--noguide'], { TMUX: socketPath, TMUX_PANE: pane })
    expect({ code: started.code, err: started.err }).toMatchObject({ code: 0, err: '' })
    trackPageServer(db, dir)
    expect(started.out).toContain('Host session session:')
    const url = new URL(/Project page (http:[^\s]+)/u.exec(started.out)?.[1])
    const health = await (await fetch(new URL('/health', url))).json()
    expect(health).toMatchObject({ dir, name: 'test' })
    const snapshot = await (await fetch(new URL('/api/project/snapshot', url))).json()
    const project = snapshot.project
    expect(project.phase).toEqual({ _tag: 'Onboarding' })
    expect(project.owner).toEqual({ _tag: 'Human' })
    expect(project.roles).toMatchObject({
      host: { key: 'role:host', name: 'Host' },
      pipeline: { key: 'role:pipeline', name: 'Pipeline' },
      work: [],
    })
    expect('_tag' in project.roles.host).toBe(false)
    expect('_tag' in project.roles.pipeline).toBe(false)
    expect([project.roles.host, project.roles.pipeline].every((role) => /^https?:\/\//u.test(role.icon))).toBe(true)
    const plan = snapshot.guidance.find(({ key }) => key.startsWith('Staffing/staffing@')).value
    expect(plan.staff).toHaveLength(1)
    expect(plan.staff[0]).toMatchObject({
      _tag: 'Staff', key: 'staff:host', name: 'Host staff',
      roles: ['role:host', 'role:pipeline'],
      subagents: { _tag: 'Present', count: 2, model: 'host', roles: ['role:host', 'role:pipeline'] },
      subscription: 'subscription:host',
    })
    expect(project.sessions).toHaveLength(1)
    browser = await openProjectPage(url.href)
    await browser.read(Number(project.read))
    await browser.page.getByRole('heading', { name: 'Set up test', exact: true }).waitFor()
    // The page opens on the first step of the view-only stepper: Directions, Roles, Staff,
    // Workflow and Activate. There are no tabs and no per-step acceptance.
    await browser.page.getByRole('heading', { name: '1. Directions', exact: true }).waitFor()
    const stepper = browser.page.locator('.stepper')
    for (const name of ['Directions', 'Roles', 'Staff', 'Workflow', 'Activate'])
      await stepper.getByText(name, { exact: true }).waitFor()
    await browser.page.getByText('To change anything, tell the host.', { exact: true }).waitFor()
    await browser.page.getByText('The host is drafting the directions.', { exact: true }).waitFor()
    expect(await browser.page.getByRole('tab').count()).toBe(0)
    expect(await (await run(['stop', '--noguide'])).code).toBe(0)
  } finally {
    if (browser) await browser.close().catch(() => {})
    stopPageServer(db, dir)
    Bun.spawnSync(['tmux', '-L', socket, 'kill-server'])
    rmSync(scratch, { recursive: true, force: true })
  }
}, 60_000)
