import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'
import { runProjectCli } from '../../../../adapters/cli/project.ts'
import { bootstrapSocket } from '../../../../adapters/live/bootstrap.ts'
import { startProjectServer } from '../../../../adapters/web/project-server.ts'
import { observeSession, readOpenProject } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  AttemptNumber, StaffSessionKey, TaskKey, staffedIn, unsettledAttempt,
} from '../../../schema/project.ts'
import { digest } from '../../../services/project.ts'
import { host, open, ownerInput, session, staffInput, startSession, withJournal } from '../../../../src/store/project.probe.ts'
import { promptDirection, resultInput, taskKey, toWorking } from '../../../../src/store/task.probe.ts'
import { settingsValue } from '../../../../src/store/proposal.probe.ts'

const replacementKey = StaffSessionKey.make('session:' + '2'.repeat(32))
const replacementToken = 'run.' + '2'.repeat(32) + '.' + '5'.repeat(64)
const tokenFor = (key: typeof replacementKey) => 'run.' + key.slice('session:'.length) + '.' + '5'.repeat(64)
const artifactQuote = { target: { _tag: 'None' },
  _tag: 'Quote' as const, file: 'artifact', lines: { first: 1, last: 1 }, text: '7', source: { _tag: 'None' as const },
}
// The run record the live adapter reads: the staff session's own credential.
const runRecord = (dir: string, path: string, directory: string, key: typeof replacementKey = replacementKey) => {
  const runKey = key.slice('session:'.length)
  const area = join(dir, '.work', 'project-runs', digest(directory + '\0' + path))
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, runKey + '.json'), JSON.stringify({
    _tag: 'Staff', session: { _tag: 'Session', key },
    verifier: digest(tokenFor(key)), proof: digest('test'),
  }))
  return runKey
}
// One live bootstrap pane per run record: the adapter authenticates a token only while
// both the run's own pane and its session's pane are live.
const boot = (dir: string, runKey: string) => {
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  expect(mux('new-session', '-d', '-s', 'boot-' + runKey, 'sleep 60').exitCode).toBe(0)
  return () => { mux('kill-server') }
}
const cli = (dir: string, path: string, token: string | undefined, args: readonly string[]) => {
  const printed: string[] = []
  return Effect.runPromise(Effect.promise(() => runProjectCli(args, {
    cwd: dir, isTTY: true,
    env: { ...process.env, ARISTOTELES_DB: path, ...(token === undefined ? {} : { ARISTOTELES_TOKEN: token }) },
    out: (text) => printed.push(text), err: (text) => printed.push(text), gitUser: () => 'Owner',
  }))).then((status) => ({ status, printed: printed.join('\n') }))
}
// A crashed first attempt, then the replacement session begins attempt 2 with the
// observation duty. Both the shipped CLI report and the served page's submission
// refuse a finding that carries no observation evidence.
const crashedThenPickedUp = (journal: Parameters<typeof readOpenProject>[0]) => Effect.gen(function* () {
  const working = yield* toWorking(journal)
  const ended = yield* observeSession(journal, working.state, session.key, 'Ended')
  const started = yield* startSession(journal, ended.state, {
    key: replacementKey, staff: session.staff, pane: session.pane, staffedIn: staffedIn(ended.state),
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
      '      lines: { first: 1, last: 1 }', "      text: '7'", "      source: { _tag: None }", '      target: { _tag: None }', '',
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
    '    lines: { first: 1, last: 1 }', "    text: '7'", "    source: { _tag: None }", '    target: { _tag: None }', '',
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

// Finding 4/B20 on the shipped CLI: a raise after the unsettled attempt carries the
// finding and the observation it rests on; a bare finding is refused before the engine.
test('the shipped CLI refuses a raise finding with no observation evidence', () => withJournal(async (path) => {
  const dir = dirname(path)
  writeFileSync(join(dir, 'artifact'), '7')
  const { read, directory } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    return yield* crashedThenPickedUp(journal)
  })))
  const stop = boot(dir, runRecord(dir, path, directory))
  const raise = (found: readonly string[]) => {
    writeFileSync(join(dir, 'report.yaml'), [
      'attempt: 2', 'reason: TooBig', 'evidence:',
      '  - _tag: Quote', '    file: artifact', '    lines: { first: 1, last: 1 }', "    text: '7'", "    source: { _tag: None }", '    target: { _tag: None }',
      'found:', ...found, '',
    ].join('\n'))
    return cli(dir, path, replacementToken,
      ['report', replacementToken, taskKey, '--on=' + read, '--file=report.yaml'])
  }
  try {
    const refused = await raise(['  _tag: Partly'])
    expect(refused.printed).toContain('InvalidInput')
    expect(refused.status).toBe(1)
    const accepted = await raise([
      '  _tag: Partly', '  evidence:', '    - _tag: Quote', '      file: artifact',
      '      lines: { first: 1, last: 1 }', "      text: '7'", "      source: { _tag: None }", '      target: { _tag: None }',
    ])
    expect(accepted.printed).toContain('Committed event')
    expect(accepted.status).toBe(0)
  } finally { stop() }
  const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
  expect(after.tasks.get(taskKey)?.phase).toMatchObject({
    _tag: 'Raised', found: { _tag: 'Partly', evidence: [artifactQuote] },
  })
}))

// Finding 4/B20 on the shipped CLI: a brief raise before work is a raise like any other. A
// crashed attempt leaves the task Sent and unsettled, so the bare raise is refused and the
// same raise with its finding and observation commits.
test('the shipped CLI refuses a Sent raise after an unsettled attempt without found', () => withJournal(async (path) => {
  const dir = dirname(path)
  writeFileSync(join(dir, 'artifact'), '7')
  const { read, directory } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const ended = yield* observeSession(journal, working.state, session.key, 'Ended')
    const started = yield* startSession(journal, ended.state, {
      key: replacementKey, staff: session.staff, pane: session.pane, staffedIn: staffedIn(ended.state),
    })
    return { read: started.state.read, directory: journal.directory.href }
  })))
  const crashed = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
  expect(crashed.tasks.get(taskKey)?.phase._tag).toBe('Sent')
  expect(unsettledAttempt(crashed.tasks.get(taskKey)!)).toBe(AttemptNumber.make(1))
  const stop = boot(dir, runRecord(dir, path, directory))
  const raise = (found: readonly string[]) => {
    writeFileSync(join(dir, 'raise.yaml'), [
      'reason: TooBig', 'why: This scope should be split.', ...found, '',
    ].join('\n'))
    return cli(dir, path, replacementToken,
      ['report', replacementToken, taskKey, '--on=' + read, '--file=raise.yaml'])
  }
  try {
    const refused = await raise([])
    expect(refused.printed).toContain('InvalidEvidence')
    expect(refused.status).toBe(1)
    const accepted = await raise([
      'found:', '  _tag: NotStarted', '  evidence:', '    - _tag: Quote', '      file: artifact',
      '      lines: { first: 1, last: 1 }', "      text: '7'", "      source: { _tag: None }", '      target: { _tag: None }',
    ])
    expect(accepted.printed).toContain('Committed event')
    expect(accepted.status).toBe(0)
  } finally { stop() }
  const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
  expect(after.tasks.get(taskKey)?.phase).toMatchObject({
    _tag: 'Raised', cause: { _tag: 'Brief' },
    found: { _tag: 'NotStarted', evidence: [artifactQuote] },
  })
}))

// Finding 6/B20 on the shipped HTTP route: a started task already in Reviewing drops only
// with its finding and the observation behind it, exactly as the page posts it.
test('the served page refuses a Reviewing drop with no finding', () => withJournal(async (path) => {
  const dir = dirname(path)
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const reported = yield* staffInput(journal, resultInput(working.state.read))
    // The commands are recorded but the review is not assigned yet: the task sits in
    // Reviewing Waiting, where the owner's drop is immediate and still states its finding.
    yield* recordTaskCommands(journal, taskKey, reported.state.read, [])
  })))
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  const server = await startProjectServer(dir, { ARISTOTELES_DB: path }, 0)
  try {
    const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    expect(after.tasks.get(taskKey)?.phase._tag).toBe('Reviewing')
    const drop = (input: unknown) => fetch(new URL('api/project/submissions', server.url), {
      method: 'POST',
      headers: { origin: server.url.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ read: after.read, line: 'Task', key: taskKey, move: 'drop', input }),
    })
    const refused = await drop({ why: 'The result is enough.' })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ code: 'InvalidEvidence' })
    const current = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    const accepted = await fetch(new URL('api/project/submissions', server.url), {
      method: 'POST',
      headers: { origin: server.url.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ read: current.read, line: 'Task', key: taskKey, move: 'drop', input: {
        why: 'The result is enough.', found: { _tag: 'NotStarted', evidence: [artifactQuote] },
      } }),
    })
    expect(accepted.status).toBe(200)
  } finally { server.stop() }
  const dropped = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
  expect(dropped.tasks.get(taskKey)?.phase).toMatchObject({
    _tag: 'Dropped', found: { _tag: 'NotStarted', evidence: [artifactQuote] },
  })
}))

// Finding 6/B20 on the shipped HTTP route: a work raise keeps the attempt it started and
// reports no finding, so the owner's drop must state the finding and the observation behind
// it. A retained review result is that observation already, so only an unreported attempt
// still owes one.
test('the served page refuses a Raised drop whose attempt has no finding', () => withJournal(async (path) => {
  const dir = dirname(path)
  const read = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal, promptDirection, settingsValue(0))
    const raised = yield* staffInput(journal, { line: 'Task', key: taskKey, read: working.state.read,
      move: 'raise', input: { attempt: 1, reason: 'TooBig', evidence: [artifactQuote] } })
    expect(raised.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Raised', retained: { _tag: 'NoResult' }, found: { _tag: 'None' },
      attempt: { _tag: 'Attempted', number: 1 },
    })
    return raised.state.read
  })))
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  const server = await startProjectServer(dir, { ARISTOTELES_DB: path }, 0)
  try {
    const drop = (basis: unknown, input: unknown) => fetch(new URL('api/project/submissions', server.url), {
      method: 'POST',
      headers: { origin: server.url.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ read: basis, line: 'Task', key: taskKey, move: 'drop', input }),
    })
    const refused = await drop(read, { why: 'This work is no longer needed.' })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ code: 'InvalidEvidence' })
    const current = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    const accepted = await drop(current.read, {
      why: 'This work is no longer needed.', found: { _tag: 'Partly', evidence: [artifactQuote] },
    })
    expect(accepted.status).toBe(200)
  } finally { server.stop() }
  const dropped = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
  expect(dropped.tasks.get(taskKey)?.phase).toMatchObject({
    _tag: 'Dropped', observed: { _tag: 'None' },
    found: { _tag: 'Partly', evidence: [artifactQuote] },
  })
}))

// Finding 5/B20 on the shipped CLI: the observation duty rides the whole split tree. The
// brief on a grandchild names the ancestor attempt, and the report refuses a result with
// no finding and accepts one with the observation it rests on.
test('the shipped CLI keeps the observation duty through two splits', () => withJournal(async (path) => {
  const dir = dirname(path)
  writeFileSync(join(dir, 'artifact'), '7')
  const part = (key: string) => ({
    task: TaskKey.make('task:' + key), name: 'Part ' + key, goal: 'Complete the part.',
    role: host.key, order: { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
  })
  const plan = (parts: ReturnType<typeof part>[]) => ({
    why: 'Separate the work by purpose.', reviewFit: 'The handoff can be reviewed in one pass.', parts,
  })
  const deep = TaskKey.make('task:deep-left')
  const { read, directory } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const raised = yield* staffInput(journal, { line: 'Task', key: taskKey, read: working.state.read,
      move: 'raise', input: { attempt: 1, reason: 'TooBig', evidence: [artifactQuote] } })
    const first = yield* ownerInput(journal, { line: 'Task', key: taskKey, read: raised.state.read,
      move: 'split', input: plan([part('left'), part('right')]) })
    const nested = yield* staffInput(journal, { line: 'Task', key: TaskKey.make('task:left'),
      read: first.state.read, move: 'split', input: plan([part('deep-left'), part('deep-right')]) }, session)
    return { read: nested.state.read, directory: journal.directory.href }
  })))
  const key = session.key
  const token = tokenFor(key)
  const stop = boot(dir, runRecord(dir, path, directory, key))
  try {
    const brief = await cli(dir, path, token, ['brief', token, deep])
    expect(brief.status).toBe(0)
    expect(brief.printed).toContain(`Observe what attempt 1 of ${taskKey} left and report it.`)
    writeFileSync(join(dir, 'begin.yaml'), '{}\n')
    const begun = await cli(dir, path, token, ['report', token, deep, '--on=' + read, '--file=begin.yaml'])
    expect(begun.status).toBe(0)
    const current = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    const report = (found: readonly string[]) => {
      writeFileSync(join(dir, 'report.yaml'), ['attempt: 1', 'summary: Looks done.', ...found, ''].join('\n'))
      return cli(dir, path, token, ['report', token, deep, '--on=' + current.read, '--file=report.yaml'])
    }
    const refused = await report([])
    expect(refused.printed).toContain('InvalidEvidence')
    expect(refused.status).toBe(1)
    const accepted = await report([
      'found:', '  _tag: Finished', '  evidence:', '    - _tag: Quote', '      file: artifact',
      '      lines: { first: 1, last: 1 }', "      text: '7'", "      source: { _tag: None }", '      target: { _tag: None }',
    ])
    expect(accepted.printed).toContain('Committed event')
    expect(accepted.status).toBe(0)
  } finally { stop() }
  const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
  expect(after.tasks.get(deep)?.phase).toMatchObject({
    _tag: 'Reviewing', result: { found: { _tag: 'Finished', evidence: [artifactQuote] } },
  })
}))
