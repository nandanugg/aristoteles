// The Stop hook's transport: a stopped run leaves a marker for the page to observe.
// The marker is not journaled: the page records the paused session through observeSession.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const RUN = /^[a-f0-9]{32}$/u

export const stoppedMarker = (dir: string, run: string): string =>
  join(dir, '.work', 'hooks', 'stopped', run)

export const stopHookCommand = (dir: string, run: string | undefined): 0 | 1 => {
  if (run === undefined || !RUN.test(run)) {
    process.stderr.write('InvalidInput · Use `work hook stopped <run>` with the 32-hex run identity.\n')
    return 1
  }
  const marker = stoppedMarker(dir, run)
  const marked = existsSync(marker)
  mkdirSync(join(dir, '.work', 'hooks', 'stopped'), { recursive: true, mode: 0o700 })
  // Append nothing: an existing marker keeps its size and time, so a repeat is idempotent.
  writeFileSync(marker, '', { flag: 'a', mode: 0o600 })
  process.stdout.write(`Stopped run ${run}${marked ? ' (already marked)' : ''}.\n`)
  return 0
}
