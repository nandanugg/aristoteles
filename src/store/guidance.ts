import { Database } from 'bun:sqlite'
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Effect, Schema, type Scope } from 'effect'

import { ProposalValue } from '../domain/project/proposal.ts'
import {
  EventNumber, Name, Rationale, Refusal, VersionNumber, refuse, type Of,
} from '../domain/project/values.ts'
import { GuidanceKind, versionKey } from '../domain/project/version.ts'

// The shared guidance store. It is one SQLite file per repository folder, separate from the
// work journal: guidance accepted by any project in the folder is one item with numbered
// versions, and each project follows the latest version it picked.
export const GUIDANCE_FORMAT = 1
const GUIDANCE_APPLICATION = 0x47554944 // "GUID"

export const GUIDANCE_VERSIONS = `
CREATE TABLE guidance_version (
  kind TEXT NOT NULL CHECK (kind IN ('Direction', 'Role', 'Responsibility', 'Staffing', 'Settings')),
  name TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
  value TEXT NOT NULL,
  source TEXT NOT NULL,
  accepted_in INTEGER NOT NULL CHECK (accepted_in BETWEEN 1 AND 9007199254740991),
  accepted_at TEXT NOT NULL,
  PRIMARY KEY (kind, name, version),
  UNIQUE (source, accepted_in, kind, name)
) STRICT, WITHOUT ROWID;
`


export type GuidanceRow = Readonly<{
  kind: Of<typeof GuidanceKind>
  name: string
  version: Of<typeof VersionNumber>
  value: ProposalValue
  source: string
  acceptedIn: Of<typeof EventNumber>
  acceptedAt: string
}>
export type GuidanceAppend = Readonly<{
  kind: Of<typeof GuidanceKind>
  name: string
  value: ProposalValue
  source: string
  acceptedIn: Of<typeof EventNumber>
  acceptedAt: string
  version?: Of<typeof VersionNumber>
}>
export interface GuidanceStore {
  readonly latest: (kind: Of<typeof GuidanceKind>, name: string) => GuidanceRow | undefined
  readonly snapshot: () => ReadonlyMap<Of<typeof Name>, ProposalValue>
  readonly list: () => readonly GuidanceRow[]
  readonly append: (input: GuidanceAppend) => Effect.Effect<GuidanceRow, Refusal>
}

export const guidancePath = (dir: string): string => join(resolve(dir), '.aristoteles', 'guidance.db')

const valueJson = Schema.fromJsonString(ProposalValue)
const decodeValue = Schema.decodeUnknownSync(valueJson, { onExcessProperty: 'error' })
const encodeValue = Schema.encodeSync(valueJson)

const failure = (why: string) => refuse('Unavailable', Rationale.make(why))
const invalid = (why: string) => refuse('InvalidInput', Rationale.make(why))
const stale = (why: string) => refuse('Stale', Rationale.make(why))

const sql = <A>(operation: () => A): Effect.Effect<A, Refusal> => Effect.try({
  try: operation,
  catch: (error) => error instanceof GuidanceError ? error.refusal
    : error instanceof Error && error.message.includes('not a database')
      ? invalid('The guidance store is not a SQLite database of this format.')
      : failure('The guidance store could not complete the SQLite operation.'),
})

class GuidanceError extends Error {
  constructor(readonly refusal: Refusal) { super(refusal.why) }
}

const plainFile = (path: string): void => {
  const stats = lstatSync(path)
  if (stats.isSymbolicLink()) throw new GuidanceError(invalid(`${path} is a symbolic link. The guidance store must be a plain file.`))
  if (!stats.isFile()) throw new GuidanceError(invalid(`${path} is not a plain file. The guidance store must be a regular file.`))
}

const plainArea = (path: string): void => {
  if (!lstatSync(path).isDirectory())
    throw new GuidanceError(invalid(`${path} is not a plain directory. The guidance store area must be a real directory.`))
}

const createPrivate = (path: string): void => {
  const area = dirname(path)
  try {
    mkdirSync(area, { recursive: true, mode: 0o700 })
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'EEXIST' || error.code === 'ENOTDIR'))
      throw new GuidanceError(invalid(`${area} is not a plain directory. The guidance store area must be a real directory.`))
    throw error
  }
  plainArea(area)
  try {
    closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600))
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  }
  plainFile(path)
}

const prepare = (db: Database, mode: 'Read' | 'Write' | 'Create'): void => {
  const { user_version } = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!
  const { application_id } = db.query<{ application_id: number }, []>('PRAGMA application_id').get()!
  const table = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'guidance_version'",
  ).get()
  if (user_version === GUIDANCE_FORMAT && application_id === GUIDANCE_APPLICATION && table) return
  const empty = user_version === 0 && application_id === 0 &&
    db.query<{ count: number }, []>('SELECT count(*) AS count FROM sqlite_master').get()!.count === 0
  if (mode !== 'Create' || !empty) throw new GuidanceError(invalid(
    `The file is not a format ${GUIDANCE_FORMAT} guidance store. Choose a fresh database file.`,
  ))
  db.exec(GUIDANCE_VERSIONS)
  db.exec(`PRAGMA application_id = ${GUIDANCE_APPLICATION}`)
  db.exec(`PRAGMA user_version = ${GUIDANCE_FORMAT}`)
}

interface RawRow {
  readonly kind: string
  readonly name: string
  readonly version: number
  readonly value: string
  readonly source: string
  readonly accepted_in: number
  readonly accepted_at: string
}

const row = (raw: RawRow): GuidanceRow => {
  if (!Schema.is(GuidanceKind)(raw.kind) || !Schema.is(VersionNumber)(raw.version) ||
      !Schema.is(EventNumber)(raw.accepted_in))
    throw new GuidanceError(invalid('The guidance store has an invalid row.'))
  let value: ProposalValue
  try {
    value = decodeValue(raw.value)
  } catch {
    throw new GuidanceError(invalid('The guidance store has an invalid guidance value.'))
  }
  return {
    kind: raw.kind, name: raw.name, version: raw.version, value, source: raw.source,
    acceptedIn: raw.accepted_in, acceptedAt: raw.accepted_at,
  }
}

const store = (db: Database): GuidanceStore => {
  const selectAll = db.query<RawRow, []>(
    'SELECT kind, name, version, value, source, accepted_in, accepted_at FROM guidance_version ORDER BY kind, name, version',
  )
  const selectLatest = db.query<RawRow, [string, string]>(
    'SELECT kind, name, version, value, source, accepted_in, accepted_at FROM guidance_version WHERE kind = ? AND name = ? ORDER BY version DESC LIMIT 1',
  )
  const selectVersion = db.query<RawRow, [string, string, number]>(
    'SELECT kind, name, version, value, source, accepted_in, accepted_at FROM guidance_version WHERE kind = ? AND name = ? AND version = ?',
  )
  const selectSource = db.query<RawRow, [string, number, string, string]>(
    'SELECT kind, name, version, value, source, accepted_in, accepted_at FROM guidance_version WHERE source = ? AND accepted_in = ? AND kind = ? AND name = ?',
  )
  const insert = db.query(
    'INSERT INTO guidance_version (kind, name, version, value, source, accepted_in, accepted_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  const all = (): readonly GuidanceRow[] => selectAll.all().map(row)
  const latest = (kind: Of<typeof GuidanceKind>, name: string): GuidanceRow | undefined => {
    const raw = selectLatest.get(kind, name)
    return raw ? row(raw) : undefined
  }
  const list = (): readonly GuidanceRow[] => all()
  const snapshot = (): ReadonlyMap<Of<typeof Name>, ProposalValue> => {
    const map = new Map<Of<typeof Name>, ProposalValue>()
    for (const entry of all()) map.set(versionKey({ kind: entry.kind, name: Name.make(String(entry.name)) }), entry.value)
    return map
  }
  const append = (input: GuidanceAppend): Effect.Effect<GuidanceRow, Refusal> => sql(() =>
    db.transaction(() => {
      if (input.value._tag === 'Contract' || input.value._tag === 'Pick')
        throw new GuidanceError(invalid('The guidance store holds no contract or pick.'))
      if (input.value._tag !== input.kind)
        throw new GuidanceError(invalid(`A ${input.kind} item needs a ${input.kind} value.`))
      const current = latest(input.kind, input.name)
      const at = input.version ?? VersionNumber.make(Number(current?.version ?? 0) + 1)
      if (!Schema.is(VersionNumber)(at))
        throw new GuidanceError(failure('The guidance store has no version numbers left.'))
      const prior = selectSource.get(input.source, input.acceptedIn, input.kind, input.name)
      if (prior) {
        const held = row(prior)
        if (sameGuidanceValue(held.value, input.value)) return held
        throw new GuidanceError(stale('That acceptance already recorded another value.'))
      }
      const existing = selectVersion.get(input.kind, input.name, at)
      if (existing) {
        const held = row(existing)
        const sameValue = sameGuidanceValue(held.value, input.value)
        if (sameValue && held.source === input.source && held.acceptedIn === input.acceptedIn) return held
        throw new GuidanceError(stale('That guidance version already exists with another value or source.'))
      }
      if (at !== Number(current?.version ?? 0) + 1)
        throw new GuidanceError(stale('The guidance item has a newer version. Read the store and base the change on it.'))
      const encoded = encodeValue(input.value)
      try {
        insert.run(input.kind, input.name, at, encoded, input.source, input.acceptedIn, input.acceptedAt)
      } catch (error) {
        // The same acceptance retried after a crash reuses its row; any other collision is stale.
        const held = selectSource.get(input.source, input.acceptedIn, input.kind, input.name)
        if (held) {
          const entry = row(held)
          if (entry.kind === input.kind && entry.name === input.name && entry.version === at &&
              sameGuidanceValue(entry.value, input.value)) return entry
        }
        if (error instanceof Error && /UNIQUE|PRIMARY/iu.test(error.message))
          throw new GuidanceError(stale('The guidance store already holds this acceptance or version.'))
        throw error
      }
      const written = selectVersion.get(input.kind, input.name, at)
      if (!written) throw new GuidanceError(failure('The guidance version was not written.'))
      return row(written)
    }).immediate() as GuidanceRow)
  return { latest, snapshot, list, append }
}

export const openGuidanceStore = (
  dir: string, mode: 'Read' | 'Write' | 'Create',
): Effect.Effect<GuidanceStore, Refusal, Scope.Scope> => Effect.acquireRelease(
  sql(() => {
    const path = guidancePath(dir)
    if (mode === 'Create') createPrivate(path)
    else {
      if (!existsSync(path)) throw new GuidanceError(invalid(
        `${path} does not exist. A guidance command needs the shared store this folder uses.`,
      ))
      plainFile(path)
    }
    const db = new Database(path, { create: mode === 'Create', readonly: mode === 'Read' })
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      if (mode === 'Create') db.transaction(() => prepare(db, mode)).immediate()
      else prepare(db, mode)
    } catch (error) {
      db.close()
      throw error
    }
    return { db, path }
  }),
  ({ db }) => Effect.sync(() => db.close()),
).pipe(Effect.map(({ db }) => store(db)))

export const emptyGuidanceStore = (path: string): GuidanceStore => ({
  latest: () => undefined,
  snapshot: () => new Map(),
  list: () => [],
  append: (_input) => Effect.fail(invalid(`There is no guidance store at ${path}.`)),
})

// A read never creates the store: an absent store is a folder with no shared guidance yet.
// One effect opens the store, reads a snapshot, and closes it.
export const guidanceSnapshot = (dir: string): Effect.Effect<ReadonlyMap<string, ProposalValue>, Refusal> =>
  Effect.gen(function* () {
    if (!existsSync(guidancePath(dir))) return new Map()
    return yield* Effect.scoped(Effect.map(openGuidanceStore(dir, 'Read'), (opened) => opened.snapshot()))
  })

export const encodeGuidanceValue = (value: ProposalValue): string => JSON.stringify(encodeValue(value))
export const sameGuidanceValue = (left: ProposalValue, right: ProposalValue): boolean =>
  JSON.stringify(encodeValue(left)) === JSON.stringify(encodeValue(right))
