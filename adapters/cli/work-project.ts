// Which project a `work` command acts on. The name is the one fact that selects a work area:
// `--project=<name>` names it, the runner this process occupies binds one (the host marker or a
// live session's address), and a folder with exactly one project uses it. Any other folder is
// refused with the names it holds.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { Effect, Schema } from 'effect'
import { readProject } from '../../core/actions/staff-session.ts'
import { ProjectName, Rationale, Runner, StaffSessionKey, refuse, runnerId, type Refusal } from '../../core/schema/project.ts'
import { currentHost, currentRunner, flatJournal, openProjectJournal, projectNames } from '../../core/services/project.ts'

const projectFlag = /^--project(?:=(.*))?$/u
const HostMarker = Schema.Struct({ key: StaffSessionKey, address: Runner })

const invalidName = () => refuse('InvalidInput', Rationale.make(
  'Choose a project name of lowercase letters, digits and dashes, starting with a letter.'))
const flatRefusal = (dir: string) => refuse('InvalidInput', Rationale.make(
  `${flatJournal(dir)} is the old flat work layout. Start fresh with \`work session start --project=<name>\`.`))
const several = (names: ReadonlyArray<ProjectName>) => refuse('InvalidInput', Rationale.make(
  `This folder holds several projects: ${names.join(', ')}. Name one with --project=<name>.`))
const empty = () => refuse('InvalidInput', Rationale.make(
  'No project is open here. Start one with `work session start --project=<name>`.'))

// A relative or absolute database path is not a way to choose a project any more.
const removedDatabaseOverride = (env: Readonly<Record<string, string | undefined>>) =>
  env.ARISTOTELES_DB === undefined ? null
    : refuse('InvalidInput', Rationale.make(
      'ARISTOTELES_DB is gone. Name the project with --project=<name>.'))

// The flag is removed from argv before the command parser sees it, so every command accepts it
// in the same place and none has to know its own flags differently.
const withoutProjectFlag = (argv: readonly string[]): { readonly argv: string[]; readonly project: string | null } => {
  const kept: string[] = []
  let project: string | null = null
  for (let index = 0; index < argv.length; index++) {
    const word = argv[index]!
    const match = projectFlag.exec(word)
    if (match === null || word === '--project') { kept.push(word); continue }
    const value = match[1] ?? argv[++index]
    if (value !== undefined) project = value
  }
  return { argv: kept, project }
}

export const projectNameOf = (text: string): Effect.Effect<ProjectName, Refusal> =>
  Schema.is(ProjectName)(text) ? Effect.succeed(text) : Effect.fail(invalidName())

// The runner already occupies one project when it started: the host marker written by
// `session start`, or a live or paused session whose recorded address is this runner.
const bound = (dir: string, env: Readonly<Record<string, string | undefined>>): Effect.Effect<ProjectName | null> =>
  Effect.gen(function* () {
    const runner = yield* Effect.result(currentRunner(env))
    if (runner._tag === 'Failure') return null
    const names = projectNames(dir)
    for (const name of names) {
      try {
        const marker = Schema.decodeUnknownSync(HostMarker)(JSON.parse(readFileSync(currentHost(dir, name), 'utf8')))
        if (marker.address._tag === runner.success._tag && runnerId(marker.address) === runnerId(runner.success))
          return name
      } catch { /* no marker, or an unreadable one: a session may still bind */ }
    }
    for (const name of names) {
      const seen = yield* Effect.result(Effect.scoped(Effect.gen(function* () {
        const journal = yield* openProjectJournal(dirUrl(dir), name, 'Read', env)
        return yield* readProject(journal)
      })))
      if (seen._tag === 'Failure') continue
      for (const session of seen.success.sessions.values()) {
        if (session._tag !== 'Live' && session._tag !== 'Paused') continue
        if (session.address._tag !== runner.success._tag) continue
        if (runnerId(session.address) === runnerId(runner.success)) return name
      }
    }
    return null
  })

const dirUrl = (dir: string) => pathToFileURL(dir)

export const resolveProject = (
  dir: string, env: Readonly<Record<string, string | undefined>>, explicit: string | null,
): Effect.Effect<ProjectName, Refusal> => Effect.gen(function* () {
  const removed = removedDatabaseOverride(env)
  if (removed !== null) return yield* Effect.fail(removed)
  const names = projectNames(dir)
  if (names.length === 0) {
    try {
      if (readFileSync(flatJournal(dir)).length >= 0) return yield* Effect.fail(flatRefusal(dir))
    } catch { /* no flat journal */ }
  }
  if (explicit !== null) return yield* projectNameOf(explicit)
  const boundName = yield* bound(dir, env)
  if (boundName !== null) return boundName
  if (names.length === 1) return names[0]!
  if (names.length > 1) return yield* Effect.fail(several(names))
  return yield* Effect.fail(empty())
})

export const resolveProjectFromArgv = (
  dir: string, env: Readonly<Record<string, string | undefined>>, argv: readonly string[],
): Effect.Effect<ProjectName, Refusal> => {
  const parsed = withoutProjectFlag(argv)
  return resolveProject(dir, env, parsed.project)
}
