// A test that starts a Project page (a plain `work`, `work start --detach`, or `work session
// start`) owns a detached server. Its record names the pid and sits under the journal's folder.
// Read that record right after the start, before the test removes its temporary folder; stop the
// recorded pid and prove it dead. `watchPageServers` fails any test that leaves one tracked.
import { afterEach } from 'bun:test'
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'

type PageRecord = Readonly<{ pid: number; port: number }>

const tracked = new Map<string, PageRecord>()
const folderOf = (db: string) => join(dirname(db), 'project-ui')
const recordFiles = (db: string): string[] => {
  const folder = folderOf(db)
  return existsSync(folder)
    ? readdirSync(folder).filter((name) => name.endsWith('.json')).map((name) => join(folder, name))
    : []
}
const readRecord = (file: string): PageRecord | null => {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    return Number.isInteger(value?.pid) && value.pid > 0 && Number.isInteger(value?.port) && value.port > 0
      ? { pid: value.pid, port: value.port }
      : null
  } catch { return null }
}
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true } catch { return false }
}
const waitDead = (pid: number) => {
  for (let i = 0; i < 40 && alive(pid); i += 1) Bun.sleepSync(50)
  return !alive(pid)
}

// Call after the page answered its start, while its record still exists.
export const trackPageServer = (db: string): PageRecord => {
  const records = recordFiles(db).map(readRecord).filter((record): record is PageRecord => record !== null)
  const record = records.at(-1)
  if (!record) throw new Error('No Project page record in ' + folderOf(db) + ' to track')
  tracked.set(db, record)
  return record
}

// The guarantee: the recorded pid, and any record written since the start, is dead before the
// test removes its folder. A process that survives SIGKILL fails the test.
export const stopPageServer = (db: string): void => {
  const pids = new Set<number>()
  const saved = tracked.get(db)
  if (saved) pids.add(saved.pid)
  for (const file of recordFiles(db)) {
    const record = readRecord(file)
    if (record) pids.add(record.pid)
    try { unlinkSync(file) } catch {}
  }
  for (const pid of pids) {
    if (!alive(pid)) continue
    try { process.kill(pid, 'SIGTERM') } catch {}
    if (!waitDead(pid)) {
      try { process.kill(pid, 'SIGKILL') } catch {}
      if (!waitDead(pid)) throw new Error('Project page process ' + pid + ' is still alive after SIGKILL')
    }
  }
  tracked.delete(db)
}

export const watchPageServers = (): void => {
  afterEach(() => {
    const pending = [...tracked.keys()]
    if (pending.length === 0) return
    const failures: string[] = []
    for (const db of pending) {
      try { stopPageServer(db) } catch (error) { failures.push(String(error)) }
    }
    throw new Error('A test started a Project page and did not stop it: ' +
      pending.join(', ') + (failures.length ? ' (' + failures.join('; ') + ')' : ''))
  })
}
