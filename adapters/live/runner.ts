// The runner seam: one project runs every session on one transport, chosen by the host
// session's address tag and never stored as a second fact. There is one record keyed by the
// engine's Runner tags, so a new tag fails to compile until its code exists.
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Address, LaunchText, Name, StaffSessionKey, type Of, type Runner, type Staff } from '../../core/schema/project.ts'
import { LaunchNonce, ProjectCredential } from '../../core/services/project.ts'
import { bootstrapPane, observeBootstrap, spawnProjectRun, stopBootstrap } from './bootstrap.ts'
import { resolveT3, t3Ended, t3Settled, t3ThreadShow, t3ThreadStart, t3UsageLimited, t3ThreadId } from './t3-contract.ts'

const suffix = (key: string) => key.startsWith('session:') ? key.slice('session:'.length) : key

// A per-run private file under the project's run area. It carries the same environment the
// tmux launch passes in its `-e` flags, for this one thread only: chmod 600 and named in the
// thread's first prompt. Never the T3 Code server's own environment.
const launchFile = (area: URL, key: string) => join(fileURLToPath(area), suffix(key) + '.launch.json')
const stopFile = (area: URL, key: string) => join(fileURLToPath(area), suffix(key) + '.stop.json')
const writePrivate = (path: string, value: unknown) => {
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 })
  chmodSync(path, 0o600)
}
const readPrivate = (path: string): unknown => {
  try {
    const found = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return typeof found === 'object' && found !== null && !Array.isArray(found) ? found : null
  } catch {
    return null
  }
}
const threadOf = (value: unknown, runner: Extract<Runner, { _tag: 'Thread' }>): Runner | null => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const threadId = t3ThreadId((value as { readonly threadId?: unknown }).threadId)
  return threadId === undefined
    ? null : { _tag: 'Thread', thread: Address.Thread.make(threadId), environment: runner.environment }
}
const t3Launch = (
  runner: Extract<Runner, { _tag: 'Thread' }>,
  area: URL, dir: URL, db: URL | undefined, key: Of<typeof Name>,
  input: Readonly<{
    staff: Staff
    prompt: Of<typeof LaunchText>
    token: Of<typeof ProjectCredential>
    session: Of<typeof StaffSessionKey>
    nonce: Of<typeof LaunchNonce> | undefined
    project: URL
  }>,
): Runner => {
  const binary = resolveT3()
  if (binary === undefined) throw new Error(
    'The t3 CLI was not found under ~/.t3/runtime or on PATH. Install T3 Code or run this from its server.')
  const path = launchFile(area, key)
  writePrivate(path, {
    ARISTOTELES_TOKEN: input.token,
    ARISTOTELES_SESSION: input.session,
    WORK_DIR: fileURLToPath(dir),
    ...(db === undefined ? {} : { ARISTOTELES_DB: fileURLToPath(db) }),
    ...(input.nonce === undefined ? {} : { ARISTOTELES_LAUNCH_NONCE: input.nonce }),
  })
  try {
    const launched = t3ThreadStart(binary, fileURLToPath(dir),
      `${input.prompt} Read ${path} for ARISTOTELES_TOKEN and use it with every work command.`)
    writePrivate(path, {
      ARISTOTELES_TOKEN: input.token,
      ARISTOTELES_SESSION: input.session,
      WORK_DIR: fileURLToPath(dir),
      threadId: launched.threadId,
      ...(db === undefined ? {} : { ARISTOTELES_DB: fileURLToPath(db) }),
      ...(input.nonce === undefined ? {} : { ARISTOTELES_LAUNCH_NONCE: input.nonce }),
    })
    return { _tag: 'Thread', thread: launched.threadId, environment: runner.environment }
  } catch (error) {
    rmSync(path, { force: true })
    throw error
  }
}

// The one record. Its values take their own Runner variant and return the four per-runner
// jobs; the shapes are inline because the engine already names every input and output.
export const runners: {
  [K in Runner['_tag']]: (
    r: Extract<Runner, { _tag: K }>,
    context: Readonly<{ dir: URL; db: URL | undefined; area: URL }>,
  ) => Readonly<{
    address: (key: Of<typeof Name>) => Runner | null
    spawn: (input: Readonly<{
      key: Of<typeof Name>
      staff: Staff
      prompt: Of<typeof LaunchText>
      token: Of<typeof ProjectCredential>
      session: Of<typeof StaffSessionKey>
      nonce: Of<typeof LaunchNonce> | undefined
      project: URL
    }>) => Runner | null
    observe: (key: Of<typeof Name>, address: Runner | null) => 'Running' | 'Unknown' | 'Paused' | 'Ended'
    stop: (key: Of<typeof Name>, address: Runner | null) => void
    cleanup: (key: Of<typeof Name>) => void
  }>
} = {
  Pane: (_r, context) => ({
    address: (key) => {
      const pane = bootstrapPane(fileURLToPath(context.dir), suffix(key))
      return pane === null ? null : { _tag: 'Pane', id: Address.Pane.make(pane.pane) }
    },
    spawn: (input) => {
      spawnProjectRun(fileURLToPath(context.dir), suffix(input.key), context.db === undefined ? undefined : fileURLToPath(context.db), input.staff, input.token, input.prompt,
        input.nonce)
      return null
    },
    observe: (key) => {
      const observed = observeBootstrap(fileURLToPath(context.dir), suffix(key))
      return observed === 'live' ? 'Running' : observed === 'ended' ? 'Ended' : 'Unknown'
    },
    stop: (key) => {
      if (observeBootstrap(fileURLToPath(context.dir), suffix(key)) !== 'ended') {
        stopBootstrap(fileURLToPath(context.dir), suffix(key))
        if (observeBootstrap(fileURLToPath(context.dir), suffix(key)) !== 'ended')
          throw new Error('Could not confirm session retirement')
      }
    },
    cleanup: () => {},
  }),
  Thread: (r, context) => {
    const stored = (key: Of<typeof Name>): Runner | null => threadOf(readPrivate(launchFile(context.area, key)), r)
    const threadId = (key: Of<typeof Name>, address: Runner | null): Of<typeof Address.Thread> | null => {
      const found = address?._tag === 'Thread' ? address : stored(key)
      return found?._tag === 'Thread' ? found.thread : null
    }
    const stopRequested = (key: Of<typeof Name>) => existsSync(stopFile(context.area, key))
    return {
      address: stored,
      spawn: (input) => t3Launch(r, context.area, context.dir, context.db, input.key, input),
      observe: (key, address) => {
        const id = threadId(key, address)
        if (id === null) return 'Unknown'
        const binary = resolveT3()
        if (binary === undefined) return 'Unknown'
        const shown = t3ThreadShow(binary, fileURLToPath(context.dir), id)
        if (shown === null) return 'Unknown'
        if (t3UsageLimited(shown.error)) return 'Paused'
        if (!t3Settled(shown.thread)) return 'Running'
        return t3Ended(shown.thread) || stopRequested(key) ? 'Ended' : 'Running'
      },
      // There is no non-interactive interrupt. The ask is the existing Working.stop flow;
      // this records that an end was requested so a later settled observation ends the session.
      stop: (key) => writePrivate(stopFile(context.area, key), { requested: true }),
      cleanup: (key) => {
        rmSync(launchFile(context.area, key), { force: true })
        rmSync(stopFile(context.area, key), { force: true })
      },
    }
  },
}

export const runnerFor = (
  runner: Runner,
  context: Readonly<{ dir: URL; db: URL | undefined; area: URL }>,
) => runners[runner._tag](runner as never, context)
