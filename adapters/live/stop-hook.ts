// The Stop hook's transport: a stopped run leaves a marker for the page to observe.
// The marker is not journaled: the page records the paused session through observeSession.
import { constants, closeSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'

const RUN = /^[a-f0-9]{32}$/u
const ENOENT = 'ENOENT'

export const stoppedMarker = (dir: string, run: string): string =>
  join(dir, '.work', 'hooks', 'stopped', run)

const markerDirectory = (dir: string): string | null => {
  let at = dir
  for (const part of ['.work', 'hooks', 'stopped']) {
    at = join(at, part)
    try {
      const found = lstatSync(at)
      if (!found.isDirectory() || found.isSymbolicLink()) return null
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === ENOENT)) return null
      try { mkdirSync(at, { mode: 0o700 }) } catch { return null }
      try {
        const created = lstatSync(at)
        if (!created.isDirectory() || created.isSymbolicLink()) return null
      } catch { return null }
    }
  }
  return at
}

export const stopHookCommand = (dir: string, run: string | undefined): 0 | 1 => {
  if (run === undefined || !RUN.test(run)) {
    process.stderr.write('InvalidInput · Use `work hook stopped <run>` with the 32-hex run identity.\n')
    return 1
  }
  const area = markerDirectory(dir)
  if (area === null) {
    process.stderr.write('InvalidInput · The stopped marker path is not a plain directory.\n')
    return 1
  }
  const marker = join(area, run)
  let marked = false
  try {
    const found = lstatSync(marker)
    if (!found.isFile() || found.isSymbolicLink()) {
      process.stderr.write('InvalidInput · The stopped marker is not a plain file.\n')
      return 1
    }
    marked = true
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === ENOENT)) {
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
// writes the run carried by ARISTOTELES_SESSION into <WORK_DIR>/.work/hooks/stopped/: the page
// folds that file into the session's own observations (Paused), so it is evidence beside the
// journal, not a project record.
//
// The write is the hardened `work hook stopped` command, not a second shell writer: that command
// refuses a symlinked or non-directory marker path and a marker that is not a plain file, and it
// creates the marker with O_NOFOLLOW. The automatic writer therefore cannot follow a hostile
// checkout's `.work/hooks/stopped` link out of the project, and a repeated Stop leaves the marker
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
