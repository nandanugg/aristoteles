// The Stop hook's transport: a stopped run leaves a marker for the page to observe.
// The marker is not journaled: the page records the paused session through observeSession.
import { constants, closeSync, lstatSync, mkdirSync, openSync, type Stats } from 'node:fs'
import { join } from 'node:path'
import type { ProjectName } from '../../core/schema/project.ts'
import { WORK } from '../../core/services/project.ts'

const RUN = /^[a-f0-9]{32}$/u
const ENOENT = 'ENOENT'
const missing = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === ENOENT

export const stoppedMarker = (dir: string, name: ProjectName, run: string): string =>
  join(dir, WORK, name, 'hooks', 'stopped', run)

// Every part of `.work/<name>/hooks/stopped` is a plain directory, never a symlink. The writer
// creates a missing part; the page's reader only walks an existing path. Both sides share this
// rule, so the reader cannot read or delete a marker the writer would refuse.
const plainArea = (dir: string, name: ProjectName, create: boolean): string | null => {
  let at = dir
  for (const part of [WORK, name, 'hooks', 'stopped']) {
    at = join(at, part)
    try {
      const found = lstatSync(at)
      if (!found.isDirectory() || found.isSymbolicLink()) return null
    } catch (error) {
      if (!missing(error) || !create) return null
      try { mkdirSync(at, { mode: 0o700 }) } catch { return null }
      try {
        const created = lstatSync(at)
        if (!created.isDirectory() || created.isSymbolicLink()) return null
      } catch { return null }
    }
  }
  return at
}
const markerDirectory = (dir: string, name: ProjectName): string | null => plainArea(dir, name, true)
// The reader side: a missing area is nothing to read, and a symlinked or non-directory part is
// not followed.
export const stoppedArea = (dir: string, name: ProjectName): string | null => plainArea(dir, name, false)

// A marker is a plain file: never a link, directory or FIFO. The writer refuses anything else,
// and the page's reader ignores it, so both sides agree on what evidence is.
export const isPlainMarker = (found: Stats): boolean => found.isFile() && !found.isSymbolicLink()

export const stopHookCommand = (dir: string, name: ProjectName, run: string | undefined): 0 | 1 => {
  if (run === undefined || !RUN.test(run)) {
    process.stderr.write('InvalidInput · Use `work hook stopped <run>` with the 32-hex run identity.\n')
    return 1
  }
  const area = markerDirectory(dir, name)
  if (area === null) {
    process.stderr.write('InvalidInput · The stopped marker path is not a plain directory.\n')
    return 1
  }
  const marker = join(area, run)
  let marked = false
  try {
    const found = lstatSync(marker)
    if (!isPlainMarker(found)) {
      process.stderr.write('InvalidInput · The stopped marker is not a plain file.\n')
      return 1
    }
    marked = true
  } catch (error) {
    if (!missing(error)) {
      process.stderr.write('InvalidInput · The stopped marker could not be inspected.\n')
      return 1
    }
  }
  // Create without following a link; an existing marker keeps its size and time, so a
  // repeat is idempotent.
  try {
    const fd = openSync(marker, constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW, 0o600)
    closeSync(fd)
  } catch {
    process.stderr.write('InvalidInput · The stopped marker could not be written.\n')
    return 1
  }
  process.stdout.write(`Stopped run ${run}${marked ? ' (already marked)' : ''}.\n`)
  return 0
}

const shellWord = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"

// A launched Claude Code pane reports the moment its agent stops at the prompt. The Stop hook
// writes the run carried by ARISTOTELES_SESSION into <WORK_DIR>/.work/<name>/hooks/stopped/: the page
// folds that file into the session's own observations (Paused), so it is evidence beside the
// journal, not a project record.
//
// The write is the hardened `work hook stopped` command, not a second shell writer: that command
// refuses a symlinked or non-directory marker path and a marker that is not a plain file, and it
// creates the marker with O_NOFOLLOW. The automatic writer therefore cannot follow a hostile
// checkout's `.work/<name>/hooks/stopped` link out of the project, and a repeated Stop leaves the marker
// as it was. The hook stays quiet and exits 0, so a refused write never interrupts the agent.
const stoppedCommand = [
  's="${ARISTOTELES_SESSION:-$ARISTOTELES_BOOTSTRAP_SESSION}"',
  'k="${s#session:}"',
  `case "$k" in *[!0-9a-f]*|'') exit 0;; esac`,
  '[ "${#k}" -eq 32 ] || exit 0',
  '[ -n "$WORK_DIR" ] || exit 0',
  `${shellWord(process.execPath)} ${shellWord(join(import.meta.dir, '..', '..', 'bin', 'work.js'))} hook stopped "$k" --noguide >/dev/null 2>&1`,
  'exit 0',
].join('; ')

export const stopHookSettings = (): string =>
  JSON.stringify({
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: stoppedCommand }] }],
    },
  })

// Only a Claude Code launch takes the flag; a launch for another CLI, or one that already
// carries its own settings, is left exactly as the owner wrote it. The flag goes before the
// prompt placeholder so the prompt stays the CLI's last word.
export const withStopHook = (launch: string): string => {
  if (!/claude/iu.test(launch) || launch.includes('--settings')) return launch
  const settings = '--settings ' + shellWord(stopHookSettings())
  const prompt = launch.indexOf('{prompt}')
  if (prompt !== -1) return launch.slice(0, prompt) + settings + ' ' + launch.slice(prompt)
  const first = /^\s*\S+/u.exec(launch)?.[0]
  return first !== undefined && /claude/iu.test(first)
    ? first + ' ' + settings + launch.slice(first.length)
    : launch + ' ' + settings
}
