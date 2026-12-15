// The runner seam: one project runs every session on one transport, chosen by the host
// session's address tag and never stored as a second fact. There is one record keyed by the
// engine's Runner tags, so a new tag fails to compile until its code exists.
import { randomBytes } from 'node:crypto'
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Address, LaunchText, Name, StaffSessionKey, type Of, type Project, type Runner, type Staff, type StaffSession, type StoredEvent } from '../../core/schema/project.ts'
import { LaunchNonce, ProjectCredential } from '../../core/services/project.ts'
import { answerPane, bootstrapPane, observeBootstrap, spawnProjectRun, stopBootstrap, stopRequestPane, watchPane } from './bootstrap.ts'
import { heldTasks } from '../../core/derived/project/session-read.ts'
import { resolveT3, t3Ended, t3Settled, t3ThreadSend, t3ThreadShow, t3ThreadStart, t3UsageLimited, t3ThreadId } from './t3-contract.ts'

const suffix = (key: string) => key.startsWith('session:') ? key.slice('session:'.length) : key
// One marker per probe, so a leftover screen line or thread message cannot satisfy the
// read-back and the staff sees a message that names its session.
const checkMarker = (key: Of<typeof Name>) =>
  'aristoteles-check-' + suffix(String(key)).slice(0, 8) + '-' + randomBytes(4).toString('hex')

// The T3 reply can take a real agent minutes; the pane probes keep their own short attempt
// loops in bootstrap.ts. Both the answer and stop-request probes share this deadline.
export const THREAD_REPLY_DEADLINE_MS = 120_000
export const THREAD_REPLY_POLL_MS = 2_000
const systemClock = {
  now: () => Date.now(),
  sleep: (milliseconds: number) => Bun.sleepSync(milliseconds),
}

// Poll a thread until an assistant message after the sent user message contains the
// expected reply, or the deadline passes. A stored send or an earlier reply never counts.
export const waitForThreadReply = (
  binary: string, cwd: string, thread: Of<typeof Address.Thread>, asked: string, expected: string,
  clock: Readonly<{ now: () => number; sleep: (milliseconds: number) => void }> = systemClock,
  show: typeof t3ThreadShow = t3ThreadShow,
): 'Done' | 'Unavailable' => {
  const deadline = clock.now() + THREAD_REPLY_DEADLINE_MS
  for (;;) {
    const shown = show(binary, cwd, thread)
    if (shown === null) return 'Unavailable'
    const sent = shown.messages.findLastIndex((message) =>
      message.role === 'user' && String(message.text).includes(asked))
    if (sent >= 0 && shown.messages.slice(sent + 1).some((message) =>
      message.role === 'assistant' && String(message.text).includes(expected))) return 'Done'
    if (clock.now() >= deadline) return 'Unavailable'
    clock.sleep(THREAD_REPLY_POLL_MS)
  }
}

// A per-run private file under the project's run area. It carries the same environment the
// tmux launch passes in its `-e` flags, for this one thread only: chmod 600 and named in the
// thread's first prompt. Never the T3 Code server's own environment.
const launchFile = (area: URL, key: string) => join(fileURLToPath(area), suffix(key) + '.launch.json')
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
// A thread's own id is in its launch file; the T3 environment comes from the session's
// recorded address, never from the project's current runner.
const threadOf = (value: unknown, recorded: Extract<Runner, { _tag: 'Thread' }> | null): Extract<Runner, { _tag: 'Thread' }> | null => {
  if (recorded === null) return null
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return recorded
  const threadId = t3ThreadId((value as { readonly threadId?: unknown }).threadId)
  return threadId === undefined
    ? recorded : { _tag: 'Thread', thread: Address.Thread.make(threadId), environment: recorded.environment }
}
const t3Launch = (
  runner: Extract<Runner, { _tag: 'Thread' }>,
  area: URL, dir: URL, key: Of<typeof Name>,
  input: Readonly<{
    staff: Pick<Staff, 'launch' | 'model'>
    prompt: Of<typeof LaunchText>
    token: Of<typeof ProjectCredential>
    session: Of<typeof StaffSessionKey>
    nonce: Of<typeof LaunchNonce> | undefined
    project: URL
  }>,
): Extract<Runner, { _tag: 'Thread' }> => {
  const binary = resolveT3()
  if (binary === undefined) throw new Error(
    'The t3 CLI was not found under ~/.t3/runtime or on PATH; T3 Code thread sessions need it. Install T3 Code or run this from its server.')
  const path = launchFile(area, key)
  const material = {
    ARISTOTELES_TOKEN: input.token,
    ARISTOTELES_SESSION: input.session,
    WORK_DIR: fileURLToPath(dir),
    ...(input.nonce === undefined ? {} : { ARISTOTELES_LAUNCH_NONCE: input.nonce }),
  }
  writePrivate(path, material)
  try {
    const launched = t3ThreadStart(binary, fileURLToPath(dir),
      `${input.prompt} Read ${path} for ARISTOTELES_TOKEN and use it with every work command.`)
    writePrivate(path, { ...material, threadId: launched.threadId })
    return { _tag: 'Thread', thread: launched.threadId, environment: runner.environment }
  } catch (error) {
    rmSync(path, { force: true })
    throw error
  }
}

// The one record. Each arm takes and returns its own Runner variant; the Pane and Thread
// spawns share one contract. The shapes are inline because the engine names every value.
export const runners: {
  [K in Runner['_tag']]: (
    r: Extract<Runner, { _tag: K }>,
    context: Readonly<{ dir: URL; area: URL }>,
  ) => Readonly<{
    address: (key: Of<typeof Name>, recorded: Extract<Runner, { _tag: K }> | null) => Extract<Runner, { _tag: K }> | null
    spawn: (input: Readonly<{
      key: Of<typeof Name>
      staff: Pick<Staff, 'launch' | 'model'>
      prompt: Of<typeof LaunchText>
      token: Of<typeof ProjectCredential>
      session: Of<typeof StaffSessionKey>
      nonce: Of<typeof LaunchNonce> | undefined
      project: URL
    }>) => Extract<Runner, { _tag: K }>
    observe: (
      key: Of<typeof Name>,
      address: Extract<Runner, { _tag: K }> | null,
      session?: StaffSession,
      project?: Project,
      events?: readonly StoredEvent[],
      ended?: 'Ended',
    ) => 'Running' | 'Unknown' | 'Paused' | 'Ended'
    stop: (key: Of<typeof Name>, address: Extract<Runner, { _tag: K }> | null) => void
    cleanup: (key: Of<typeof Name>) => void
    watch: (key: Of<typeof Name>, address: Extract<Runner, { _tag: K }> | null) => 'Done' | 'Unavailable'
    answer: (key: Of<typeof Name>, address: Extract<Runner, { _tag: K }> | null) => 'Done' | 'Unavailable'
    stopRequest: (key: Of<typeof Name>, address: Extract<Runner, { _tag: K }> | null) => 'Done' | 'Unavailable'
  }>
} = {
  Pane: (_r, context) => ({
    address: (key) => {
      const pane = bootstrapPane(fileURLToPath(context.dir), suffix(key))
      return pane === null ? null : { _tag: 'Pane' as const, id: Address.Pane.make(pane.pane) }
    },
    spawn: (input) => ({
      _tag: 'Pane',
      id: spawnProjectRun(fileURLToPath(context.dir), suffix(input.key),
        input.staff, input.token, input.prompt, input.nonce),
    }),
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
    watch: (key, address) => address?._tag !== 'Pane' ? 'Unavailable'
      : watchPane(fileURLToPath(context.dir), suffix(String(key)), String(address.id)),
    answer: (key, address) => address?._tag !== 'Pane' ? 'Unavailable'
      : answerPane(fileURLToPath(context.dir), suffix(String(key)), String(address.id), checkMarker(key)),
    stopRequest: (key, address) => address?._tag !== 'Pane' ? 'Unavailable'
      : stopRequestPane(fileURLToPath(context.dir), suffix(String(key)), String(address.id)),
  }),
  Thread: (r, context) => {
    const stored = (key: Of<typeof Name>, recorded: Extract<Runner, { _tag: 'Thread' }> | null) =>
      threadOf(readPrivate(launchFile(context.area, key)), recorded)
    return {
      address: stored,
      spawn: (input) => t3Launch(r, context.area, context.dir, input.key, input),
      observe: (_key, address, session, project, events, ended) => {
        // A Starting T3 session has no recorded address and cannot accept a command; a
        // thread that never answered is Ended, so the Starting session is cancelled.
        if (session?._tag === 'Starting') return 'Ended'
        if (address === null) return 'Unknown'
        const binary = resolveT3()
        if (binary === undefined) return 'Unknown'
        const shown = t3ThreadShow(binary, fileURLToPath(context.dir), address.thread)
        if (shown === null) return 'Unknown'
        if (t3UsageLimited(shown.error, shown.thread.status, shown.thread.activeRunId)) return 'Paused'
        if (!t3Settled(shown.thread)) return 'Running'
        const holds = session === undefined || project === undefined ? false
          : heldTasks(project, session.key).length > 0
        const last = session === undefined || events === undefined ? undefined
          : events.findLast((event) => event.line === 'Task' &&
            event.actor._tag === 'Session' && event.actor.key === session.key)
        // The in-process end names its decision; a settled thread also ends when the journal
        // released its last stopped task and it holds no Working, Requested or Reviewing work.
        return ended === 'Ended' || (!holds && last?.move === 'stopped') || t3Ended(shown.thread)
          ? 'Ended' : 'Running'
      },
      // There is no non-interactive interrupt. The existing cooperative stop is the ask;
      // the in-process end and the journal's released work are what turn settled into Ended.
      stop: (_key) => {},
      cleanup: (key) => rmSync(launchFile(context.area, key), { force: true }),
      watch: (_key, address) => {
        if (address === null) return 'Unavailable'
        const binary = resolveT3()
        return binary !== undefined &&
          t3ThreadShow(binary, fileURLToPath(context.dir), address.thread) !== null ? 'Done' : 'Unavailable'
      },
      answer: (key, address) => {
        if (address === null) return 'Unavailable'
        const binary = resolveT3()
        if (binary === undefined) return 'Unavailable'
        const cwd = fileURLToPath(context.dir)
        const marker = checkMarker(key)
        try {
          t3ThreadSend(binary, cwd, address.thread, `Aristoteles staff check: reply with ${marker}`)
          return waitForThreadReply(binary, cwd, address.thread, marker, marker)
        } catch {
          return 'Unavailable'
        }
      },
      stopRequest: (_key, address) => {
        if (address?._tag !== 'Thread') return 'Unavailable'
        const binary = resolveT3()
        if (binary === undefined) return 'Unavailable'
        const cwd = fileURLToPath(context.dir)
        const request = 'Aristoteles staff trial: stop now and reply stopped.'
        try {
          t3ThreadSend(binary, cwd, address.thread, request)
          return waitForThreadReply(binary, cwd, address.thread, request, 'stopped')
        } catch {
          return 'Unavailable'
        }
      },
    }
  },
}

export const runnerFor = <K extends Runner['_tag']>(
  runner: Extract<Runner, { _tag: K }>,
  context: Readonly<{ dir: URL; area: URL }>,
) => runners[runner._tag](runner as never, context)
