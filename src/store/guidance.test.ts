import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { HostWait, Name, RetryLimit, EventNumber, Timestamp, VersionNumber } from '../../src/domain/project/values.ts'
import { guidanceKey } from '../../src/domain/project/version.ts'
import { guidancePath, GUIDANCE_FORMAT, openGuidanceStore } from './guidance.ts'

const withStore = async <A>(run: (dir: string) => Promise<A>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-store-'))
  try { return await run(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}
const settings = (retryLimit: number, hostWait: number) => ({
  _tag: 'Settings' as const, retryLimit: RetryLimit.make(retryLimit), hostWait: HostWait.make(hostWait),
})
const acceptedAt = Schema.decodeUnknownSync(Timestamp)('2026-12-13T00:00:00.000Z')

test('the guidance store numbers versions per item and reuses a source acceptance', () => withStore(async (dir) => {
  const result = await Effect.runPromise(Effect.scoped(Effect.result(Effect.gen(function* () {
    const store = yield* openGuidanceStore(dir, 'Create')
    const first = yield* store.append({
      kind: 'Settings', name: Name.make('settings'), value: settings(1, 10),
      source: Name.make('project:a'), acceptedIn: EventNumber.make(1), acceptedAt,
    })
    const again = yield* store.append({
      kind: 'Settings', name: Name.make('settings'), value: settings(1, 10),
      source: Name.make('project:a'), acceptedIn: EventNumber.make(1), acceptedAt,
    })
    expect(again.version).toBe(first.version)
    const second = yield* store.append({
      kind: 'Settings', name: Name.make('settings'), value: settings(2, 10),
      source: Name.make('project:b'), acceptedIn: EventNumber.make(1), acceptedAt,
    })
    expect([Number(first.version), Number(second.version)]).toEqual([1, 2])
    expect(store.snapshot().get(guidanceKey({ kind: 'Settings', name: Name.make('settings'), number: VersionNumber.make(2) }))).toEqual(settings(2, 10))
    return { first, second }
  }))))
  if (Result.isFailure(result)) throw new Error(result.failure.why)
  const path = guidancePath(dir)
  const db = new Database(path, { readonly: true })
  try {
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: GUIDANCE_FORMAT })
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'guidance_version'").get())
      .toEqual({ name: 'guidance_version' })
    expect(db.query('SELECT count(*) AS rows FROM guidance_version').get()).toEqual({ rows: 2 })
  } finally { db.close() }
}))

test('a repeated version with a different value is refused', () => withStore(async (dir) => {
  const result = await Effect.runPromise(Effect.scoped(Effect.result(Effect.gen(function* () {
    const store = yield* openGuidanceStore(dir, 'Create')
    yield* store.append({
      kind: 'Settings', name: Name.make('settings'), value: settings(1, 10),
      source: Name.make('project:a'), acceptedIn: EventNumber.make(1), acceptedAt,
    })
    return yield* store.reserveAt({
      kind: 'Settings', name: Name.make('settings'), value: settings(3, 10),
      source: Name.make('project:b'), acceptedAt,
    }, VersionNumber.make(1))
  }))))
  expect(result).toMatchObject({ _tag: 'Failure', failure: { code: 'Stale' } })
}))

test('a foreign file is not a guidance store', () => withStore(async (dir) => {
  const path = guidancePath(dir)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, '')
  const db = new Database(path)
  db.exec('CREATE TABLE unrelated (row)')
  db.close()
  const result = await Effect.runPromise(Effect.scoped(Effect.result(openGuidanceStore(dir, 'Read'))))
  expect(result).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
}))
