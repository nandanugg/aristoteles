import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { digest } from '../../core/services/project.ts'
import { open, session, withJournal } from '../../src/store/project.probe.ts'
import { promptDirection, taskKey, toWorking } from '../../src/store/task.probe.ts'
import { bootstrapSocket } from '../live/bootstrap.ts'
import { startProjectServer } from './project-server.ts'

// Finding 1/B12: the shipped HTTP route carries the staff's own project credential, so the
// fileless result it reports is accepted for its attempt instead of becoming 403 WrongActor.
test('the shipped page accepts a staff report with its own credential', () => withJournal(async (path) => {
  const dir = dirname(path)
  const { read, directory } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal, promptDirection)
    return { read: working.state.read, directory: journal.directory.href }
  })))
  const runKey = session.key.slice('session:'.length)
  const token = 'run.' + runKey + '.' + '3'.repeat(64)
  const area = join(dir, '.work', 'project-runs', digest(directory + '\0' + path))
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, runKey + '.json'), JSON.stringify({
    _tag: 'Staff', session: { _tag: 'Session', key: session.key }, verifier: digest(token), proof: digest('test'),
  }))
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  expect(mux('new-session', '-d', '-s', 'boot-' + runKey, 'sleep 60').exitCode).toBe(0)
  const server = await startProjectServer(dir, { ARISTOTELES_DB: path }, 0)
  try {
    const response = await fetch(new URL('api/project/submissions', server.url), {
      method: 'POST',
      headers: {
        origin: server.url.origin, authorization: 'Bearer ' + token, 'content-type': 'application/json',
      },
      body: JSON.stringify({
        read, line: 'Task', key: taskKey, move: 'next',
        input: { attempt: 1, summary: 'VM a has 3 cores.' },
      }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject([{ line: 'Task', key: taskKey, from: 'Working', move: 'next' }])
    const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    const phase = after.tasks.get(taskKey)?.phase
    expect(phase?._tag === 'ReadyToReview' || phase?._tag === 'Reviewing').toBe(true)
    expect(phase).toMatchObject({
      result: { _tag: 'Attempt', files: [], summary: 'VM a has 3 cores.' },
    })
  } finally {
    server.stop()
    mux('kill-server')
  }
}))
