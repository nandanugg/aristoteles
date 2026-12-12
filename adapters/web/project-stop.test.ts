import { expect, test } from 'bun:test'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { Address, ReadPosition, StaffSessionKey, staffedIn } from '../../core/schema/project.ts'
import { digest } from '../../core/services/project.ts'
import { open, session, startSession, startTestServer, TEST_PROJECT, withJournal } from '../../src/store/project.probe.ts'
import { initialStaffing, sharedStaffing } from '../../src/store/staff-session.probe.ts'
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

const runStopHook = (dir: string, timeout?: number) => {
  const settings = JSON.parse(stopHookSettings()) as StopSettings
  return Bun.spawnSync(['sh', '-c', settings.hooks.Stop[0]!.hooks[0]!.command], {
    env: { ...process.env, ARISTOTELES_SESSION: session.key, WORK_DIR: dir },
    timeout,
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

const waitForMissing = async (file: string) => {
  for (let index = 0; index < 100; index++) {
    if (!existsSync(file)) return true
    await Bun.sleep(25)
  }
  return false
}

// The Stop hook writes its run beside the project; the page's watcher folds that file into the
// session's own observation line. One paused session, one Session event, no parallel record.
test('the Claude stop hook file is the session Paused observation', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  await seedWork(path)
  ownerUnderGit(dir)
  const run = session.key.slice('session:'.length)
  expect(tmux(dir, 'new-session', '-d', '-s', 'boot-' + run, 'sleep 60').exitCode).toBe(0)
  const server = await startTestServer(path, {}, 0)
  try {
    const before = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    const hook = runStopHook(dir)
    expect(hook.exitCode).toBe(0)
    expect(existsSync(join(stoppedDirectory(dir, TEST_PROJECT), run))).toBe(true)
    expect(await waitForSession(server, session.key, 'Paused')).toBe(true)

    const appended = await appendedAfter(path, before.read)
    expect(appended).toHaveLength(1)
    expect(appended[0]).toMatchObject({
      line: 'Session', key: session.key, from: 'Live', move: 'next', input: { observed: { _tag: 'Paused', usage: { _tag: 'NotReported' } } },
    })
  } finally {
    server.stop()
    tmux(dir, 'kill-server')
  }
}))

// The hook file holds the pause only while the agent is idle. Output after the hook clears it,
// and the page's ordinary liveness observation takes the same session back to Live.
test('window output after the stop hook releases the session to Live', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  await seedWork(path)
  ownerUnderGit(dir)
  const run = session.key.slice('session:'.length)
  expect(tmux(dir, 'new-session', '-d', '-s', 'boot-' + run, 'cat').exitCode).toBe(0)
  const server = await startTestServer(path, {}, 0)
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
    expect(existsSync(join(stoppedDirectory(dir, TEST_PROJECT), run))).toBe(false)

    const appended = await appendedAfter(path, before.read)
    expect(appended).toHaveLength(2)
    expect(appended[0]).toMatchObject({
      line: 'Session', key: session.key, from: 'Live', move: 'next', input: { observed: { _tag: 'Paused', usage: { _tag: 'NotReported' } } },
    })
    expect(appended[1]).toMatchObject({
      line: 'Session', key: session.key, from: 'Paused', move: 'next', input: { observed: { _tag: 'Live' } },
    })
  } finally {
    server.stop()
    tmux(dir, 'kill-server')
  }
}))

test('a fresh review child run names the session it pauses', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  const area = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    yield* toWorking(journal, promptDirection)
    return projectRunArea(dir, TEST_PROJECT)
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
    const marker = join(stoppedDirectory(dir, TEST_PROJECT), child)
    mkdirSync(dirname(marker), { recursive: true })
    writeFileSync(marker, session.key)

    const paused = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      return yield* watchStopped(dir, TEST_PROJECT, journal, yield* readOpenProject(journal))
    })))
    expect(paused.has(session.key)).toBe(true)
    const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    expect(after.sessions.get(session.key)?._tag).toBe('Paused')
    expect(existsSync(marker)).toBe(true)
  } finally {
    tmux(dir, 'kill-server')
  }
}))

// 4B's producer writes an empty marker; the page reads names only, so the body cannot matter.
test('an empty 4B stop marker pauses its session and stays as evidence', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  await seedWork(path)
  const run = session.key.slice('session:'.length)
  expect(tmux(dir, 'new-session', '-d', '-s', 'boot-' + run, 'sleep 60').exitCode).toBe(0)
  try {
    const marker = join(stoppedDirectory(dir, TEST_PROJECT), run)
    mkdirSync(dirname(marker), { recursive: true })
    writeFileSync(marker, '')
    const paused = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      return yield* watchStopped(dir, TEST_PROJECT, journal, yield* readOpenProject(journal))
    })))
    expect(paused.has(session.key)).toBe(true)
    const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    expect(after.sessions.get(session.key)?._tag).toBe('Paused')
    // The marker is evidence beside the journal, not a state to consume.
    expect(existsSync(marker)).toBe(true)
  } finally {
    tmux(dir, 'kill-server')
  }
}))

// A review child names the session it belongs to; another live staff session keeps working.
test('a stopped child pauses its own session and leaves another staff session live', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  const other = StaffSessionKey.make('session:' + '2'.repeat(32))
  const area = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const staffed = [...initialStaffing().staff.keys()]
    const firstStaff = staffed[0]!
    const secondStaff = staffed[1]!
    const first = yield* startSession(journal, project, {
      key: session.key, staff: firstStaff, address: { _tag: 'Pane', id: Address.Pane.make('%2') },
      staffedIn: staffedIn(project),
    })
    yield* startSession(journal, first.state, {
      key: other, staff: secondStaff, address: { _tag: 'Pane', id: Address.Pane.make('%3') },
      staffedIn: staffedIn(first.state),
    })
    return projectRunArea(dir, TEST_PROJECT)
  })))
  for (const key of [session.key, other])
    expect(tmux(dir, 'new-session', '-d', '-s', 'boot-' + key.slice('session:'.length), 'sleep 60').exitCode).toBe(0)
  try {
    const child = 'a'.repeat(32)
    const runs = join(dir, area)
    mkdirSync(runs, { recursive: true })
    writeFileSync(join(runs, child + '.json'), JSON.stringify({
      _tag: 'Staff', session: { _tag: 'Session', key: session.key }, verifier: digest('token'), proof: digest('proof'),
    }))
    const marker = join(stoppedDirectory(dir, TEST_PROJECT), child)
    mkdirSync(dirname(marker), { recursive: true })
    writeFileSync(marker, '')
    const before = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    const paused = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      return yield* watchStopped(dir, TEST_PROJECT, journal, yield* readOpenProject(journal))
    })))
    expect([...paused]).toEqual([session.key])
    const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    expect(after.sessions.get(session.key)?._tag).toBe('Paused')
    expect(after.sessions.get(other)?._tag).toBe('Live')
    expect(after.sessions.get(other)?.changedIn).toBe(before.sessions.get(other)?.changedIn)
  } finally {
    tmux(dir, 'kill-server')
  }
}))

// A dead pane is the ordinary observation's End; the stop marker is removed, not folded into a
// Paused line first.
test('an ended session removes its stop marker without a Paused observation', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  await seedWork(path)
  ownerUnderGit(dir)
  const run = session.key.slice('session:'.length)
  expect(tmux(dir, 'new-session', '-d', '-s', 'boot-' + run, 'sleep 60').exitCode).toBe(0)
  const server = await startTestServer(path, {}, 0)
  try {
    expect(await waitForSession(server, session.key, 'Live')).toBe(true)
    const before = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    expect(tmux(dir, 'kill-session', '-t', 'boot-' + run).exitCode).toBe(0)
    expect(await waitForSession(server, session.key, 'Ended')).toBe(true)
    const marker = join(stoppedDirectory(dir, TEST_PROJECT), run)
    mkdirSync(dirname(marker), { recursive: true })
    writeFileSync(marker, '')
    expect(await waitForMissing(marker)).toBe(true)

    const appended = await appendedAfter(path, before.read)
    const sessionEvents = appended.filter((event) => event.line === 'Session' && event.key === session.key)
    expect(sessionEvents).toHaveLength(1)
    expect(sessionEvents[0]).toMatchObject({ from: 'Live', move: 'next', input: { observed: { _tag: 'Ended' } } })
    expect(JSON.stringify(sessionEvents)).not.toContain('Paused')
  } finally {
    server.stop()
    tmux(dir, 'kill-server')
  }
}))

// W9-7: the reader applies the writer's directory rule. A file where the marker directory
// belongs is not a crash, and the ordinary observation still ends a dead pane.
test('a file at the stopped path does not stop the watcher', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  await seedWork(path)
  ownerUnderGit(dir)
  const run = session.key.slice('session:'.length)
  expect(tmux(dir, 'new-session', '-d', '-s', 'boot-' + run, 'sleep 60').exitCode).toBe(0)
  const hooks = join(dir, '.work', 'hooks')
  mkdirSync(hooks, { recursive: true })
  const file = join(hooks, 'stopped')
  writeFileSync(file, 'not a directory\n')
  try {
    const paused = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      return yield* watchStopped(dir, TEST_PROJECT, journal, yield* readOpenProject(journal))
    })))
    expect(paused.size).toBe(0)
    const server = await startTestServer(path, {}, 0)
    try {
      expect(await waitForSession(server, session.key, 'Live')).toBe(true)
      expect(tmux(dir, 'kill-session', '-t', 'boot-' + run).exitCode).toBe(0)
      expect(await waitForSession(server, session.key, 'Ended')).toBe(true)
      expect(readFileSync(file, 'utf8')).toBe('not a directory\n')
    } finally {
      server.stop()
    }
  } finally {
    tmux(dir, 'kill-server')
  }
}))

// W9-8: a symlinked stopped directory is not followed. An outside marker can neither pause the
// session nor be deleted through the link when the session ends.
test('a symlinked stopped directory is neither read nor deleted through', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  await seedWork(path)
  ownerUnderGit(dir)
  const run = session.key.slice('session:'.length)
  expect(tmux(dir, 'new-session', '-d', '-s', 'boot-' + run, 'sleep 60').exitCode).toBe(0)
  const outside = mkdtempSync(join(tmpdir(), 'stop-outside-'))
  const outsideMarker = join(outside, run)
  writeFileSync(outsideMarker, '')
  const hooks = join(dir, '.work', 'hooks')
  mkdirSync(hooks, { recursive: true })
  symlinkSync(outside, join(hooks, 'stopped'))
  const server = await startTestServer(path, {}, 0)
  try {
    expect(await waitForSession(server, session.key, 'Live')).toBe(true)
    await Bun.sleep(600)
    expect(await sessionState(server, session.key)).toBe('Live')
    expect(existsSync(outsideMarker)).toBe(true)

    expect(tmux(dir, 'kill-session', '-t', 'boot-' + run).exitCode).toBe(0)
    expect(await waitForSession(server, session.key, 'Ended')).toBe(true)
    await Bun.sleep(600)
    expect(existsSync(outsideMarker)).toBe(true)
  } finally {
    server.stop()
    tmux(dir, 'kill-server')
    rmSync(outside, { recursive: true, force: true })
  }
}))

// W9-9: a directory or symlink named like a run is not the writer's marker; the reader ignores
// it and leaves it in place.
test('directory and symlink markers are not folded to Paused', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  await seedWork(path)
  const run = session.key.slice('session:'.length)
  expect(tmux(dir, 'new-session', '-d', '-s', 'boot-' + run, 'sleep 60').exitCode).toBe(0)
  const area = stoppedDirectory(dir, TEST_PROJECT)
  mkdirSync(area, { recursive: true })
  const read = () => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const paused = yield* watchStopped(dir, TEST_PROJECT, journal, yield* readOpenProject(journal))
    const project = yield* readOpenProject(journal)
    return { paused, project }
  })))
  try {
    mkdirSync(join(area, run))
    const directory = await read()
    expect(directory.paused.size).toBe(0)
    expect(directory.project.sessions.get(session.key)?._tag).toBe('Live')
    expect(lstatSync(join(area, run)).isDirectory()).toBe(true)

    rmSync(join(area, run), { recursive: true, force: true })
    const link = join(dir, 'outside-link')
    writeFileSync(link, 'keep')
    symlinkSync(link, join(area, run))
    const linked = await read()
    expect(linked.paused.size).toBe(0)
    expect(linked.project.sessions.get(session.key)?._tag).toBe('Live')
    expect(readFileSync(link, 'utf8')).toBe('keep')
    expect(lstatSync(join(area, run)).isSymbolicLink()).toBe(true)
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
  // The automatic writer calls the one hardened command instead of a second shell write.
  const command = settings.hooks.Stop[0]!.hooks[0]!.command
  expect(command).toContain('hook stopped')
  expect(command).toContain('--noguide')
  expect(command).toContain(join('bin', 'work.js'))
  expect(command).not.toContain('printf')
})

// N1: the writer that runs on every Stop gets the same refusal as the manual command.
test('the automatic stop hook keeps its marker inside the project', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  const outside = mkdtempSync(join(tmpdir(), 'stop-hook-out-'))
  try {
    const hooks = join(dir, '.work', 'hooks')
    mkdirSync(hooks, { recursive: true })
    symlinkSync(outside, join(hooks, 'stopped'))
    expect(runStopHook(dir).exitCode).toBe(0)
    expect(readdirSync(outside)).toEqual([])

    rmSync(join(hooks, 'stopped'), { force: true })
    writeFileSync(join(hooks, 'stopped'), 'not a directory\n')
    expect(runStopHook(dir).exitCode).toBe(0)
    expect(readFileSync(join(hooks, 'stopped'), 'utf8')).toBe('not a directory\n')
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
}))

test('the automatic stop hook refuses a marker symlink, a directory and a FIFO', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  const outside = mkdtempSync(join(tmpdir(), 'stop-hook-out-'))
  const run = session.key.slice('session:'.length)
  const area = stoppedDirectory(dir, TEST_PROJECT)
  mkdirSync(area, { recursive: true })
  const marker = join(area, run)
  try {
    const link = join(outside, 'keep')
    writeFileSync(link, 'keep')
    symlinkSync(link, marker)
    expect(runStopHook(dir).exitCode).toBe(0)
    expect(readFileSync(link, 'utf8')).toBe('keep')

    rmSync(marker, { force: true })
    mkdirSync(marker)
    expect(runStopHook(dir).exitCode).toBe(0)
    expect(statSync(marker).isDirectory()).toBe(true)

    rmSync(marker, { recursive: true, force: true })
    expect(Bun.spawnSync(['mkfifo', marker]).exitCode).toBe(0)
    // The hardened command inspects the marker without opening it; a FIFO would block a writer.
    expect(runStopHook(dir, 5000).exitCode).toBe(0)
    expect(statSync(marker).isFIFO()).toBe(true)
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
}))

test('the automatic stop hook writes one empty, private marker and repeats quietly', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  await seedWork(path)
  const run = session.key.slice('session:'.length)
  const marker = join(stoppedDirectory(dir, TEST_PROJECT), run)
  expect(runStopHook(dir).exitCode).toBe(0)
  expect(existsSync(marker)).toBe(true)
  expect(readFileSync(marker, 'utf8')).toBe('')
  const first = statSync(marker)
  expect(first.mode & 0o077).toBe(0)
  expect(runStopHook(dir).exitCode).toBe(0)
  const again = statSync(marker)
  expect(again.size).toBe(first.size)
  expect(again.mtimeMs).toBe(first.mtimeMs)
}))
