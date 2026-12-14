import { Database } from 'bun:sqlite'
import { expect, spyOn, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Effect, Option } from 'effect'
import { activationLock } from '../src/files/activation.ts'
import { reserveCommandCapture } from '../src/files/project-commands.ts'
import { acquireLock, lockOwner, releaseLock } from '../src/store/locks.ts'
import { lockPath } from '../src/store/path.ts'

const root = resolve(import.meta.dir, '..')
const folder = () => mkdtempSync(join(tmpdir(), 'locks-'))
const rootUser = typeof process.getuid === 'function' && process.getuid() === 0
const owner = lockOwner()
const rows = (dir) => {
  const path = lockPath(dir, 'test')
  if (!existsSync(path)) return []
  const db = new Database(path, { readonly: true })
  try {
    return db.query('SELECT name, pid, host FROM project_lock ORDER BY name').all()
  } catch {
    return []
  } finally { db.close() }
}
const seed = async (dir, name, pid, started = 0, host = owner.host, boot = owner.boot) => {
  await Effect.runPromise(acquireLock(lockPath(dir, 'test'), 'seed'))
  await Effect.runPromise(releaseLock(lockPath(dir, 'test'), 'seed'))
  const db = new Database(lockPath(dir, 'test'))
  try {
    db.query(`INSERT OR REPLACE INTO project_lock (name, pid, host, boot, started, token, acquired)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(name, pid, host, boot, started, 'seed-' + name, Date.now())
  } finally { db.close() }
}
const procState = (pid) => {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return text.slice(text.lastIndexOf(')') + 2).trim().split(/\s+/u)[0]
  } catch { return null }
}
const until = async (stream, needle) => {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let seen = ''
  while (!seen.includes(needle)) {
    const { value, done } = await reader.read()
    if (done) break
    seen += decoder.decode(value)
  }
  return seen
}
const hold = (script, args) => Bun.spawn([process.execPath, '-e', script, ...args], {
  cwd: root, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
})
const kill = async (child) => {
  child.kill('SIGKILL')
  await child.exited
}

const holdActivation = (dir) => hold(`
  import { Effect } from 'effect'
  import { activationLock } from ${JSON.stringify(join(root, 'src/files/activation.ts'))}
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    yield* activationLock(process.argv[1], 'test')
    console.log('HELD')
    yield* Effect.sleep(60000)
  })))
`, [dir])

test('the activation lock blocks a live owner and releases a dead one', async () => {
  const dir = folder()
  const child = holdActivation(dir)
  try {
    expect(await until(child.stdout, 'HELD')).toContain('HELD')
    expect(rows(dir)).toEqual([{ name: 'activation', pid: child.pid, host: owner.host }])
    expect(statSync(lockPath(dir, 'test')).mode & 0o777).toBe(0o600)
    const blocked = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const waited = yield* activationLock(dir, 'test').pipe(Effect.timeoutOption('300 millis'))
      return Option.isNone(waited)
    })))
    expect(blocked).toBe(true)
    // A live owner keeps its row; the waiter does not take it over.
    expect(rows(dir)).toEqual([{ name: 'activation', pid: child.pid, host: owner.host }])
    await kill(child)
    const acquired = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const waited = yield* activationLock(dir, 'test').pipe(Effect.timeoutOption('5 seconds'))
      return { taken: Option.isSome(waited), rows: rows(dir) }
    })))
    expect(acquired.taken).toBe(true)
    expect(acquired.rows).toEqual([{ name: 'activation', pid: process.pid, host: owner.host }])
    // The effect's finalizer drops the row when its scope ends.
    expect(rows(dir)).toEqual([])
  } finally {
    await kill(child)
    rmSync(dir, { recursive: true, force: true })
  }
})

const receiptFor = (dir) => ({
  directory: pathToFileURL(dir),
  database: pathToFileURL(join(dir, '.work', 'test', 'journal.db')),
  reportedIn: 1,
  slot: 0,
  rule: { name: 'A', brief: 'The command passes.', verification: { _tag: 'Command', text: 'true' } },
})
const encode = (receipt) => JSON.stringify({
  ...receipt, directory: receipt.directory.href, database: receipt.database.href,
})
const holdCommand = (dir, receipt) => hold(`
  import { Effect } from 'effect'
  import { reserveCommandCapture } from ${JSON.stringify(join(root, 'src/files/project-commands.ts'))}
  const [dir, raw] = process.argv.slice(1)
  const receipt = JSON.parse(raw)
  receipt.directory = new URL(receipt.directory)
  receipt.database = new URL(receipt.database)
  const result = await Effect.runPromise(reserveCommandCapture(dir, receipt))
  console.log(result._tag === 'Reserved' ? 'HELD' : 'EXISTS')
  await new Promise((resolve) => setTimeout(resolve, 60000))
`, [dir, encode(receipt)])

test('the command guard blocks a live runner and releases a dead one', async () => {
  const dir = folder()
  const receipt = receiptFor(dir)
  const child = holdCommand(dir, receipt)
  try {
    expect(await until(child.stdout, 'HELD')).toContain('HELD')
    expect(rows(dir).map(({ name }) => name.startsWith('command:'))).toEqual([true])
    expect(rows(dir)[0].pid).toBe(child.pid)
    // A live runner owns the receipt: a second scheduler waits, it does not re-run the command.
    expect(await Effect.runPromise(reserveCommandCapture(dir, receipt))).toEqual({ _tag: 'Exists' })
    await kill(child)
    // The dead runner's row is released and the lost reply is the reservation to run again.
    const reserved = await Effect.runPromise(reserveCommandCapture(dir, receipt))
    expect(reserved._tag).toBe('Reserved')
    expect(rows(dir).map(({ pid }) => pid)).toEqual([process.pid])
    if (reserved._tag === 'Reserved') await Effect.runPromise(reserved.release)
    expect(rows(dir)).toEqual([])
  } finally {
    await kill(child)
    rmSync(dir, { recursive: true, force: true })
  }
})

const procStarted = (pid) => {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return Number(text.slice(text.lastIndexOf(')') + 2).trim().split(/\s+/u)[19])
  } catch { return 0 }
}

// C9: a killed runner's observation group has a lifetime of its own. The guard stays held by
// that whole group, not by the dead controller, so a second scheduler cannot start the command
// while a member can still write. Only the group's end frees the guard.
test('an observation group keeps the command guard after its runner dies', async () => {
  const dir = folder()
  const receipt = receiptFor(dir)
  const child = hold(`
  import { Effect } from 'effect'
  import { existsSync, readFileSync } from 'node:fs'
  import { reserveCommandCapture } from ${JSON.stringify(join(root, 'src/files/project-commands.ts'))}
  import { attachObservation } from ${JSON.stringify(join(root, 'src/store/locks.ts'))}
  import { lockPath } from ${JSON.stringify(join(root, 'src/store/path.ts'))}
  const [dir, raw] = process.argv.slice(1)
  const receipt = JSON.parse(raw)
  receipt.database = new URL(receipt.database)
  receipt.directory = new URL(receipt.directory)
  const reserved = await Effect.runPromise(reserveCommandCapture(dir, receipt))
  if (reserved._tag !== 'Reserved') { console.log('EXISTS'); process.exit(1) }
  const groupFile = dir + '/observation-group'
  Bun.spawn(['setsid', 'sh', '-c', 'echo $$ > "$1"; exec sleep 60', 'observation', groupFile],
    { stdout: 'ignore', stderr: 'ignore' })
  for (let index = 0; index < 400 && !existsSync(groupFile); index++) await Bun.sleep(5)
  const group = Number(readFileSync(groupFile, 'utf8').trim())
  const attached = await Effect.runPromise(attachObservation(lockPath(dir, 'test'), reserved.guard, group))
  console.log((attached ? 'HELD ' : 'UNATTACHED ') + group)
  await new Promise((resolve) => setTimeout(resolve, 60000))
`, [dir, encode(receipt)])
  let observation = 0
  try {
    const seen = await until(child.stdout, '\n')
    expect(seen).toContain('HELD')
    observation = Number(seen.trim().split(/\s+/u).at(-1))
    expect(observation).toBeGreaterThan(0)
    await kill(child)
    // The controller is gone, but its observation group is not: the guard is not free.
    expect(await Effect.runPromise(reserveCommandCapture(dir, receipt))).toEqual({ _tag: 'Exists' })
    expect(rows(dir)[0].pid).toBe(child.pid)
    process.kill(-observation, 'SIGKILL')
    for (let index = 0; index < 300; index++) {
      try { process.kill(-observation, 0); await Bun.sleep(10) }
      catch { break }
    }
    // With the whole group confirmed ended, the lost reply is the reservation to run again.
    const reserved = await Effect.runPromise(reserveCommandCapture(dir, receipt))
    expect(reserved._tag).toBe('Reserved')
    if (reserved._tag === 'Reserved') await Effect.runPromise(reserved.release)
    expect(rows(dir)).toEqual([])
  } finally {
    await kill(child)
    if (observation > 0) {
      try { process.kill(-observation, 'SIGKILL') } catch { /* already ended */ }
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

const python = Bun.which('python3')
const procfs = existsSync('/proc/self/stat')

test.skipIf(python === null || !procfs)('a zombie owner is dead and does not keep the activation lock', async () => {
  const dir = folder()
  // Python forks without wait(): the exited child stays a zombie while its parent lives.
  const parent = Bun.spawn(['python3', '-c', `
import os, time
pid = os.fork()
if pid == 0:
    os._exit(0)
print(pid, flush=True)
time.sleep(60)
`], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
  try {
    const zombie = Number((await until(parent.stdout, '\n')).trim())
    for (let tryCount = 0; tryCount < 200 && procState(zombie) !== 'Z'; tryCount++) await Bun.sleep(10)
    expect(procState(zombie)).toBe('Z')
    await seed(dir, 'activation', zombie)
    const acquired = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const waited = yield* activationLock(dir, 'test').pipe(Effect.timeoutOption('2 seconds'))
      return { taken: Option.isSome(waited), rows: rows(dir) }
    })))
    expect(acquired.taken).toBe(true)
    expect(acquired.rows).toEqual([{ name: 'activation', pid: process.pid, host: owner.host }])
  } finally {
    await kill(parent)
    rmSync(dir, { recursive: true, force: true })
  }
})

test.skipIf(!procfs)('a live pid with a stale start time is not the lock owner', async () => {
  const dir = folder()
  const child = Bun.spawn(['sleep', '60'], { cwd: root, stdout: 'ignore', stderr: 'ignore' })
  try {
    const started = procStarted(child.pid)
    expect(started).toBeGreaterThan(0)
    await seed(dir, 'activation', child.pid, started + 1)
    const acquired = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const waited = yield* activationLock(dir, 'test').pipe(Effect.timeoutOption('2 seconds'))
      return { taken: Option.isSome(waited), rows: rows(dir) }
    })))
    expect(acquired.taken).toBe(true)
    expect(acquired.rows).toEqual([{ name: 'activation', pid: process.pid, host: owner.host }])
  } finally {
    await kill(child)
    rmSync(dir, { recursive: true, force: true })
  }
})

test.skipIf(rootUser)('a failed release is reported and the leaked own row is reclaimed', async () => {
  const dir = folder()
  try {
    expect(await Effect.runPromise(acquireLock(lockPath(dir, 'test'), 'activation'))).toBe(true)
    chmodSync(lockPath(dir, 'test'), 0o400)
    const warnings = []
    const spy = spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      warnings.push(String(chunk))
      return true
    })
    try {
      await Effect.runPromise(releaseLock(lockPath(dir, 'test'), 'activation'))
    } finally { spy.mockRestore() }
    expect(warnings.join('')).toContain('could not be released')
    expect(rows(dir)).toEqual([{ name: 'activation', pid: process.pid, host: owner.host }])
    chmodSync(lockPath(dir, 'test'), 0o600)
    // The leaked row belongs to this process but to no live effect: the next acquire reclaims it.
    expect(await Effect.runPromise(acquireLock(lockPath(dir, 'test'), 'activation'))).toBe(true)
    await Effect.runPromise(releaseLock(lockPath(dir, 'test'), 'activation'))
    expect(rows(dir)).toEqual([])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

const act = (dir, choice) => Effect.runPromise(
  choice === 'take' ? acquireLock(lockPath(dir, 'test'), 'activation', dir) : releaseLock(lockPath(dir, 'test'), 'activation', dir),
)
const probeScript = (body) => `
  import { Effect } from 'effect'
  import { acquireLock, releaseLock } from ${JSON.stringify(join(root, 'src/store/locks.ts'))}
  import { lockPath } from ${JSON.stringify(join(root, 'src/store/path.ts'))}
  const dir = Bun.argv.at(-1)
  const name = 'activation'
  ${body}
`
const firstLine = async (reader, expected) => {
  let text = ''
  while (!text.includes(expected)) {
    const part = await reader.read()
    if (part.done) throw new Error('Process exited before ' + expected + ': ' + text)
    text += new TextDecoder().decode(part.value)
  }
}

test('a symlinked folder alias is the same lock and does not release the real acquisition', async () => {
  const dir = folder()
  const alias = dir + '-via-link'
  symlinkSync(dir, alias)
  try {
    expect(await act(dir, 'take')).toBe(true)
    // The alias names the same real directory, so it is the acquisition already held here.
    expect(await act(alias, 'take')).toBe(false)
    // Releasing through the alias is not the acquisition that took the row.
    await act(alias, 'release')
    expect(rows(dir)).toEqual([{ name: 'activation', pid: process.pid, host: owner.host }])
    const other = hold(probeScript(`console.log(String(await Effect.runPromise(acquireLock(lockPath(dir, 'test'), name))));`), [dir])
    expect((await until(other.stdout, '\n')).trim()).toBe('false')
    expect(await other.exited).toBe(0)
    expect(rows(dir)).toEqual([{ name: 'activation', pid: process.pid, host: owner.host }])
  } finally {
    await act(dir, 'release')
    rmSync(alias, { force: true })
    rmSync(dir, { recursive: true, force: true })
  }
})

test.skipIf(rootUser)('a failed release leaves a vacant scope another process can acquire', async () => {
  const dir = folder()
  const db = lockPath(dir, 'test')
  const running = hold(probeScript(`
    const next = Bun.stdin.stream().getReader()
    console.log('acquired ' + String(await Effect.runPromise(acquireLock(lockPath(dir, 'test'), name))))
    await next.read()
    await Effect.runPromise(releaseLock(lockPath(dir, 'test'), name))
    console.log('released')
    await next.read()
  `), [dir])
  const reader = running.stdout.getReader()
  const acquireElsewhere = async () => {
    const other = hold(probeScript(`
      const got = await Effect.runPromise(acquireLock(lockPath(dir, 'test'), name))
      console.log(String(got))
      if (got) await Effect.runPromise(releaseLock(lockPath(dir, 'test'), name))
    `), [dir])
    const result = await new Response(other.stdout).text()
    expect(await other.exited).toBe(0)
    return result.trim()
  }
  try {
    await firstLine(reader, 'acquired true')
    expect(await acquireElsewhere()).toBe('false')
    // The row delete fails while the owner lives; the release still removes its acquisition
    // marker first, so the scope is vacant once the store answers again.
    chmodSync(db, 0o400)
    running.stdin.write('x')
    await running.stdin.flush()
    await firstLine(reader, 'released')
    chmodSync(db, 0o600)
    expect(rows(dir)).toEqual([{ name: 'activation', pid: running.pid, host: owner.host }])
    expect(await acquireElsewhere()).toBe('true')
    running.stdin.write('x')
    running.stdin.end()
    expect(await running.exited).toBe(0)
    expect(await new Response(running.stderr).text()).toContain('could not be released')
  } finally {
    chmodSync(db, 0o600)
    if (running.exitCode === null) {
      running.kill()
      await running.exited
    }
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)

test('a symlinked .work area or lock store is refused before anything is written', async () => {
  const dir = folder()
  const outside = folder()
  try {
    symlinkSync(outside, join(dir, '.work'))
    expect(await Effect.runPromise(Effect.result(acquireLock(lockPath(dir, 'test'), 'activation'))))
      .toMatchObject({ _tag: 'Failure' })
    expect(existsSync(join(outside, 'locks.db'))).toBe(false)
    rmSync(join(dir, '.work'))
    mkdirSync(join(dir, '.work', 'test'), { recursive: true, mode: 0o700 })
    const link = join(outside, 'locks.db')
    symlinkSync(link, lockPath(dir, 'test'))
    expect(await Effect.runPromise(Effect.result(acquireLock(lockPath(dir, 'test'), 'activation'))))
      .toMatchObject({ _tag: 'Failure' })
    expect(existsSync(link)).toBe(false)
    rmSync(lockPath(dir, 'test'))
    symlinkSync(join(outside, 'missing.db'), lockPath(dir, 'test'))
    expect(await Effect.runPromise(Effect.result(acquireLock(lockPath(dir, 'test'), 'activation'))))
      .toMatchObject({ _tag: 'Failure' })
    expect(existsSync(join(outside, 'missing.db'))).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

const waitActivation = async (dir, duration) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const waited = yield* activationLock(dir, 'test').pipe(Effect.timeoutOption(duration))
  return { taken: Option.isSome(waited), rows: rows(dir) }
})))

test('a foreign machine row stays held and a row from another boot is stale', async () => {
  const dir = folder()
  try {
    await seed(dir, 'activation', 424242, 0, 'another-machine')
    const foreign = await waitActivation(dir, '300 millis')
    expect(foreign).toEqual({ taken: false, rows: [{ name: 'activation', pid: 424242, host: 'another-machine' }] })
    await seed(dir, 'activation', 424242, 0, owner.host, 'older-boot')
    const rebooted = await waitActivation(dir, '2 seconds')
    expect(rebooted.taken).toBe(true)
    expect(rebooted.rows).toEqual([{ name: 'activation', pid: process.pid, host: owner.host }])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
