// The files of the store: each project keeps its journal and its lock store in its own private
// .work area. ARISTOTELES_DB still names one database explicitly; a relative name is resolved
// against the project directory. The old home store is named only so it can be reported and left
// alone (see ./project.ts); nothing new is written there.
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const WORK = '.work'
const JOURNAL = 'journal.db'
const LOCKS = 'locks.db'

export const workArea = (dir: string): string => join(resolve(dir), WORK)

// One project has one lock store even when its folder is reached through a symlinked alias:
// the store's identity follows the real directory, never the spelling of the path. A directory
// that cannot be resolved yet (a store opened before the project folder exists) keeps its
// resolved spelling.
const realDirectory = (dir: string): string => {
  try { return realpathSync(dir) } catch { return resolve(dir) }
}

export const dbPath = (dir: string, env: Readonly<Record<string, string | undefined>>): string => {
  const configured = env.ARISTOTELES_DB
  return configured === undefined || configured === ''
    ? join(workArea(dir), JOURNAL)
    : resolve(dir, configured)
}

export const lockPath = (dir: string): string => join(realDirectory(dir), WORK, LOCKS)

export const legacyDbPath = (env: Readonly<Record<string, string | undefined>>): string =>
  join(env.HOME ?? homedir(), '.aristoteles', 'aristoteles.db')
