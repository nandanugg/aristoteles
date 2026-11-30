import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Effect } from 'effect'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { ReadPosition } from '../../core/schema/project.ts'
import { dbPath, digest } from '../../core/services/project.ts'
import { open, session, withJournal } from '../../src/store/project.probe.ts'
import { promptDirection, toWorking } from '../../src/store/task.probe.ts'
import { bootstrapSocket } from '../live/bootstrap.ts'
import { stopHookSettings, withStopHook } from '../live/stop-hook.ts'
import { startProjectServer } from './project-server.ts'
import { stoppedDirectory, watchStopped } from './project-stop.ts'

type StopSettings = { hooks: { Stop: [{ hooks: [{ type: string; command: string }] }] } }

// The Stop hook writes its run beside the project; the page's watcher folds that file into the
// session's own observation line. One paused session, one Session event, no parallel record.
test('the Claude stop hook file is the session Paused observation', () => withJournal(async (path) => {
  const dir = dirname(path)
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    yield* toWorking(journal, promptDirection)
  })))
  // The page authenticates the owner through the directory's Git configuration.
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  const run = session.key.slice('session:'.length)
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  expect(mux('new-session', '-d', '-s', 'boot-' + run, 'sleep 60').exitCode).toBe(0)
  const server = await startProjectServer(dir, { ARISTOTELES_DB: path }, 0)
  try {
    const before = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    const settings = JSON.parse(stopHookSettings()) as StopSettings
    const hook = Bun.spawnSync(['sh', '-c', settings.hooks.Stop[0]!.hooks[0]!.command], {
      env: { ...process.env, ARISTOTELES_SESSION: session.key, WORK_DIR: dir },
    })
    expect(hook.exitCode).toBe(0)
    expect(existsSync(join(stoppedDirectory(dir), run))).toBe(true)

    let paused = false
    for (let index = 0; index < 100 && !paused; index++) {
      const snapshot = await (await fetch(new URL('api/project/snapshot', server.url))).json() as {
        project: { sessions: readonly { key: string; _tag: string }[] }
      }
      paused = snapshot.project.sessions.find((entry) => entry.key === session.key)?._tag === 'Paused'
      if (!paused) await Bun.sleep(25)
    }
    expect(paused).toBe(true)

    const events = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(
      Effect.flatMap((journal) => journal.eventsAfter(ReadPosition.make(0))))))
    const appended = events.filter((event) => event.number > before.read)
    expect(appended).toHaveLength(1)
    expect(appended[0]).toMatchObject({
      line: 'Session', key: session.key, from: 'Live', move: 'next', input: { observed: 'Paused' },
    })
  } finally {
    server.stop()
    mux('kill-server')
  }
}))

test('a fresh review child run names the session it pauses', () => withJournal(async (path) => {
  const dir = dirname(path)
  const { directory } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    yield* toWorking(journal, promptDirection)
    return { directory: journal.directory.href }
  })))
  const run = session.key.slice('session:'.length)
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  expect(mux('new-session', '-d', '-s', 'boot-' + run, 'sleep 60').exitCode).toBe(0)
  try {
    const child = 'a'.repeat(32)
    const area = join(dir, '.work', 'project-runs', digest(
      directory + '\0' + resolve(dir, dbPath({ ARISTOTELES_DB: path })),
    ))
    mkdirSync(area, { recursive: true })
    writeFileSync(join(area, child + '.json'), JSON.stringify({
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
    mux('kill-server')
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
