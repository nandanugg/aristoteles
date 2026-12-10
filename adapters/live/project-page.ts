// The Project page server's own record: the pid and port a started page wrote under the
// journal's folder, and the port it keeps for the project. The health answer proves the server
// at that port still serves this directory, so the start path reuses a running page and
// `work wait` says when it is down.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Schema } from 'effect'
import { PROJECT_FORMAT, dbPath, digest } from '../../core/services/project.ts'

const ServerPid = Schema.Int.check(Schema.isGreaterThan(0)).pipe(Schema.brand('ServerPid'))
const ServerPort = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })).pipe(Schema.brand('ServerPort'))
const launchFile = Schema.Struct({ pid: ServerPid, port: ServerPort })

const pageKey = (dir: string, env: Readonly<Record<string, string | undefined>>) =>
  digest(dir + '\0' + dbPath(dir, env))
const pageFolder = (dir: string, env: Readonly<Record<string, string | undefined>>) =>
  join(dirname(dbPath(dir, env)), 'project-ui')

// The record is a local file, named by the journal's folder. Its URL keeps the path out of an
// exported raw string; callers that write or remove the file convert it with fileURLToPath.
export const pageRecordUrl = (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): URL => pathToFileURL(join(pageFolder(dir, env), pageKey(dir, env) + '.json'))

// The project's port survives a stop: it is not part of the live record, and a later start
// binds it again so the address a person bookmarked keeps working.
export const pagePortUrl = (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): URL => pathToFileURL(join(pageFolder(dir, env), pageKey(dir, env) + '.port'))

// The transient user service that keeps the page outside the caller's process tree. The same
// journal and directory always name the same unit, so a second start asks for one unit.
export const pageUnit = (dir: string, env: Readonly<Record<string, string | undefined>>): string =>
  'aristoteles-page-' + pageKey(dir, env)

const portFree = (port: number): boolean => {
  let server: ReturnType<typeof Bun.serve>
  try {
    server = Bun.serve({ hostname: '::', port, fetch: () => new Response() })
  } catch { return false }
  server.stop(true)
  return true
}

const freePort = (): number => {
  const server = Bun.serve({ hostname: '::', port: 0, fetch: () => new Response() })
  const port = Number(server.port)
  server.stop(true)
  return port
}

const readPort = (file: string): number | null => {
  try {
    const text = readFileSync(file, 'utf8').trim()
    if (!/^\d+$/u.test(text)) return null
    const port = Number(text)
    return port > 0 && port <= 65535 ? port : null
  } catch { return null }
}

// Read the project's port before serving. A free recorded port is used as it is; a taken one is
// replaced with a free port, so the start path can compare and say so.
export const readPagePort = (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): number | null => readPort(fileURLToPath(pagePortUrl(dir, env)))

export const pagePort = (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): number => {
  const file = fileURLToPath(pagePortUrl(dir, env))
  const recorded = readPort(file)
  if (recorded !== null && portFree(recorded)) return recorded
  const port = freePort()
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, String(port), { mode: 0o600 })
  chmodSync(file, 0o600)
  return port
}

// The page starts as a transient systemd user service when the host has one, else as the plain
// detached process. The mode decides how the page is started and stopped; the words are shown by
// `work doctor`. Both read the same probe.
const pathOf = (env: Readonly<Record<string, string | undefined>>): string =>
  env.PATH ?? process.env.PATH ?? ''

export const pageSystemdRun = (env: Readonly<Record<string, string | undefined>>): string | null =>
  Bun.which('systemd-run', { PATH: pathOf(env) })

const pageLaunchState = (dir: string, env: Readonly<Record<string, string | undefined>>) => {
  if (env.WORK_PAGE_PLAIN !== undefined) return { _tag: 'Plain' as const, why: 'WORK_PAGE_PLAIN is set' }
  const systemdRun = pageSystemdRun(env)
  if (systemdRun === null) return { _tag: 'Plain' as const, why: 'systemd-run is not on PATH' }
  try {
    const probe = Bun.spawnSync([systemdRun, '--user', '--collect', '--wait', '--', 'true'], {
      env, stdout: 'ignore', stderr: 'ignore', timeout: 5000,
    })
    if (probe.exitCode !== 0) return { _tag: 'Plain' as const, why: 'systemd --user is not available' }
  } catch { return { _tag: 'Plain' as const, why: 'systemd --user is not available' } }
  return { _tag: 'Systemd' as const, unit: pageUnit(dir, env) }
}

export const pageLaunchMode = (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): 'Systemd' | 'Plain' => pageLaunchState(dir, env)._tag

export const pageLaunchWords = (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): string => {
  const state = pageLaunchState(dir, env)
  return state._tag === 'Systemd' ? `systemd --user (${state.unit})` : `plain detached (${state.why})`
}

// Stop the transient unit before the pid: the unit is the owner of the page process when the
// host has systemd. A missing unit or systemctl is not an error here.
export const stopPageUnit = (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): void => {
  const systemctl = Bun.which('systemctl', { PATH: pathOf(env) })
  if (systemctl === null) return
  try {
    Bun.spawnSync([systemctl, '--user', 'stop', pageUnit(dir, env)], {
      env, stdout: 'ignore', stderr: 'ignore', timeout: 5000,
    })
  } catch {}
}
export const readPageRecord = (record: string) => {
  try {
    return Schema.decodeUnknownSync(launchFile)(JSON.parse(readFileSync(record, 'utf8')))
  } catch { return null }
}
export const pageAlive = (pid: number) => {
  try { process.kill(pid, 0); return true } catch { return false }
}
export const pageHealth = async (url: URL, dir: string) => {
  try {
    const response = await fetch(new URL('health', url), { signal: AbortSignal.timeout(500) })
    const health = Schema.decodeUnknownSync(Schema.Struct({ dir: Schema.String, format: Schema.Literal(PROJECT_FORMAT) }))(await response.json())
    return response.ok && health.dir === dir ? url : null
  } catch { return null }
}
export const pageServerUrl = async (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): Promise<URL | null> => {
  const saved = readPageRecord(fileURLToPath(pageRecordUrl(dir, env)))
  return saved && pageAlive(saved.pid) ? pageHealth(new URL(`http://127.0.0.1:${saved.port}/`), dir) : null
}
