import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Effect, Schema } from 'effect'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { Direction, ReadPosition } from '../../core/schema/project.ts'
import { digest } from '../../core/services/project.ts'
import { open, session, withJournal } from '../../src/store/project.probe.ts'
import { promptDirection, taskKey, toWorking } from '../../src/store/task.probe.ts'
import { bootstrapSocket } from '../live/bootstrap.ts'
import { startProjectServer } from './project-server.ts'

const work = resolve(import.meta.dir, '../../bin/work.js')

const withCommand = (text: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [standard.rules[0]!, {
      ...standard.rules[0]!, name: 'Command check', text: 'The command passes.',
      verification: { _tag: 'Command', text },
    }],
  })),
})
// The run record the live adapter reads: the token a staff session holds.
const runRecord = (dir: string, path: string, token: string, directory: string) => {
  const runKey = session.key.slice('session:'.length)
  const area = join(dir, '.work', 'project-runs', digest(directory + '\0' + path))
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, runKey + '.json'), JSON.stringify({
    _tag: 'Staff', session: { _tag: 'Session', key: session.key }, verifier: digest(token), proof: digest('test'),
  }))
  return runKey
}
type Phase = { _tag: string; outcomes?: readonly { _tag: string; evidence?: { stdout?: string } }[] }
const servedPhase = async (server: Awaited<ReturnType<typeof startProjectServer>>): Promise<Phase | undefined> => {
  const snapshot: { project: { tasks: readonly { key: string; phase: Phase }[] } } =
    await (await fetch(new URL('api/project/snapshot', server.url))).json()
  return snapshot.project.tasks.find((entry) => entry.key === taskKey)?.phase
}
const waitForPhase = async (server: Awaited<ReturnType<typeof startProjectServer>>, tag: string) => {
  for (let index = 0; index < 300; index++) {
    const phase = await servedPhase(server)
    if (phase?._tag === tag) return phase
    await Bun.sleep(20)
  }
  throw new Error('The task did not reach ' + tag)
}
const reportFile = (dir: string) =>
  writeFileSync(join(dir, 'report.yaml'),
    "attempt: 1\nsummary: Result\nfiles:\n  - path: artifact\n    image:\n      _tag: Present\n      contents: '7'\n    changed:\n      - first: 1\n        last: 1\n")

// Finding 2/C9: the observation shell has a lifetime of its own. Kill the installed CLI runner
// with SIGKILL while its shell waits on a file gate, keep the gate and start the shipped page.
// The old observation group must be ended before its guard is reused: the page's rerun never
// overlaps it, and exactly one result is appended.
test('a killed runner never leaves a second live observation beside the page\'s rerun', () => withJournal(async (path) => {
  const dir = dirname(path)
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  writeFileSync(join(dir, 'artifact'), '7')
  writeFileSync(join(dir, 'hold'), '')
  const { read, directory } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal, withCommand(
      "printf '%s\\n' \"$$\" >> runs; while [ -f hold ]; do sleep 0.02; done; printf 3"))
    return { read: working.state.read, directory: journal.directory.href }
  })))
  reportFile(dir)
  const token = 'run.' + session.key.slice('session:'.length) + '.' + '7'.repeat(64)
  const runKey = runRecord(dir, path, token, directory)
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  expect(mux('new-session', '-d', '-s', 'boot-' + runKey, 'sleep 60').exitCode).toBe(0)
  const runs = join(dir, 'runs')
  const pids = () => existsSync(runs) ? readFileSync(runs, 'utf8').trim().split('\n').map(Number) : []
  const alive = (id: number) => {
    try {
      const stat = readFileSync('/proc/' + id + '/stat', 'utf8')
      return !stat.slice(stat.lastIndexOf(')') + 2).trim().startsWith('Z')
    } catch { return false }
  }
  const runner = Bun.spawn([process.execPath, work, 'report', token, taskKey, '--on=' + read,
    '--file=report.yaml', '--noguide'], {
    cwd: dir, env: { ...process.env, WORK_DIR: dir, ARISTOTELES_DB: path }, stdout: 'pipe', stderr: 'pipe',
  })
  try {
    for (let index = 0; index < 400 && pids().length < 1; index++) await Bun.sleep(20)
    expect(pids()).toHaveLength(1)
    const killed = pids()[0]!
    expect(alive(killed)).toBe(true)
    runner.kill('SIGKILL')
    await runner.exited
    const server = await startProjectServer(dir, { ARISTOTELES_DB: path }, 0)
    try {
      // The page's poll reruns the lost reply, but only after the killed runner's whole
      // observation group has ended: never two live observations at once.
      let overlapped = false
      for (let index = 0; index < 400 && pids().length < 2; index++) {
        const seen = pids()
        if (seen.filter(alive).length > 1) overlapped = true
        await Bun.sleep(20)
      }
      const seen = pids()
      expect(overlapped).toBe(false)
      expect(seen).toHaveLength(2)
      expect(new Set(seen).size).toBe(2)
      expect(alive(killed)).toBe(false)
      expect(seen.filter(alive)).toHaveLength(1)
      expect((await servedPhase(server))?._tag).toBe('ReadyToReview')
      rmSync(join(dir, 'hold'))
      expect(await waitForPhase(server, 'Reviewing')).toMatchObject({
        outcomes: [{ _tag: 'Holds', evidence: { _tag: 'CommandOutput', exit: 0, stdout: '3' } }],
      })
      const events = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(
        Effect.flatMap((journal) => journal.eventsAfter(ReadPosition.make(0))))))
      expect(events.filter((event) => event.line === 'Task' && event.from === 'ReadyToReview')).toHaveLength(1)
      // The page's rerun is the only observation that finished; the killed one never wrote a result.
      expect(readFileSync(runs, 'utf8').trim().split('\n')).toHaveLength(2)
      expect(seen.every((id) => !alive(id))).toBe(true)
      const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
      const phase = after.tasks.get(taskKey)?.phase
      expect(phase?._tag === 'Reviewing' ? phase.outcomes : []).toHaveLength(1)
    } finally { server.stop() }
  } finally {
    rmSync(join(dir, 'hold'), { force: true })
    runner.kill('SIGKILL')
    await runner.exited
    mux('kill-server')
  }
}))
