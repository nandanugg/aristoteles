export type { Committed, Write, Journal, CommandRecord, CommandCapture } from '../../src/services/project.ts'
export { openEmptyProjectJournal, openProjectJournal, projectJournalMissing } from '../../src/store/project.ts'
export {
  projectOriginals, readProjectSessionFile, removeProjectSession, retireProjectSessionSecret, writeProjectSessionFile,
} from '../../src/files/activation.ts'
export { readCommandCapture, reserveCommandCapture, saveCommandCapture } from '../../src/files/project-commands.ts'
export {
  HostCredential, LaunchNonce, LaunchVerifier, ProjectCredential,
} from '../../src/files/credentials.ts'

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Effect, Option, Schema } from 'effect'
import { Env } from '../../src/services/io.ts'
import { activationLock } from '../../src/files/activation.ts'
import { LaunchVerifier } from '../../src/files/credentials.ts'
import { Address, Rationale, Runner, refuse, type Of, type Refusal } from '../schema/project.ts'

export { PROJECT_APPLICATION, PROJECT_FORMAT } from '../../src/store/schema.ts'
export { dbPath } from '../../src/store/path.ts'
export { journalGuidance } from '../../src/store/project.ts'
export { guidancePath, GUIDANCE_FORMAT, openGuidanceStore, sameGuidanceValue } from '../../src/store/guidance.ts'
export { attachObservation } from '../../src/store/locks.ts'

export const withProjectEnv = (vars: Readonly<Record<string, string | undefined>>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, Env, { vars })

const runnerRefusal = () => refuse('Unavailable', Rationale.make('Run this from a T3 Code thread or a tmux pane.'))
const environmentRefusal = () => refuse('Unavailable', Rationale.make(
  'The T3 Code environment id is missing at ~/.t3/userdata/environment-id; start from a T3 Code environment.'))

const environmentAt = (env: Readonly<Record<string, string | undefined>>): string | undefined => {
  try {
    return readFileSync(join(env.T3CODE_HOME ?? join(env.HOME ?? homedir(), '.t3'), 'userdata', 'environment-id'), 'utf8').trim()
  } catch {
    return undefined
  }
}

// The runner this command's own process runs in. The environment is read here once at start and
// recorded in a Thread; no runner fact is stored on the project. T3 Code wins because its thread
// may also carry a tmux pane.
export const currentRunner = (
  env?: Readonly<Record<string, string | undefined>>,
): Effect.Effect<Of<typeof Runner>, Refusal> => Effect.gen(function* () {
  const service = yield* Effect.serviceOption(Env)
  const provided = env ?? { ...process.env, ...(Option.isSome(service) ? service.value.vars : {}) }
  const thread = provided.T3CODE_THREAD_ID
  if (thread !== undefined) {
    if (!Schema.is(Address.Thread)(thread)) return yield* Effect.fail(runnerRefusal())
    const environment = environmentAt(provided)
    if (environment === undefined || !Schema.is(Address.Environment)(environment))
      return yield* Effect.fail(environmentRefusal())
    return { _tag: 'Thread', thread, environment } as const
  }
  const pane = provided.TMUX_PANE
  if (pane === undefined || !Schema.is(Address.Pane)(pane)) return yield* Effect.fail(runnerRefusal())
  return { _tag: 'Pane', id: pane } as const
})

export const projectLock = (directory: string) => Effect.mapError(activationLock(directory), () =>
  refuse('Unavailable', Rationale.make('The project lock could not be acquired.')))

export const digest = (text: string) => LaunchVerifier.make(createHash('sha256').update(text).digest('hex'))
const ProviderSessionUuid = Schema.String.check(Schema.isPattern(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu))
  .pipe(Schema.brand('ProviderSessionUuid'))
// Stable provider UUID for a project session, including after recovery.
export const providerSessionUuid = (key: string) => {
  if (Schema.is(ProviderSessionUuid)(key)) return key
  const h = createHash('sha1').update(key).digest('hex')
  const variant = ((Number.parseInt(h[16] ?? '0', 16) & 0x3) | 0x8).toString(16)
  const tail = `${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`
  return ProviderSessionUuid.make(`${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${tail}`)
}

// The launcher substitutes `{session}` from the 32-hex suffix of the journal key. Readers
// must hash exactly that string; `providerSessionUuid(session:<hex>)` is a different UUID.
export const providerSessionLaunchUuid = (key: string) => {
  const suffix = key.startsWith('session:') ? key.slice('session:'.length) : key
  return providerSessionUuid(suffix)
}
export type { GuidanceAppend, GuidanceRow, GuidanceStore } from '../../src/store/guidance.ts'
