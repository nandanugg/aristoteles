import { Database } from 'bun:sqlite'
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Effect, Schema, type Scope } from 'effect'

import { ProposalValue } from '../domain/project/proposal.ts'
import {
  EventNumber, Name, Rationale, Refusal, Timestamp, VersionNumber, refuse, type Of,
} from '../domain/project/values.ts'
import { Version, guidanceKey } from '../domain/project/version.ts'

// The shared guidance store. It is one SQLite file per repository folder, separate from the
// work journal: guidance accepted by any project in the folder is one item with numbered
// versions, and each project follows the latest version it picked.
export const GUIDANCE_FORMAT = 2
export const GUIDANCE_APPLICATION = 0x47554944 // "GUID"

// A row is written Pending before its journal transaction, so it reserves the item's next
// version while other projects still see only Committed rows. The journal commit either marks
// it Committed with the event number it assigned or the row is deleted.
export const GUIDANCE_VERSIONS = `
CREATE TABLE guidance_version (
  kind TEXT NOT NULL CHECK (kind IN ('Direction', 'Role', 'Staffing', 'Settings')),
  name TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
  value TEXT NOT NULL,
  source TEXT NOT NULL,
  accepted_in INTEGER CHECK (accepted_in IS NULL OR accepted_in BETWEEN 1 AND 9007199254740991),
  accepted_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('Pending', 'Committed')),
  PRIMARY KEY (kind, name, version),
  UNIQUE (source, accepted_in, kind, name)
) STRICT, WITHOUT ROWID;
`

export type GuidanceStatus = 'Pending' | 'Committed'
export type GuidanceRow = Readonly<{
  kind: Version['kind']
  name: Of<typeof Name>
  version: Of<typeof VersionNumber>
  value: ProposalValue
  source: Of<typeof Name>
  acceptedIn: Of<typeof EventNumber> | undefined
  acceptedAt: Of<typeof Timestamp>
  status: GuidanceStatus
}>
export type GuidanceAppend = Readonly<{
  kind: Version['kind']
  name: Of<typeof Name>
  value: ProposalValue
  source: Of<typeof Name>
  acceptedIn: Of<typeof EventNumber>
  acceptedAt: Of<typeof Timestamp>
}>
export type GuidanceReserve = Readonly<{
  kind: Version['kind']
  name: Of<typeof Name>
  value: ProposalValue
  source: Of<typeof Name>
  acceptedAt: Of<typeof Timestamp>
}>
export interface GuidanceStore {
  // The latest Committed version, and the latest row of either status for a reservation.
  readonly latest: (kind: Version['kind'], name: Of<typeof Name>) => GuidanceRow | undefined
  readonly latestAny: (kind: Version['kind'], name: Of<typeof Name>) => GuidanceRow | undefined
  // Every Committed version keyed (kind, name, number), plus a view that includes this
  // action's own Pending rows for the journal fold that will commit them.
  readonly snapshot: () => ReadonlyMap<Of<typeof Name>, ProposalValue>
  readonly pendingSnapshot: () => ReadonlyMap<Of<typeof Name>, ProposalValue>
  readonly list: () => readonly GuidanceRow[]
  readonly pending: () => readonly GuidanceRow[]
  readonly append: (input: GuidanceAppend) => Effect.Effect<GuidanceRow, Refusal>
  readonly reserve: (input: GuidanceReserve) => Effect.Effect<GuidanceRow, Refusal>
  readonly reserveAt: (input: GuidanceReserve, version: Of<typeof VersionNumber>) => Effect.Effect<GuidanceRow, Refusal>
  readonly commit: (row: GuidanceRow, acceptedIn: Of<typeof EventNumber>, acceptedAt: Of<typeof Timestamp>) => Effect.Effect<GuidanceRow, Refusal>
  readonly discard: (row: GuidanceRow) => Effect.Effect<void, Refusal>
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
  readonly accepted_in: number | null
  readonly accepted_at: string
  readonly status: string
}

const row = (raw: RawRow): GuidanceRow => {
  if (!Schema.is(Version.fields.kind)(raw.kind) || !Schema.is(VersionNumber)(raw.version) ||
      (raw.status !== 'Pending' && raw.status !== 'Committed') ||
      (raw.accepted_in !== null && !Schema.is(EventNumber)(raw.accepted_in)))
    throw new GuidanceError(invalid('The guidance store has an invalid row.'))
  if (raw.status === 'Committed' && raw.accepted_in === null)
    throw new GuidanceError(invalid('The guidance store has a committed row without its acceptance.'))
  let value: ProposalValue
  try {
    value = decodeValue(raw.value)
  } catch {
    throw new GuidanceError(invalid('The guidance store has an invalid guidance value.'))
  }
  return {
    kind: raw.kind, name: Name.make(raw.name), version: raw.version, value,
    source: Name.make(raw.source),
    acceptedIn: raw.accepted_in === null ? undefined : EventNumber.make(raw.accepted_in),
    acceptedAt: Schema.decodeUnknownSync(Timestamp)(raw.accepted_at), status: raw.status,
  }
}

const sameRow = (left: GuidanceRow, right: GuidanceRow): boolean =>
  left.kind === right.kind && left.name === right.name && left.version === right.version &&
  left.source === right.source && left.acceptedIn === right.acceptedIn &&
  left.status === right.status && sameGuidanceValue(left.value, right.value)

const store = (db: Database): GuidanceStore => {
  const columns = 'kind, name, version, value, source, accepted_in, accepted_at, status'
  const selectAll = db.query<RawRow, []>(
    `SELECT ${columns} FROM guidance_version WHERE status = 'Committed' ORDER BY kind, name, version`,
  )
  const selectPending = db.query<RawRow, []>(
    `SELECT ${columns} FROM guidance_version WHERE status = 'Pending' ORDER BY accepted_at, kind, name, version`,
  )
  const selectLatest = db.query<RawRow, [string, string]>(
    `SELECT ${columns} FROM guidance_version WHERE kind = ? AND name = ? AND status = 'Committed' ORDER BY version DESC LIMIT 1`,
  )
  const selectLatestAny = db.query<RawRow, [string, string]>(
    `SELECT ${columns} FROM guidance_version WHERE kind = ? AND name = ? ORDER BY version DESC LIMIT 1`,
  )
  const selectVersion = db.query<RawRow, [string, string, number]>(
    `SELECT ${columns} FROM guidance_version WHERE kind = ? AND name = ? AND version = ?`,
  )
  const selectSource = db.query<RawRow, [string, number, string, string]>(
    `SELECT ${columns} FROM guidance_version WHERE source = ? AND accepted_in = ? AND kind = ? AND name = ?`,
  )
  const insert = db.query(
    `INSERT INTO guidance_version (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const mark = db.query(
    `UPDATE guidance_version SET accepted_in = ?, accepted_at = ?, status = 'Committed'
      WHERE kind = ? AND name = ? AND version = ? AND source = ? AND status = 'Pending'`,
  )
  const remove = db.query(
    `DELETE FROM guidance_version WHERE kind = ? AND name = ? AND version = ? AND source = ? AND status = 'Pending'`,
  )
  const all = (): readonly GuidanceRow[] => selectAll.all().map(row)
  const latest = (kind: Version['kind'], name: Of<typeof Name>): GuidanceRow | undefined => {
    const raw = selectLatest.get(kind, name)
    return raw ? row(raw) : undefined
  }
  const latestAny = (kind: Version['kind'], name: Of<typeof Name>): GuidanceRow | undefined => {
    const raw = selectLatestAny.get(kind, name)
    return raw ? row(raw) : undefined
  }
  const list = (): readonly GuidanceRow[] => all()
  const pending = (): readonly GuidanceRow[] => selectPending.all().map(row)
  const snapshotOf = (rows: readonly GuidanceRow[]): ReadonlyMap<Of<typeof Name>, ProposalValue> => {
    const map = new Map<Of<typeof Name>, ProposalValue>()
    for (const entry of rows)
      map.set(guidanceKey({ kind: entry.kind, name: Name.make(String(entry.name)), number: entry.version }), entry.value)
    return map
  }
  const snapshot = (): ReadonlyMap<Of<typeof Name>, ProposalValue> => snapshotOf(all())
  const pendingSnapshot = (): ReadonlyMap<Of<typeof Name>, ProposalValue> => snapshotOf([...all(), ...pending()])

  const checkValue = (input: { kind: Version['kind']; value: ProposalValue }): void => {
    if (input.value._tag === 'Contract' || input.value._tag === 'Pick')
      throw new GuidanceError(invalid('The guidance store holds no contract or pick.'))
    if (input.value._tag !== input.kind)
      throw new GuidanceError(invalid(`A ${input.kind} item needs a ${input.kind} value.`))
  }

  // The version a reservation may take: the next free number, or the reservation retried for
  // the same pending row after a crash. A Committed row at the planned number is only reused
  // by the exact acceptance that wrote it.
  const reservedAt = (
    input: GuidanceReserve, planned: Of<typeof VersionNumber> | undefined,
  ): { readonly at: Of<typeof VersionNumber>; readonly held?: GuidanceRow } => {
    const current = latestAny(input.kind, input.name)
    const at = planned ?? VersionNumber.make(Number(current?.version ?? 0) + 1)
    if (!Schema.is(VersionNumber)(at))
      throw new GuidanceError(failure('The guidance store has no version numbers left.'))
    if (at !== Number(current?.version ?? 0) + 1)
      throw new GuidanceError(stale('The guidance item has a newer version. Read the store and base the change on it.'))
    const existing = selectVersion.get(input.kind, input.name, at)
    if (existing) {
      const held = row(existing)
      if (held.source === input.source && sameGuidanceValue(held.value, input.value)) return { at, held }
      throw new GuidanceError(stale('That guidance version is reserved by another acceptance.'))
    }
    return { at }
  }

  const reserveVersion = (
    input: GuidanceReserve, planned: Of<typeof VersionNumber> | undefined,
  ): Effect.Effect<GuidanceRow, Refusal> => sql(() =>
    db.transaction(() => {
      checkValue(input)
      const { at, held } = reservedAt(input, planned)
      if (held) {
        if (held.status !== 'Pending')
          throw new GuidanceError(stale('That guidance version is already committed.'))
        return held
      }
      insert.run(input.kind, input.name, at, encodeValue(input.value), input.source, null,
        Schema.encodeSync(Timestamp)(input.acceptedAt), 'Pending')
      const written = selectVersion.get(input.kind, input.name, at)
      if (!written) throw new GuidanceError(failure('The guidance version was not written.'))
      return row(written)
    }).immediate() as GuidanceRow)
  const reserve = (input: GuidanceReserve): Effect.Effect<GuidanceRow, Refusal> =>
    reserveVersion(input, undefined)
  const reserveAt = (
    input: GuidanceReserve, version: Of<typeof VersionNumber>,
  ): Effect.Effect<GuidanceRow, Refusal> => reserveVersion(input, version)

  const commit = (
    input: GuidanceRow, acceptedIn: Of<typeof EventNumber>, acceptedAt: Of<typeof Timestamp>,
  ): Effect.Effect<GuidanceRow, Refusal> => sql(() =>
    db.transaction(() => {
      const existing = selectVersion.get(input.kind, input.name, input.version)
      if (!existing) throw new GuidanceError(stale('The reserved guidance version is gone.'))
      const held = row(existing)
      if (held.status === 'Committed') {
        const same = held.source === input.source && held.acceptedIn === acceptedIn &&
          sameGuidanceValue(held.value, input.value)
        if (same) return held
        throw new GuidanceError(stale('That guidance version already records another acceptance.'))
      }
      if (held.source !== input.source || !sameGuidanceValue(held.value, input.value))
        throw new GuidanceError(stale('The reserved guidance row belongs to another acceptance.'))
      const prior = selectSource.get(input.source, acceptedIn, input.kind, input.name)
      if (prior) {
        const recorded = row(prior)
        if (recorded.version === input.version && sameGuidanceValue(recorded.value, input.value)) return recorded
        throw new GuidanceError(stale('That acceptance already recorded another guidance version.'))
      }
      mark.run(acceptedIn, Schema.encodeSync(Timestamp)(acceptedAt), input.kind, input.name, input.version, input.source)
      const written = selectVersion.get(input.kind, input.name, input.version)
      if (!written) throw new GuidanceError(failure('The guidance version was not committed.'))
      return row(written)
    }).immediate() as GuidanceRow)

  const append = (input: GuidanceAppend): Effect.Effect<GuidanceRow, Refusal> => sql(() =>
    db.transaction(() => {
      checkValue(input)
      const prior = selectSource.get(input.source, input.acceptedIn, input.kind, input.name)
      if (prior) {
        const held = row(prior)
        if (sameGuidanceValue(held.value, input.value)) return held
        throw new GuidanceError(stale('That acceptance already recorded another value.'))
      }
      const { at, held } = reservedAt(input, undefined)
      if (held) {
        if (held.status === 'Committed') {
          const same = held.source === input.source && held.acceptedIn === input.acceptedIn &&
            sameGuidanceValue(held.value, input.value)
          if (same) return held
          throw new GuidanceError(stale('That guidance version already records another acceptance.'))
        }
        mark.run(input.acceptedIn, Schema.encodeSync(Timestamp)(input.acceptedAt), input.kind, input.name, at, input.source)
        const written = selectVersion.get(input.kind, input.name, at)
        if (!written) throw new GuidanceError(failure('The guidance version was not committed.'))
        return row(written)
      }
      insert.run(input.kind, input.name, at, encodeValue(input.value), input.source,
        input.acceptedIn, Schema.encodeSync(Timestamp)(input.acceptedAt), 'Committed')
      const written = selectVersion.get(input.kind, input.name, at)
      if (!written) throw new GuidanceError(failure('The guidance version was not written.'))
      return row(written)
    }).immediate() as GuidanceRow)

  const discard = (input: GuidanceRow): Effect.Effect<void, Refusal> => sql(() => {
    db.transaction(() => {
      const existing = selectVersion.get(input.kind, input.name, input.version)
      if (!existing) return
      const held = row(existing)
      if (held.status === 'Committed') return
      if (held.source !== input.source || !sameRow(held, input))
        throw new GuidanceError(stale('The reserved guidance row belongs to another acceptance.'))
      remove.run(input.kind, input.name, input.version, input.source)
    }).immediate()
  })

  return { latest, latestAny, snapshot, pendingSnapshot, list, pending, append, reserve, reserveAt, commit, discard }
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

export const encodeGuidanceValue = (value: ProposalValue): string => JSON.stringify(encodeValue(value))
export const sameGuidanceValue = (left: ProposalValue, right: ProposalValue): boolean =>
  JSON.stringify(encodeValue(left)) === JSON.stringify(encodeValue(right))
