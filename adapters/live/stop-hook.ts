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
