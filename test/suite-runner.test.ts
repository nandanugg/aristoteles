// The shared suite runner: cache reuse, one run at a time, and the --changed import map. All runs
// here use a stub command, never the real suite.
import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const SUITE = resolve(import.meta.dir, '..', 'bin', 'suite')
const quote = (word) => "'" + word.replaceAll("'", "'\\''") + "'"

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' })

const fixture = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'suite-runner-'))
  git(dir, 'init', '-q', '-b', 'main')
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), body)
  }
  git(dir, 'add', '-A')
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-qm', 'fixture'], {
    cwd: dir,
  })
  return dir
}

const stub = (dir, body) => {
  const path = join(dir, 'stub.sh')
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return `sh ${quote(path)}`
}

const env = (extra) => {
  const clean = { ...process.env }
  delete clean.SUITE_COMMAND
  delete clean.SUITE_LOCKED
  delete clean.SUITE_CALL_STARTED_AT
  return { ...clean, ...extra }
}

const call = (cwd, args, extra = {}) => {
  const result = Bun.spawnSync([process.execPath, SUITE, ...args], {
    cwd,
    env: env(extra),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return { code: result.exitCode, out: result.stdout.toString() + result.stderr.toString() }
}

const lines = (path) => readFileSync(path, 'utf8').trim().split('\n')

const until = async (ready) => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (ready()) return
    await Bun.sleep(20)
  }
  throw new Error('the runner did not reach the expected point')
}

test('a cached pass is reused, so a second call does not run', () => {
  const dir = fixture({ 'tracked.txt': 'one\n' })
  const marks = mkdtempSync(join(tmpdir(), 'suite-marks-'))
  const counter = join(marks, 'count')
  const command = stub(marks, 'echo run >> "$COUNTER"\necho "Ran 1 test across 1 file."\nexit 0')
  const extra = { SUITE_COMMAND: command, COUNTER: counter }

  const first = call(dir, [], extra)
  expect(first.code).toBe(0)
  expect(first.out).toContain('PASS')
  expect(lines(counter)).toEqual(['run'])

  const second = call(dir, [], extra)
  expect(second.code).toBe(0)
  expect(second.out).toContain('cached pass')
  expect(lines(counter)).toEqual(['run'])
})

test('a cached fail is rerun', () => {
  const dir = fixture({ 'tracked.txt': 'one\n' })
  const marks = mkdtempSync(join(tmpdir(), 'suite-marks-'))
  const counter = join(marks, 'count')
  const command = stub(
    marks,
    'echo run >> "$COUNTER"\n[ "$(wc -l < "$COUNTER")" -eq 1 ] && exit 1\necho "Ran 1 test across 1 file."\nexit 0',
  )
  const extra = { SUITE_COMMAND: command, COUNTER: counter }

  expect(call(dir, [], extra).code).toBe(1)
  expect(call(dir, [], extra).code).toBe(0)
  expect(lines(counter)).toEqual(['run', 'run'])
})

test('a second caller for the same key waits for the run and reuses its result', async () => {
  const dir = fixture({ 'tracked.txt': 'one\n' })
  const marks = mkdtempSync(join(tmpdir(), 'suite-marks-'))
  const counter = join(marks, 'count')
  const command = stub(
    marks,
    'echo start >> "$COUNTER"\nsleep 2\necho end >> "$COUNTER"\necho "Ran 1 test across 1 file."\nexit 0',
  )
  const options = {
    cwd: dir,
    env: env({ SUITE_COMMAND: command, COUNTER: counter }),
    stdout: 'pipe',
    stderr: 'pipe',
  }

  const first = Bun.spawn([process.execPath, SUITE], options)
  const firstOut = new Response(first.stdout).text()
  await until(() => existsSync(counter) && readFileSync(counter, 'utf8').includes('start'))

  const second = Bun.spawn([process.execPath, SUITE], options)
  const secondOut = new Response(second.stdout).text()
  await Bun.sleep(300)
  expect(second.exitCode).toBeNull()

  expect(await first.exited).toBe(0)
  expect(await second.exited).toBe(0)
  expect(await secondOut).toContain('cached pass')
  expect(await firstOut).toContain('PASS')
  expect(lines(counter)).toEqual(['start', 'end'])
})

test('--changed selects a test that imports a changed module transitively', () => {
  const dir = fixture({
    'src/a.ts': 'export const a = () => 1\n',
    'src/e.ts': 'export const e = () => 2\n',
    'core/b.ts': "import { a } from '../src/a.ts'\nexport const b = () => a()\n",
    'test/c.test.ts':
      "import { expect, test } from 'bun:test'\nimport { b } from '../core/b.ts'\ntest('b', () => expect(b()).toBe(1))\n",
    'test/d.test.ts':
      "import { expect, test } from 'bun:test'\nimport { e } from '../src/e.ts'\ntest('e', () => expect(e()).toBe(2))\n",
  })
  writeFileSync(join(dir, 'src/a.ts'), 'export const a = () => 1\n// changed\n')

  const result = call(dir, ['--changed', 'main'])
  expect(result.code).toBe(0)
  expect(result.out).toContain('test/c.test.ts')
  expect(result.out).not.toContain('test/d.test.ts')
})

test('--changed adds the gate tests when a gate input changes', () => {
  const gate = [
    'src/domain/principles.test.ts',
    'core/architecture.test.ts',
    'src/domain/architecture.test.ts',
    'test/agent-guide.test.ts',
    'test/guide-registry.test.js',
    'test/guide.test.js',
    'test/guide-examples.test.js',
    'test/guide-rehearsal.test.js',
  ]
  const files = { 'docs/names.md': '# Names\n' }
  for (const path of gate) files[path] = "import { expect, test } from 'bun:test'\ntest('gate', () => expect(1).toBe(1))\n"
  const dir = fixture(files)
  writeFileSync(join(dir, 'docs/names.md'), '# Names\n\nA changed gate input.\n')

  const result = call(dir, ['--changed', 'main'])
  expect(result.code).toBe(0)
  for (const path of gate) expect(result.out).toContain(path)
})
