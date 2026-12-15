import { lstatSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Effect, Result } from 'effect'
import { observeSession, recordStaffCheck } from '../../core/actions/staff-session.ts'
import { ReadPosition, StaffSessionKey, staffOfSession, type Of, type Project } from '../../core/schema/project.ts'
import type { Journal } from '../../core/services/project.ts'
import { bootstrapPane } from '../live/bootstrap.ts'
import { readProjectRun } from '../live/project-runs.ts'
import { isPlainMarker, stoppedArea } from '../live/stop-hook.ts'
import { hooks } from '../../core/services/project.ts'
import type { ProjectName } from '../../core/schema/project.ts'
import { readSessionUsage } from '../live/usage-store.ts'

const RUN = /^[a-f0-9]{32}$/u

// The Stop hook's file: a run name, written beside the project. It is evidence for the page's
// watcher, not a project state of its own.
export const stoppedDirectory = (dir: string, name: ProjectName): string => join(hooks(dir, name), 'stopped')

// A staff run carries its session in the run name; a fresh review child carries its own run and
// names the session it belongs to in its run record.
const sessionOf = (
  project: Project, run: string, read: () => ReturnType<typeof readProjectRun>,
): Of<typeof StaffSessionKey> | undefined => {
  const direct = StaffSessionKey.make('session:' + run)
  if (project.sessions.has(direct)) return direct
  try {
    const key = read().session.key
    return project.sessions.has(key) ? key : undefined
  } catch {
    return undefined
  }
}

const windowActivity = (socket: string, pane: string): number | undefined => {
  const env = { ...process.env }
  for (const name of ['TMUX', 'TMUX_PANE', 'TMUX_SOCKET']) delete env[name]
  const result = Bun.spawnSync(
    ['tmux', '-f', '/dev/null', '-S', socket, 'display-message', '-p', '-t', pane, '#{window_activity}'],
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
// agent is idle; window output after the hook means a resumed turn, so the file is cleared and
// the ordinary liveness observation can take the session back to Live.
export const watchStopped = (
  dir: string, name: ProjectName, journal: Journal, project: Project,
): Effect.Effect<ReadonlySet<Of<typeof StaffSessionKey>>> => Effect.gen(function* () {
  const paused = new Set<Of<typeof StaffSessionKey>>()
  // The page applies the writer's rule: a symlinked or non-directory stopped path is not read,
  // so an outside marker can neither pause a session nor be deleted through the link.
  const directory = stoppedArea(dir, name)
  if (directory === null) return paused
  let names: readonly string[]
  try { names = readdirSync(directory) } catch { return paused }
  for (const entry of names) {
    const run = RUN.exec(entry)?.[0]
    if (run === undefined) continue
    const file = join(directory, entry)
    // A directory, FIFO or symlink named like a run is not evidence the writer produced; it is
    // ignored, not read and not removed.
    const marker = (() => { try { return lstatSync(file) } catch { return undefined } })()
    if (marker === undefined || !isPlainMarker(marker)) continue
    const key = sessionOf(project, run, () => readProjectRun(dir, name, run))
    const session = key === undefined ? undefined : project.sessions.get(key)
    if (key === undefined || session === undefined || session._tag === 'Ended') {
      remove(file)
      continue
    }
    if (session._tag === 'Starting') continue
    const pane = bootstrapPane(dir, key.slice('session:'.length))
    // The pane the agent resumed in is the session's own, not a fresh child's quiet one.
    if (!pane) continue
    const activity = windowActivity(pane.socket, pane.pane)
    const stopped = marker.mtimeMs
    // #{window_activity} is whole epoch seconds, so an output in the same second as the marker
    // does not clear it: the strict comparison trades a one-second delay for never mistaking the
    // stop's own second for a resumed turn. A later output clears the marker on that tick.
    if (activity !== undefined && activity > stopped) {
      remove(file)
      continue
    }
    if (session._tag === 'Live') {
      const events = yield* Effect.catch(journal.eventsAfter(ReadPosition.make(0)), () => Effect.succeed([]))
      const since = events.find((event) => event.line === 'Session' && event.key === key)?.at.epochMilliseconds
      const staff = staffOfSession(project, session)
      if (!staff) continue
      const report = readSessionUsage(session, staff, dir, { since, until: Date.now() })
      const paused = yield* Effect.result(observeSession(journal, project, key, 'Paused', report))
      if (Result.isSuccess(paused) && report._tag === 'Reported')
        yield* Effect.result(recordStaffCheck(journal, paused.success.state, key, { _tag: 'Counted' }))
    }
    paused.add(key)
  }
  return paused
})
