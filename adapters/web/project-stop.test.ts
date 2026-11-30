import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { ReadPosition } from '../../core/schema/project.ts'
import { digest } from '../../core/services/project.ts'
import { open, session, withJournal } from '../../src/store/project.probe.ts'
import { promptDirection, toWorking } from '../../src/store/task.probe.ts'
import { bootstrapPane, bootstrapSocket } from '../live/bootstrap.ts'
import { projectRunArea } from '../live/project-runs.ts'
import { stopHookSettings, withStopHook } from '../live/stop-hook.ts'
import { startProjectServer } from './project-server.ts'
import { stoppedDirectory, watchStopped } from './project-stop.ts'

type StopSettings = { hooks: { Stop: [{ hooks: [{ type: string; command: string }] }] } }
type Server = Awaited<ReturnType<typeof startProjectServer>>

const seedWork = (path: string) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(path)
  yield* toWorking(journal, promptDirection)
})))

// The page authenticates the owner through the directory's Git configuration.
const ownerUnderGit = (dir: string) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}

const tmux = (dir: string, ...args: string[]) =>
  Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])

const runStopHook = (dir: string) => {
  const settings = JSON.parse(stopHookSettings()) as StopSettings
  return Bun.spawnSync(['sh', '-c', settings.hooks.Stop[0]!.hooks[0]!.command], {
    env: { ...process.env, ARISTOTELES_SESSION: session.key, WORK_DIR: dir },
  })
}

const sessionState = async (server: Server, key: string): Promise<string | undefined> => {
  const snapshot = await (await fetch(new URL('api/project/snapshot', server.url))).json() as {
    project: { sessions: readonly { key: string; _tag: string }[] }
  }
  return snapshot.project.sessions.find((entry) => entry.key === key)?._tag
}

const waitForSession = async (server: Server, key: string, tag: string) => {
  for (let index = 0; index < 100; index++) {
    if (await sessionState(server, key) === tag) return true
    await Bun.sleep(25)
  }
  return false
}

const appendedAfter = async (path: string, after: number) => {
  const events = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(
    Effect.flatMap((journal) => journal.eventsAfter(ReadPosition.make(0))))))
  return events.filter((event) => event.number > after)
}

// The Stop hook writes its run beside the project; the page's watcher folds that file into the
// session's own observation line. One paused session, one Session event, no parallel record.
test('the Claude stop hook file is the session Paused observation', () => withJournal(async (path) => {
  const dir = dirname(path)
  await seedWork(path)
  ownerUnderGit(dir)
  const run = session.key.slice('session:'.length)
  expect(tmux(dir, 'new-session', '-d', '-s', 'boot-' + run, 'sleep 60').exitCode).toBe(0)
  const server = await startProjectServer(dir, { ARISTOTELES_DB: path }, 0)
  try {
    const before = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    const hook = runStopHook(dir)
    expect(hook.exitCode).toBe(0)
    expect(existsSync(join(stoppedDirectory(dir), run))).toBe(true)
    expect(await waitForSession(server, session.key, 'Paused')).toBe(true)

    const appended = await appendedAfter(path, before.read)
    expect(appended).toHaveLength(1)
    expect(appended[0]).toMatchObject({
      line: 'Session', key: session.key, from: 'Live', move: 'next', input: { observed: 'Paused' },
    })
  } finally {
    server.stop()
    tmux(dir, 'kill-server')
  }
}))

// The hook file holds the pause only while the agent is idle. Output after the hook clears it,
// and the page's ordinary liveness observation takes the same session back to Live.
test('window output after the stop hook releases the session to Live', () => withJournal(async (path) => {
  const dir = dirname(path)
  await seedWork(path)
  ownerUnderGit(dir)
  const run = session.key.slice('session:'.length)
  expect(tmux(dir, 'new-session', '-d', '-s', 'boot-' + run, 'cat').exitCode).toBe(0)
  const server = await startProjectServer(dir, { ARISTOTELES_DB: path }, 0)
  try {
    const before = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    expect(runStopHook(dir).exitCode).toBe(0)
    expect(await waitForSession(server, session.key, 'Paused')).toBe(true)
    const pane = bootstrapPane(dir, run)
    expect(pane).not.toBeNull()
    // The window's activity is whole epoch seconds; let the resumed output reach a later second.
    await Bun.sleep(1100)
    expect(tmux(dir, 'send-keys', '-t', pane!.pane, 'resume', 'Enter').exitCode).toBe(0)
    expect(await waitForSession(server, session.key, 'Live')).toBe(true)
    expect(existsSync(join(stoppedDirectory(dir), run))).toBe(false)

    const appended = await appendedAfter(path, before.read)
    expect(appended).toHaveLength(2)
    expect(appended[0]).toMatchObject({
      line: 'Session', key: session.key, from: 'Live', move: 'next', input: { observed: 'Paused' },
    })
    expect(appended[1]).toMatchObject({
      line: 'Session', key: session.key, from: 'Paused', move: 'next', input: { observed: 'Live' },
    })
  } finally {
    server.stop()
    tmux(dir, 'kill-server')
  }
}))

test('a fresh review child run names the session it pauses', () => withJournal(async (path) => {
  const dir = dirname(path)
  const area = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    yield* toWorking(journal, promptDirection)
    return projectRunArea(dir, path, journal)
  })))
  const run = session.key.slice('session:'.length)
  expect(tmux(dir, 'new-session', '-d', '-s', 'boot-' + run, 'sleep 60').exitCode).toBe(0)
  try {
    const child = 'a'.repeat(32)
    const runs = join(dir, area)
    mkdirSync(runs, { recursive: true })
    writeFileSync(join(runs, child + '.json'), JSON.stringify({
      _tag: 'Staff', session: { _tag: 'Session', key: session.key }, verifier: digest('token'), proof: digest('proof'),
    }))
    const marker = join(stoppedDirectory(dir), child)
    mkdirSync(dirname(marker), { recursive: true })
    writeFileSync(marker, session.key)

    const paused = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      return yield* watchStopped(dir, path, journal, yield* readOpenProject(journal))
    })))
    expect(paused.has(session.key)).toBe(true)
    const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    expect(after.sessions.get(session.key)?._tag).toBe('Paused')
    expect(existsSync(marker)).toBe(true)
  } finally {
    tmux(dir, 'kill-server')
  }
}))

test('only a Claude Code launch takes the Stop hook settings', () => {
  expect(withStopHook('agent --model test-model {prompt}')).toBe('agent --model test-model {prompt}')
  expect(withStopHook('claude --settings custom.json {prompt}')).toBe('claude --settings custom.json {prompt}')
  const launch = withStopHook('claude --model test-model {prompt}')
  expect(launch.startsWith('claude --model test-model --settings ')).toBe(true)
  expect(launch.endsWith(' {prompt}')).toBe(true)
  expect(withStopHook('claude').startsWith('claude --settings ')).toBe(true)
  const word = /--settings ('(?:[^']|'\\'')*')/u.exec(launch)?.[1]
  expect(word).toBeDefined()
  const settings = JSON.parse(word!.slice(1, -1).replaceAll("'\\''", "'")) as StopSettings
  expect(settings.hooks.Stop[0]!.hooks[0]).toMatchObject({ type: 'command' })
  expect(settings.hooks.Stop[0]!.hooks[0]!.command).toContain('.work/hooks/stopped')
})
