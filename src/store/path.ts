// The files of the store. One folder holds several named projects, each in its own private
// `.work/<name>` area: that project's journal, lock store, onboarding material, run records,
// page record and port, and current-host marker. The old flat `.work/journal.db` layout has no
// name to bind to, so it is reported and refused; nothing new is written there.
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Schema } from 'effect'
import { ProjectName, type Of, type StaffSessionKey } from '../domain/project/values.ts'

export const WORK = '.work'
const JOURNAL = 'journal.db'
const LOCKS = 'locks.db'

export const projectName = (text: string): ProjectName | null =>
  Schema.is(ProjectName)(text) ? text : null

export const workRoot = (dir: string): string => join(resolve(dir), WORK)

// The one area that belongs to a project.
export const workArea = (dir: string, name: ProjectName): string => join(workRoot(dir), name)

// One project has one lock store even when its folder is reached through a symlinked alias:
// the store's identity follows the real directory, never the spelling of the path. A directory
// that cannot be resolved yet (a store opened before the project folder exists) keeps its
// resolved spelling.
const realDirectory = (dir: string): string => {
  try { return realpathSync(dir) } catch { return resolve(dir) }
}

export const dbPath = (dir: string, name: ProjectName): string => join(workArea(dir, name), JOURNAL)
export const lockPath = (dir: string, name: ProjectName): string =>
  join(realDirectory(dir), WORK, name, LOCKS)
export const lockPathOfDatabase = (database: URL | string): string =>
  join(dirname(typeof database === 'string' ? database : fileURLToPath(database)), LOCKS)
export const pageFolder = (dir: string, name: ProjectName): string => join(workArea(dir, name), 'project-ui')
export const runArea = (dir: string, name: ProjectName): string => join(workArea(dir, name), 'project-runs')
export const runAreaRelative = (name: ProjectName): string => `${WORK}/${name}/project-runs`
export const stopArea = (dir: string, name: ProjectName): string => join(workArea(dir, name), 'project-stops')
// The local liveness records beside the journal: one private JSON file per staff session.
export const livenessArea = (dir: string, name: ProjectName): string => join(workArea(dir, name), 'liveness')
export const livenessPath = (dir: string, name: ProjectName, session: Of<typeof StaffSessionKey>): string => {
  const text = String(session)
  const suffix = text.startsWith('session:') ? text.slice('session:'.length) : text
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u.test(suffix)) throw new Error('Invalid staff session key.')
  return join(livenessArea(dir, name), suffix + '.json')
}
export const currentHost = (dir: string, name: ProjectName): string => join(workArea(dir, name), 'current-host')
export const onboarding = (dir: string, name: ProjectName): string => join(workArea(dir, name), 'onboarding')
export const hooks = (dir: string, name: ProjectName): string => join(workArea(dir, name), 'hooks')
export const drafts = (dir: string, name: ProjectName): string => join(workArea(dir, name), 'drafts')
export const assess = (dir: string, name: ProjectName): string => join(workArea(dir, name), 'assess')

// The old layout named the journal and its side folders directly in `.work`. Only the journal
// is the marker: a folder with it was the one project of the flat store.
export const flatJournal = (dir: string): string => join(workRoot(dir), JOURNAL)

// The name of the project whose journal a database file belongs to.
export const nameOfDatabase = (database: URL | string): ProjectName => {
  const path = typeof database === 'string' ? database : fileURLToPath(database)
  const name = projectName(basename(dirname(path)))
  if (name === null) throw new Error('The journal path does not name a project area.')
  return name
}

// Every project area that already holds a journal, sorted by name. A folder without a journal is
// not a project yet; a name that is not checked is not a project of this format.
export const projectNames = (dir: string): ReadonlyArray<ProjectName> => {
  let entries
  try { entries = readdirSync(workRoot(dir), { withFileTypes: true }) } catch { return [] }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => projectName(entry.name))
    .filter((name): name is ProjectName => name !== null)
    .filter((name) => {
      try { return statSync(dbPath(dir, name)).isFile() } catch { return false }
    })
    .sort()
}

export const legacyDbPath = (env: Readonly<Record<string, string | undefined>>): string =>
  join(env.HOME ?? homedir(), '.aristoteles', 'aristoteles.db')
