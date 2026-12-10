// The Project page server's own record: the pid and port a started page wrote under the
// journal's folder, and the port it keeps for the project. The health answer proves the server
// at that port still serves this directory, so the start path reuses a running page and
// `work wait` says when it is down.
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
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

// WORK_PORT is an explicit override: the caller names the one port the page uses, and it wins
// over the recorded port. `0` keeps the usual free-port choice.
export const explicitPagePort = (
  env: Readonly<Record<string, string | undefined>>,
): number | null => {
  const text = env.WORK_PORT?.trim()
  if (text === undefined || !/^\d+$/u.test(text)) return null
  const port = Number(text)
  return port > 0 && port <= 65535 ? port : null
}

// The port file is replaced in one rename, so two starts and a stop never read a half-written
// number, and a failed write leaves the old record untouched.
const writePort = (file: string, port: number): void => {
  const temp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(temp, String(port), { mode: 0o600 })
    chmodSync(temp, 0o600)
    renameSync(temp, file)
  } catch (error) {
    try { unlinkSync(temp) } catch {}
    throw error
  }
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
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const override = explicitPagePort(env)
  if (override !== null) {
    writePort(file, override)
    return override
  }
  const recorded = readPort(file)
  if (recorded !== null && portFree(recorded)) return recorded
  const port = freePort()
  writePort(file, port)
  return port
}

// The page starts as a transient systemd user service when the host has one, else as the plain
// detached process. `work doctor` probes once and prints the mode; a start tries the real unit
// and falls back to the plain process when it cannot run.
const pathOf = (env: Readonly<Record<string, string | undefined>>): string =>
  env.PATH ?? process.env.PATH ?? ''

export const pageSystemdRun = (env: Readonly<Record<string, string | undefined>>): string | null =>
  Bun.which('systemd-run', { PATH: pathOf(env) })

// A transient user service starts with the user manager's environment, not the caller's. The
// non-secret launch values keep the tools on PATH, HOME's additions, and the tmux pane the page
// serves; tokens and keys never enter the unit.
export const pageEnvironmentNames = ['PATH', 'HOME', 'TMUX', 'TMUX_PANE'] as const

export const pageEnvironmentValue = (
  env: Readonly<Record<string, string | undefined>>, name: (typeof pageEnvironmentNames)[number],
): string | undefined => env[name] ?? process.env[name]

// A plain page writes its record under the journal's folder; a folder that cannot be made is
// not a page that works. This is the only fallback a host without a user bus has.
const launchOf = (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): { readonly _tag: 'Systemd' | 'Plain' | 'Unavailable'; readonly text: string } => {
  const plain = (why: string) => {
    try {
      mkdirSync(dirname(fileURLToPath(pageRecordUrl(dir, env))), { recursive: true, mode: 0o700 })
    } catch {
      return { _tag: 'Unavailable' as const,
        text: `unavailable (${why}; the page record folder cannot be written)` }
    }
    return { _tag: 'Plain' as const, text: `plain detached (${why})` }
  }
  if (env.WORK_PAGE_PLAIN !== undefined) return plain('WORK_PAGE_PLAIN is set')
  const systemdRun = pageSystemdRun(env)
  if (systemdRun === null) return plain('systemd-run is not on PATH')
  try {
    const probe = Bun.spawnSync([systemdRun, '--user', '--collect', '--wait', '--', 'true'], {
      env, stdout: 'ignore', stderr: 'ignore', timeout: 5000,
    })
    if (probe.exitCode !== 0) return plain('systemd --user is not available')
  } catch { return plain('systemd --user is not available') }
  return { _tag: 'Systemd', text: `systemd --user (${pageUnit(dir, env)})` }
}

// The one page line `work doctor` prints; it starts with `unavailable` when neither mode works.
export const pageLaunchWords = (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): string => launchOf(dir, env).text

const pageSystemctl = (env: Readonly<Record<string, string | undefined>>): string | null =>
  Bun.which('systemctl', { PATH: pathOf(env) })

const systemctl = (
  env: Readonly<Record<string, string | undefined>>, command: readonly string[],
): ReturnType<typeof Bun.spawnSync> | null => {
  const binary = pageSystemctl(env)
  if (binary === null) return null
  try {
    return Bun.spawnSync([binary, '--user', ...command], {
      env, stdout: 'pipe', stderr: 'pipe', timeout: 5000,
    })
  } catch { return null }
}

export type PageUnitState = 'active' | 'inactive' | 'failed' | 'unknown'

// The unit's state as systemctl reports it. A host without a user bus answers nothing, which is
// 'unknown': the start path then asks systemd-run instead of assuming the unit exists.
export const pageUnitState = (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): PageUnitState => {
  const result = systemctl(env, ['is-active', pageUnit(dir, env)])
  if (result === null) return 'unknown'
  const word = result.stdout?.toString().trim() ?? ''
  return word === 'active' || word === 'inactive' || word === 'failed' ? word : 'unknown'
}

// A failed or inactive unit with this name is a leftover from an earlier start: clear it before
// the fresh systemd-run so the new service is the one that runs.
export const resetPageUnit = (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): void => {
  for (const command of ['reset-failed', 'stop'] as const)
    systemctl(env, [command, pageUnit(dir, env)])
}

// Stop the transient unit before the pid: the unit is the owner of the page process when the
// host has systemd. A stop that fails on a running unit returns its reason; a stop of a unit
// that was never running is not a failure.
export const stopPageUnit = (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): string | null => {
  const unit = pageUnit(dir, env)
  const wasRunning = pageUnitState(dir, env) === 'active'
  const result = systemctl(env, ['stop', unit])
  if (result === null) return null
  const running = pageUnitState(dir, env) === 'active'
  if (result.exitCode === 0) return null
  if (!wasRunning && !running) return null
  return result.stderr?.toString().trim() || `systemctl --user stop ${unit} exited ${result.exitCode}`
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
