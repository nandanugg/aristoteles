import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Effect, Schema } from 'effect'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import {
  activeWork, boundHostSession, liveSession, Rationale, refuse, Runner,
  type Of, type StaffSessionKey,
} from '../../core/schema/project.ts'
import {
  currentRunner, digest, HostCredential, LaunchNonce, LaunchVerifier, nameOfDatabase, projectLock,
  readProjectSessionFile, retireProjectSessionSecret, writeProjectSessionFile, type Journal,
} from '../../core/services/project.ts'
import type { ProjectBootstrap } from './activation.ts'

const retired = () => refuse('RetiredSession', Rationale.make('Use the current host session and its own credential.'))
const privateIO = <A>(operation: () => A) => Effect.try({
  try: operation,
  catch: () => refuse('Unavailable', Rationale.make('Could not confirm the host session credential.')),
})
const matches = (left: string | null, right: string) =>
  left !== null && timingSafeEqual(Buffer.from(digest(left), 'hex'), Buffer.from(digest(right), 'hex'))

export const openHostSession = (dir: string, journal: Journal, key: Of<typeof StaffSessionKey>) =>
  privateIO(() => {
    const name = nameOfDatabase(journal.database)
    if (readProjectSessionFile(dir, journal.directory, key, 'nonce', name) !== null)
      throw new Error('An ended launch requires a fresh reservation')
    const nonce = LaunchNonce.make(randomBytes(32).toString('hex'))
    const secret = HostCredential.make('host.' + randomBytes(32).toString('hex'))
    writeProjectSessionFile(dir, journal.directory, key, 'nonce', nonce, name)
    writeProjectSessionFile(dir, journal.directory, key, 'secret', secret, name)
    writeProjectSessionFile(dir, journal.directory, key, 'verifier', LaunchVerifier.make(digest(secret)), name)
    return nonce
  })

export const proveHostSession = (dir: string, journal: Journal, key: Of<typeof StaffSessionKey>, nonce: Of<typeof LaunchNonce>) =>
  Effect.flatMap(privateIO(() => matches(readProjectSessionFile(
    dir, journal.directory, key, 'nonce', nameOfDatabase(journal.database)), nonce)),
  (valid) => valid ? Effect.void : Effect.fail(retired()))

export const hostSessionCredentials = (
  dir: string, journal: Journal, provider: Pick<ProjectBootstrap, 'observe'>,
  env: Readonly<Record<string, string | undefined>> = process.env,
) => {
  const live = (key: Of<typeof StaffSessionKey>) => Effect.gen(function* () {
    yield* projectLock(dir, nameOfDatabase(journal.database))
    const project = yield* readOpenProject(journal)
    const session = liveSession(project, key)
    if (!session || (yield* provider.observe(key)) !== 'Running') return yield* Effect.fail(retired())
    const address = yield* currentRunner(env)
    if (!Schema.toEquivalence(Runner)(address, session.address)) return yield* Effect.fail(retired())
    return { project, session }
  })
  return {
    collect: (key: Of<typeof StaffSessionKey>, nonce: Of<typeof LaunchNonce>) => Effect.scoped(Effect.gen(function* () {
      yield* live(key)
      yield* proveHostSession(dir, journal, key, nonce)
      const secret = yield* privateIO(() => readProjectSessionFile(
        dir, journal.directory, key, 'secret', nameOfDatabase(journal.database)))
      return Schema.is(HostCredential)(secret) ? secret : yield* Effect.fail(retired())
    })),
    authenticate: (key: Of<typeof StaffSessionKey>, credential: Of<typeof HostCredential>) => Effect.scoped(Effect.gen(function* () {
      const { project, session } = yield* live(key)
      if (!activeWork(project) || boundHostSession(project)?.key !== key) return yield* Effect.fail(retired())
      const valid = yield* privateIO(() =>
        matches(readProjectSessionFile(dir, journal.directory, key, 'verifier',
          nameOfDatabase(journal.database)), digest(credential)))
      if (!valid) return yield* Effect.fail(retired())
      yield* privateIO(() => retireProjectSessionSecret(dir, journal.directory, key,
        nameOfDatabase(journal.database)))
      return { _tag: 'Host', session } as const
    })),
  }
}
