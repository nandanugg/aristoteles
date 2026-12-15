// A test that starts a Project page (a plain `work`, `work start --detach`, or `work session
// start`) owns a detached server. Its record names the pid and sits under the journal's folder.
// Read that record right after the start, before the test removes its temporary folder; stop the
// recorded unit (best effort) and pid, and prove the pid dead. `watchPageServers` fails any test
// that leaves one tracked.
import { afterAll, afterEach } from 'bun:test'
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { pageUnit } from '../adapters/live/project-page.ts'
import type { ProjectName } from '../core/schema/project.ts'

type PageRecord = Readonly<{ pid: number; port: number }>
type Tracked = { readonly dir: string; readonly pids: readonly number[] }

const tracked = new Map<string, Tracked>()
// A caller may name the project's journal (`.work/<name>/journal.db`) or its area folder; the
// named layout keeps the page record and port in the area's own `project-ui` folder.
const areaOf = (db: string) => basename(db) === 'journal.db' ? dirname(db) : db
const folderOf = (area: string) => join(area, 'project-ui')
const nameOf = (area: string) => basename(area) as ProjectName
const recordFiles = (db: string): string[] => {
  const folder = folderOf(areaOf(db))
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
const stopUnit = (dir: string, area: string) => {
  const systemctl = Bun.which('systemctl')
  if (systemctl === null) return
  try {
    Bun.spawnSync([systemctl, '--user', 'stop', pageUnit(dir, nameOf(area))],
      { stdout: 'ignore', stderr: 'ignore', timeout: 5000 })
  } catch {}
}

// Call after the page answered its start, while its record still exists. Pass the project's
// journal (`.../journal.db`) or its area folder, and the project directory that names the unit.
export const trackPageServer = (db: string, dir: string): PageRecord => {
  const area = areaOf(db)
  const records = recordFiles(area).map(readRecord).filter((record): record is PageRecord => record !== null)
  const record = records.at(-1)
  if (!record) throw new Error('No Project page record in ' + folderOf(area) + ' to track')
  const saved = tracked.get(area)
  tracked.set(area, { dir, pids: [...(saved?.pids ?? []), record.pid] })
  return record
}

// The guarantee: the recorded unit and pid, and any record written since the start, are stopped
// before the test removes its folder. A process that survives SIGKILL fails the test.
export const stopPageServer = (db: string, dir?: string): void => {
  const area = areaOf(db)
  const saved = tracked.get(area)
  const projectDir = dir ?? saved?.dir
  if (projectDir !== undefined) stopUnit(projectDir, area)
  const pids = new Set<number>()
  if (saved) for (const pid of saved.pids) pids.add(pid)
  for (const file of recordFiles(area)) {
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
  tracked.delete(area)
}

const forceStopAll = (): void => {
  for (const [area, saved] of tracked) {
    const pids = new Set<number>(saved.pids)
    for (const file of recordFiles(area)) {
      const record = readRecord(file)
      if (record) pids.add(record.pid)
      try { unlinkSync(file) } catch {}
    }
    for (const pid of pids) {
      try { process.kill(pid, 'SIGKILL') } catch {}
    }
  }
  tracked.clear()
}

let exitHookInstalled = false
export const watchPageServers = (): void => {
  if (!exitHookInstalled) {
    exitHookInstalled = true
    // Last-resort cleanup if the runner ends the worker without running hooks (an uncaught
    // protocol error or a killed test process). Tests still stop their own servers in finally.
    process.once('exit', forceStopAll)
  }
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
  afterAll(() => {
    const pending = [...tracked.keys()]
    if (pending.length === 0) return
    const failures: string[] = []
    for (const db of pending) {
      try { stopPageServer(db) } catch (error) { failures.push(String(error)) }
    }
    if (failures.length) throw new Error('A Project page could not be stopped: ' + failures.join('; '))
  })
}
