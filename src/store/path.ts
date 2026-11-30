// The files of the store: each project keeps its journal and its lock store in its own private
// .work area. ARISTOTELES_DB still names one database explicitly; a relative name is resolved
// against the project directory. The old home store is named only so it can be reported and left
// alone (see ./project.ts); nothing new is written there.
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const WORK = '.work'
const JOURNAL = 'journal.db'
const LOCKS = 'locks.db'

export const workArea = (dir: string): string => join(resolve(dir), WORK)

export const dbPath = (dir: string, env: Readonly<Record<string, string | undefined>>): string => {
  const configured = env.ARISTOTELES_DB
  return configured === undefined || configured === ''
    ? join(workArea(dir), JOURNAL)
    : resolve(dir, configured)
}

export const lockPath = (dir: string): string => join(workArea(dir), LOCKS)

export const legacyDbPath = (env: Readonly<Record<string, string | undefined>>): string =>
  join(env.HOME ?? homedir(), '.aristoteles', 'aristoteles.db')
