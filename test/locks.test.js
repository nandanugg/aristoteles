import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Effect, Option } from 'effect'
import { activationLock } from '../src/files/activation.ts'
import { reserveCommandCapture } from '../src/files/project-commands.ts'
import { lockPath } from '../src/store/path.ts'

const root = resolve(import.meta.dir, '..')
const folder = () => mkdtempSync(join(tmpdir(), 'locks-'))
const rows = (dir) => {
  const path = lockPath(dir)
  if (!existsSync(path)) return []
  const db = new Database(path, { readonly: true })
  try {
    return db.query('SELECT name, pid, host FROM project_lock ORDER BY name').all()
  } catch {
    return []
  } finally { db.close() }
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
  cwd: root, stdout: 'pipe', stderr: 'pipe',
})
const kill = async (child) => {
  child.kill('SIGKILL')
  await child.exited
}

const holdActivation = (dir) => hold(`
  import { Effect } from 'effect'
  import { activationLock } from ${JSON.stringify(join(root, 'src/files/activation.ts'))}
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    yield* activationLock(process.argv[1])
    console.log('HELD')
    yield* Effect.sleep(60000)
  })))
`, [dir])

test('the activation lock blocks a live owner and releases a dead one', async () => {
  const dir = folder()
  const child = holdActivation(dir)
  try {
    expect(await until(child.stdout, 'HELD')).toContain('HELD')
    expect(rows(dir)).toEqual([{ name: 'activation', pid: child.pid, host: hostname() }])
    expect(statSync(lockPath(dir)).mode & 0o777).toBe(0o600)
    const blocked = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const waited = yield* activationLock(dir).pipe(Effect.timeoutOption('300 millis'))
      return Option.isNone(waited)
    })))
    expect(blocked).toBe(true)
    // A live owner keeps its row; the waiter does not take it over.
    expect(rows(dir)).toEqual([{ name: 'activation', pid: child.pid, host: hostname() }])
    await kill(child)
    const acquired = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const waited = yield* activationLock(dir).pipe(Effect.timeoutOption('5 seconds'))
      return { taken: Option.isSome(waited), rows: rows(dir) }
    })))
    expect(acquired.taken).toBe(true)
    expect(acquired.rows).toEqual([{ name: 'activation', pid: process.pid, host: hostname() }])
    // The effect's finalizer drops the row when its scope ends.
    expect(rows(dir)).toEqual([])
  } finally {
    await kill(child)
    rmSync(dir, { recursive: true, force: true })
  }
})

const receiptFor = (dir) => ({
  directory: pathToFileURL(dir),
  database: pathToFileURL(join(dir, 'journal.db')),
  reportedIn: 1,
  slot: 0,
  rule: { name: 'A', text: 'The command passes.', verification: { _tag: 'Command', text: 'true' } },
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
