import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'
import { runProjectCli } from '../../../../adapters/cli/project.ts'
import { bootstrapSocket } from '../../../../adapters/live/bootstrap.ts'
import { startProjectServer } from '../../../../adapters/web/project-server.ts'
import { observeSession, readOpenProject } from '../../../actions/staff-session.ts'
import { StaffSessionKey, staffedIn } from '../../../schema/project.ts'
import { digest } from '../../../services/project.ts'
import { open, session, staffInput, startSession, withJournal } from '../../../../src/store/project.probe.ts'
import { taskKey, toWorking } from '../../../../src/store/task.probe.ts'

const replacementKey = StaffSessionKey.make('session:' + '2'.repeat(32))
const replacementToken = 'run.' + '2'.repeat(32) + '.' + '5'.repeat(64)
const artifactQuote = {
  _tag: 'Quote' as const, file: 'artifact', lines: { first: 1, last: 1 }, text: '7',
}
// The run record the live adapter reads: the staff session's own credential.
const runRecord = (dir: string, path: string, directory: string) => {
  const runKey = replacementKey.slice('session:'.length)
  const area = join(dir, '.work', 'project-runs', digest(directory + '\0' + path))
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, runKey + '.json'), JSON.stringify({
    _tag: 'Staff', session: { _tag: 'Session', key: replacementKey },
    verifier: digest(replacementToken), proof: digest('test'),
  }))
  return runKey
}
// A crashed first attempt, then the replacement session begins attempt 2 with the
// observation duty. Both the shipped CLI report and the served page's submission
// refuse a finding that carries no observation evidence.
const crashedThenPickedUp = (journal: Parameters<typeof readOpenProject>[0]) => Effect.gen(function* () {
  const working = yield* toWorking(journal)
  const ended = yield* observeSession(journal, working.state, session.key, 'Ended')
  const started = yield* startSession(journal, ended.state, {
    key: replacementKey, staff: session.staff.key, pane: session.pane, staffedIn: staffedIn(ended.state),
  })
  const replacement = started.state.sessions.get(replacementKey)
  if (replacement?._tag !== 'Live') throw new Error('Expected a live replacement session')
  const picked = yield* staffInput(journal, {
    line: 'Task', key: taskKey, read: started.state.read, move: 'next', input: {},
  }, replacement)
  return { read: picked.state.read, directory: journal.directory.href }
})

// Finding 4/B20 on the shipped CLI: the exact restarted result that used to reach
// ReadyToReview with a bare finding tag is refused, and the same finding with the
// observation it rests on is accepted.
test('the shipped CLI refuses a finding with no observation evidence', () => withJournal(async (path) => {
  const dir = dirname(path)
  writeFileSync(join(dir, 'artifact'), '7')
  const { read, directory } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    return yield* crashedThenPickedUp(journal)
  })))
  const runKey = runRecord(dir, path, directory)
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  expect(mux('new-session', '-d', '-s', 'boot-' + runKey, 'sleep 60').exitCode).toBe(0)
  const report = (found: string) => {
    writeFileSync(join(dir, 'report.yaml'), `attempt: 2\nsummary: Observed the earlier attempt.\nfound:\n${found}`)
    const printed: string[] = []
    return Effect.runPromise(Effect.promise(() => runProjectCli(
      ['report', replacementToken, taskKey, '--on=' + read, '--file=report.yaml'],
      {
        cwd: dir, isTTY: true,
        env: { ...process.env, ARISTOTELES_DB: path, ARISTOTELES_TOKEN: replacementToken },
        out: (text) => printed.push(text), err: (text) => printed.push(text), gitUser: () => 'Owner',
      },
    ))).then((status) => ({ status, printed: printed.join('\n') }))
  }
  try {
    const refused = await report('  _tag: Finished\n')
    expect(refused.printed).toContain('InvalidInput')
    expect(refused.status).toBe(1)
    const accepted = await report([
      '  _tag: Finished', '  evidence:', '    - _tag: Quote', '      file: artifact',
      '      lines: { first: 1, last: 1 }', "      text: '7'", '',
    ].join('\n'))
    expect(accepted.printed).toContain('Committed event')
    expect(accepted.status).toBe(0)
  } finally { mux('kill-server') }
  const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
  expect(after.tasks.get(taskKey)?.phase).toMatchObject({
    result: { found: { _tag: 'Finished', evidence: [artifactQuote] } },
  })
}))

// Finding 6/B20 on the shipped CLI: the owner's drop of a started ReadyToReview task
// reads the finding and its observation from the checked file; a bare tag is refused.
test('the shipped CLI drop carries the finding and its observation', () => withJournal(async (path) => {
  const dir = dirname(path)
  const read = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const reported = yield* staffInput(journal, { line: 'Task', key: taskKey, read: working.state.read,
      move: 'next', input: { attempt: 1, summary: 'The target already stands.' } })
    return reported.state.read
  })))
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  writeFileSync(join(dir, 'found.yaml'), [
    '_tag: Finished', 'evidence:', '  - _tag: Quote', '    file: artifact',
    '    lines: { first: 1, last: 1 }', "    text: '7'", '',
  ].join('\n'))
  const drop = (extra: string[]) => {
    const printed: string[] = []
    return Effect.runPromise(Effect.promise(() => runProjectCli(
      ['drop', taskKey, '--on=' + read, '--why=The result is enough.', ...extra],
      {
        cwd: dir, isTTY: true, env: { ...process.env, ARISTOTELES_DB: path },
        out: (text) => printed.push(text), err: (text) => printed.push(text), gitUser: () => 'Owner',
      },
    ))).then((status) => ({ status, printed: printed.join('\n') }))
  }
  const refused = await drop([])
  expect(refused.printed).toContain('InvalidEvidence')
  expect(refused.status).toBe(1)
  const accepted = await drop(['--file=found.yaml'])
  expect(accepted.printed).toContain('Committed event')
  expect(accepted.status).toBe(0)
  const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
  expect(after.tasks.get(taskKey)?.phase).toMatchObject({
    _tag: 'Dropped', found: { _tag: 'Finished', evidence: [artifactQuote] },
  })
}))

// Finding 6/B20 on the shipped HTTP route: a started task in ReadyToReview drops
// only with its finding and the observation behind it, exactly as the page posts it.
test('the served page refuses a started ReadyToReview drop with no finding', () => withJournal(async (path) => {
  const dir = dirname(path)
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    yield* staffInput(journal, { line: 'Task', key: taskKey, read: working.state.read, move: 'next',
      input: { attempt: 1, summary: 'The target already stands.' } })
  })))
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  const server = await startProjectServer(dir, { ARISTOTELES_DB: path }, 0)
  try {
    const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    const drop = (input: unknown) => fetch(new URL('api/project/submissions', server.url), {
      method: 'POST',
      headers: { origin: server.url.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ read: after.read, line: 'Task', key: taskKey, move: 'drop', input }),
    })
    const refused = await drop({ why: 'The result is enough.' })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ code: 'InvalidEvidence' })
    const accepted = await drop({
      why: 'The result is enough.', found: { _tag: 'Finished', evidence: [artifactQuote] },
    })
    expect(accepted.status).toBe(200)
  } finally { server.stop() }
  const dropped = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
  expect(dropped.tasks.get(taskKey)?.phase).toMatchObject({
    _tag: 'Dropped', observed: { _tag: 'Present' }, found: { _tag: 'Finished', evidence: [artifactQuote] },
  })
}))
