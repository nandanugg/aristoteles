import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Effect } from 'effect'
import { observeSession } from '../../core/actions/staff-session.ts'
import { StaffSessionKey, type Of, type Project } from '../../core/schema/project.ts'
import { dbPath, digest, type Journal } from '../../core/services/project.ts'
import { bootstrapPane } from '../live/bootstrap.ts'

const RUN = /^[a-f0-9]{32}$/u
const SESSION = /^session:[a-f0-9]{32}$/u

// The Stop hook's file: a run name, written beside the project. It is evidence for the page's
// watcher, not a project state of its own.
export const stoppedDirectory = (dir: string): string => join(dir, '.work', 'hooks', 'stopped')

const runArea = (dir: string, db: string | undefined, journal: Journal): string =>
  join(dir, '.work', 'project-runs', digest(journal.directory.href + '\0' + resolve(dir, dbPath({ ARISTOTELES_DB: db }))))

const storedSession = (value: unknown): string | undefined => {
  if (typeof value !== 'object' || value === null || !('session' in value)) return undefined
  const session = value.session
  if (typeof session !== 'object' || session === null || !('key' in session)) return undefined
  return typeof session.key === 'string' ? session.key : undefined
}

// A staff run carries its session in the run name; a fresh review child carries its own run and
// names the session it belongs to in its run record.
const sessionOf = (
  dir: string, db: string | undefined, journal: Journal, project: Project, run: string,
): Of<typeof StaffSessionKey> | undefined => {
  const direct = StaffSessionKey.make('session:' + run)
  if (project.sessions.has(direct)) return direct
  try {
    const key = storedSession(JSON.parse(readFileSync(join(runArea(dir, db, journal), run + '.json'), 'utf8')))
    if (key === undefined || !SESSION.test(key)) return undefined
    const resolved = StaffSessionKey.make(key)
    return project.sessions.has(resolved) ? resolved : undefined
  } catch {
    return undefined
  }
}

const paneActivity = (socket: string, pane: string): number | undefined => {
  const env = { ...process.env }
  for (const name of ['TMUX', 'TMUX_PANE', 'TMUX_SOCKET']) delete env[name]
  const result = Bun.spawnSync(
    ['tmux', '-f', '/dev/null', '-S', socket, 'display-message', '-p', '-t', pane, '#{pane_activity}'],
    { env },
  )
  if (result.exitCode !== 0) return undefined
  const seconds = Number(result.stdout.toString().trim())
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined
}

const remove = (file: string) => {
  try { rmSync(file, { force: true }) } catch {}
}

// A stopped run is observed on its session's own line as Paused. The hook file stays while the
// agent is idle; output in the session's pane after the hook means a resumed turn, so the file
// is cleared and the ordinary liveness observation can take the session back to Live.
export const watchStopped = (
  dir: string, db: string | undefined, journal: Journal, project: Project,
): Effect.Effect<ReadonlySet<Of<typeof StaffSessionKey>>> => Effect.gen(function* () {
  const paused = new Set<Of<typeof StaffSessionKey>>()
  const directory = stoppedDirectory(dir)
  if (!existsSync(directory)) return paused
  for (const name of readdirSync(directory)) {
    const run = RUN.exec(name)?.[0]
    if (run === undefined) continue
    const file = join(directory, name)
    const key = sessionOf(dir, db, journal, project, run)
    const session = key === undefined ? undefined : project.sessions.get(key)
    if (key === undefined || session === undefined || session._tag === 'Ended') {
      remove(file)
      continue
    }
    if (session._tag === 'Starting') continue
    const pane = bootstrapPane(dir, key.slice('session:'.length))
    // The pane the agent resumed in is the session's own, not a fresh child's quiet one.
    if (!pane) continue
    const activity = paneActivity(pane.socket, pane.pane)
    let stopped = 0
    try { stopped = statSync(file).mtimeMs } catch { continue }
    if (activity !== undefined && activity > stopped) {
      remove(file)
      continue
    }
    if (session._tag === 'Live') yield* Effect.result(observeSession(journal, project, key, 'Paused'))
    paused.add(key)
  }
  return paused
})
