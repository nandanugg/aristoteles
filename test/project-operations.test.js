// Operations: one `track` event per status change, a retry that names its failed
// predecessor, a Running operation kept by a dying attempt for the next `found`, and
// failures grouped by kind for the pipeline. The tests enter through the shipped CLI
// command, the brief words, and the page.
import { expect, test } from 'bun:test'
import { dirname, resolve } from 'node:path'
import { Effect } from 'effect'
import { Authority } from '../core/actions/project.ts'
import { observeSession } from '../core/actions/staff-session.ts'
import { projectBriefCommand, projectTrackCommand } from '../adapters/cli/commands/project.ts'
import { startProjectServer } from '../adapters/web/project-server.ts'
import { ReadPosition, attemptToObserve, staffedIn } from '../core/schema/project.ts'
import { operationFailures, taskOperations } from '../core/derived/project/operations.ts'
import { projectTaskWords } from '../adapters/words/project.ts'
import { open, ownerInput, session, staff, staffInput, startSession, withJournal } from '../src/store/project.probe.ts'
import { artifactQuote, resultInput, send, taskKey, toWorking } from '../src/store/task.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const secondKey = 'task:second'
const secondSession = { ...session, key: 'session:' + '2'.repeat(32), startedIn: 2, changedIn: 2 }
const authority = (live = session) => ({
  actor: Effect.succeed({ _tag: 'Staff', session: live }),
})
const track = (journal, state, input, live = session, key = taskKey) =>
  Effect.runPromise(projectTrackCommand(journal, key, state.read, Bun.YAML.stringify(input)).pipe(
    Effect.provideService(Authority, authority(live)),
  ))
const trackResult = (journal, state, input, live = session, key = taskKey) =>
  Effect.runPromise(Effect.result(projectTrackCommand(journal, key, state.read, Bun.YAML.stringify(input)).pipe(
    Effect.provideService(Authority, authority(live)),
  )))
const brief = (journal, key = taskKey) =>
  Effect.runPromise(projectBriefCommand(journal, key).pipe(Effect.provideService(Authority, authority())))
const failed = (kind, handle) => [
  { kind, handle, status: { _tag: 'NotStarted' } },
  { kind, handle, status: { _tag: 'Running' } },
  { kind, handle, status: { _tag: 'Failed', evidence: [artifactQuote] } },
]
const failOperation = (journal, state, key, kind, handle) => Effect.gen(function* () {
  let current = state
  for (const input of failed(kind, handle)) current = (yield* Effect.promise(() =>
    track(journal, current, input, session, key))).state
  return current
})

test('the shipped track command records NotStarted, Running and Succeeded', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    let state = working.state
    state = (yield* Effect.promise(() => track(journal, state, {
      kind: 'PR', handle: 'pr-42', status: { _tag: 'NotStarted' },
    }))).state
    state = (yield* Effect.promise(() => track(journal, state, {
      kind: 'PR', handle: 'pr-42', status: { _tag: 'Running' },
    }))).state
    state = (yield* Effect.promise(() => track(journal, state, {
      kind: 'PR', handle: 'pr-42', status: { _tag: 'Succeeded' },
    }))).state
    // A terminal status is not reopened by another track event.
    const reopened = yield* Effect.promise(() => trackResult(journal, state, {
      kind: 'PR', handle: 'pr-42', status: { _tag: 'Succeeded' },
    }))
    expect(reopened._tag).toBe('Failure')
    expect(reopened.failure.code).toBe('InvalidEvidence')
    const phase = state.tasks.get(taskKey).phase
    expect(phase._tag).toBe('Working')
    expect(phase.attempt.operations).toMatchObject([
      { kind: 'PR', handle: 'pr-42', status: { _tag: 'Succeeded' }, previous: { _tag: 'None' } },
    ])
    expect(yield* Effect.promise(() => brief(journal))).toContain('PR · pr-42 · Succeeded')
    const events = yield* journal.eventsAfter(ReadPosition.make(working.state.read))
    expect(events.filter(({ move }) => move === 'track').map(({ input }) => input.status._tag))
      .toEqual(['NotStarted', 'Running', 'Succeeded'])
    const help = Bun.spawnSync([process.execPath, resolve(import.meta.dir, '../bin/work.js'), 'help'])
    expect(help.stdout.toString()).toContain('work track <token> <task> --on=<read> --file=operation.yaml')
  })))))

test('a failure keeps its evidence, a retry names it, and failures group by kind', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const first = yield* failOperation(journal, working.state, taskKey, 'Publish', 'release-7')
    const unnamed = yield* Effect.promise(() => trackResult(journal, first, {
      kind: 'Publish', handle: 'release-8', status: { _tag: 'NotStarted' },
    }))
    expect(unnamed._tag).toBe('Failure')
    expect(unnamed.failure.code).toBe('InvalidEvidence')
    const retried = (yield* Effect.promise(() => track(journal, first, {
      kind: 'Publish', handle: 'release-8', status: { _tag: 'NotStarted' },
      previous: { _tag: 'Present', handle: 'release-7' },
    }))).state
    expect(taskOperations(retried.tasks.get(taskKey))).toMatchObject([
      { handle: 'release-7', status: { _tag: 'Failed' } },
      { handle: 'release-8', previous: { _tag: 'Present', handle: 'release-7' } },
    ])
    // A later status event keeps the retry's named predecessor.
    const retryRunning = (yield* Effect.promise(() => track(journal, retried, {
      kind: 'Publish', handle: 'release-8', status: { _tag: 'Running' },
    }))).state
    expect(taskOperations(retryRunning.tasks.get(taskKey)).find(({ handle }) => handle === 'release-8'))
      .toMatchObject({ status: { _tag: 'Running' }, previous: { _tag: 'Present', handle: 'release-7' } })
    // A second task and run contributes its own failed kind.
    const sent = (yield* send(journal, retryRunning.read, secondKey)).state
    const second = (yield* staffInput(journal, { read: sent.read, line: 'Task', key: secondKey,
      move: 'next', input: {} })).state
    const both = yield* failOperation(journal, second, secondKey, 'Publish', 'release-9')
    const words = projectTaskWords(both, both.tasks.get(taskKey))
    expect(words).toContain('Operations:')
    expect(words).toContain('Publish · release-7 · Failed')
    expect(words).toContain('Publish · release-8 · Running · retries release-7')
    // Raising the first task makes the cross-task failure evidence readable to the pipeline.
    const raised = (yield* staffInput(journal, { read: both.read, line: 'Task', key: taskKey,
      move: 'raise', input: { attempt: 1, reason: 'WrongTask', evidence: [artifactQuote],
        found: { _tag: 'None' } } })).state
    expect(raised.tasks.get(taskKey).phase._tag).toBe('Raised')
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const raisedWords = projectTaskWords(raised, raised.tasks.get(taskKey), null, undefined, events)
    expect(raisedWords).toContain('Operation failures by kind: Publish ×2')
  })))))

test('a Running operation survives a dead attempt and the next found settles it', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    let state = working.state
    state = (yield* Effect.promise(() => track(journal, state, {
      kind: 'Deploy', handle: 'deploy-7', status: { _tag: 'NotStarted' },
    }))).state
    state = (yield* Effect.promise(() => track(journal, state, {
      kind: 'Deploy', handle: 'deploy-7', status: { _tag: 'Running' },
    }))).state
    const ended = (yield* observeSession(journal, state, session.key, 'Ended')).state
    const dead = ended.tasks.get(taskKey)
    expect(dead.phase._tag).toBe('Sent')
    expect(taskOperations(dead)).toMatchObject([{ kind: 'Deploy', handle: 'deploy-7', status: { _tag: 'Running' } }])
    expect(projectTaskWords(ended, dead)).toContain('Deploy · deploy-7 · Running')
    // The replacement session starts attempt 2; the observation duty is attempt 1.
    const start = yield* startSession(journal, ended, {
      key: secondSession.key, staff: staff.key, address: session.address, staffedIn: staffedIn(ended),
    })
    const picked = (yield* staffInput(journal, { read: start.state.read, line: 'Task', key: taskKey,
      move: 'next', input: {} }, secondSession)).state
    const task = picked.tasks.get(taskKey)
    expect(attemptToObserve(picked, task)).toBe(1)
    expect(projectTaskWords(picked, task)).toContain('Deploy · deploy-7 · Running')
    const withoutFinding = yield* Effect.result(staffInput(journal,
      resultInput(picked.read, 7, 2), secondSession))
    expect(withoutFinding._tag).toBe('Failure')
    expect(withoutFinding.failure.code).toBe('InvalidEvidence')
    const found = (yield* staffInput(journal,
      resultInput(picked.read, 7, 2, 'Partly'), secondSession)).state
    expect(found.tasks.get(taskKey).phase._tag).toBe('ReadyToReview')
  })))))

test('a result is refused while the attempt leaves a Running operation', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    let state = working.state
    state = (yield* Effect.promise(() => track(journal, state, {
      kind: 'Deploy', handle: 'deploy-7', status: { _tag: 'NotStarted' },
    }))).state
    state = (yield* Effect.promise(() => track(journal, state, {
      kind: 'Deploy', handle: 'deploy-7', status: { _tag: 'Running' },
    }))).state
    const refused = yield* Effect.result(staffInput(journal, resultInput(state.read)))
    expect(refused._tag).toBe('Failure')
    expect(refused.failure.code).toBe('InvalidEvidence')
    expect(refused.failure.why).toContain('Settle the attempt’s Running operation')
    expect(state.tasks.get(taskKey).phase._tag).toBe('Working')
  })))))

test('a stop request and its confirmation keep the dead attempt operations', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    let state = working.state
    state = (yield* Effect.promise(() => track(journal, state, {
      kind: 'Deploy', handle: 'deploy-7', status: { _tag: 'NotStarted' },
    }))).state
    state = (yield* Effect.promise(() => track(journal, state, {
      kind: 'Deploy', handle: 'deploy-7', status: { _tag: 'Running' },
    }))).state
    const requested = (yield* ownerInput(journal, { read: state.read, line: 'Task', key: taskKey,
      move: 'drop', input: { why: 'Owner stopped the run.', found: { _tag: 'None' } } })).state
    const requesting = requested.tasks.get(taskKey)
    expect(requesting.phase._tag).toBe('Requested')
    expect(requesting.phase.work).toMatchObject({ _tag: 'Attempt', attempt: 1,
      operations: [{ kind: 'Deploy', handle: 'deploy-7', status: { _tag: 'Running' } }] })
    const stopped = (yield* staffInput(journal, { read: requested.read, line: 'Task', key: taskKey,
      move: 'stopped', input: { _tag: 'Work', attempt: 1,
        found: { _tag: 'Partly', evidence: [artifactQuote] } } })).state
    const dropped = stopped.tasks.get(taskKey)
    expect(dropped.phase._tag).toBe('Dropped')
    expect(taskOperations(dropped)).toMatchObject([
      { kind: 'Deploy', handle: 'deploy-7', status: { _tag: 'Running' } },
    ])
    expect(projectTaskWords(stopped, dropped)).toContain('Deploy · deploy-7 · Running')
  })))))

test('FailureCount counts Failed track events from every task history, not only the current record', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    let state = working.state
    // The current attempt fails a Publish operation.
    state = yield* failOperation(journal, state, taskKey, 'Publish', 'release-7')
    // A dropped task keeps its own failed operation in the journal too.
    const sent = (yield* send(journal, state.read, secondKey)).state
    const begun = (yield* staffInput(journal, { read: sent.read, line: 'Task', key: secondKey,
      move: 'next', input: {} })).state
    const failed = yield* failOperation(journal, begun, secondKey, 'Deploy', 'deploy-2')
    const requested = (yield* ownerInput(journal, { read: failed.read, line: 'Task', key: secondKey,
      move: 'drop', input: { why: 'Owner stopped the run.', found: { _tag: 'None' } } })).state
    state = (yield* staffInput(journal, { read: requested.read, line: 'Task', key: secondKey,
      move: 'stopped', input: { _tag: 'Work', attempt: 1, found: { _tag: 'Partly', evidence: [artifactQuote] } } })).state
    expect(state.tasks.get(secondKey).phase._tag).toBe('Dropped')
    // The first session ends and a later attempt raises: the Publish failure is no longer
    // in the current record, but the journal still holds it.
    state = (yield* observeSession(journal, state, session.key, 'Ended')).state
    const start = yield* startSession(journal, state, {
      key: secondSession.key, staff: staff.key, address: session.address, staffedIn: staffedIn(state),
    })
    state = (yield* staffInput(journal, { read: start.state.read, line: 'Task', key: taskKey,
      move: 'next', input: {} }, secondSession)).state
    // Succeeded, Running and NotStarted statuses are not failures.
    for (const status of [{ _tag: 'NotStarted' }, { _tag: 'Running' }, { _tag: 'Succeeded' }])
      state = (yield* staffInput(journal, { read: state.read, line: 'Task', key: taskKey,
        move: 'track', input: { kind: 'Deploy', handle: 'deploy-1', status } }, secondSession)).state
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    expect(operationFailures(events)).toEqual([
      { kind: 'Deploy', failures: 1 }, { kind: 'Publish', failures: 1 },
    ])
    // A retried operation's failure is counted once per failed track event.
    for (const input of [
      { kind: 'Publish', handle: 'release-8', status: { _tag: 'NotStarted' }, previous: { _tag: 'Present', handle: 'release-7' } },
      { kind: 'Publish', handle: 'release-8', status: { _tag: 'Running' } },
      { kind: 'Publish', handle: 'release-8', status: { _tag: 'Failed', evidence: [artifactQuote] } },
    ]) state = (yield* staffInput(journal, { read: state.read, line: 'Task', key: taskKey,
      move: 'track', input }, secondSession)).state
    expect(operationFailures(yield* journal.eventsAfter(ReadPosition.make(0)))).toEqual([
      { kind: 'Publish', failures: 2 }, { kind: 'Deploy', failures: 1 },
    ])
    // The shipped brief reads the same journal-derived count.
    const raised = (yield* staffInput(journal, { read: state.read, line: 'Task', key: taskKey,
      move: 'raise', input: { attempt: 2, reason: 'WrongTask', evidence: [artifactQuote],
        found: { _tag: 'Partly', evidence: [artifactQuote] } } }, secondSession)).state
    const brief = yield* Effect.promise(() => Effect.runPromise(projectBriefCommand(journal, taskKey).pipe(
      Effect.provideService(Authority, authority(secondSession)))))
    expect(brief).toContain('Operation failures by kind: Publish ×2, Deploy ×1')
  })))))

test('the page shows the operation list and the failures by kind', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const failedTask = yield* failOperation(journal, working.state, taskKey, 'Publish', 'release-7')
    const raised = (yield* staffInput(journal, { read: failedTask.read, line: 'Task', key: taskKey,
      move: 'raise', input: { attempt: 1, reason: 'WrongTask', evidence: [artifactQuote],
        found: { _tag: 'None' } } })).state
    const sent = (yield* send(journal, raised.read, secondKey)).state
    const begun = (yield* staffInput(journal, { read: sent.read, line: 'Task', key: secondKey,
      move: 'next', input: {} })).state
    const state = yield* failOperation(journal, begun, secondKey, 'Publish', 'release-9')
    const dir = dirname(dirname(path))
    expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
    const server = yield* Effect.promise(() => startProjectServer(dir, 'test', {}, 0))
    let browser
    try {
      browser = yield* Effect.promise(() => openProjectPage(new URL('#board', server.url).href))
      yield* Effect.promise(() => browser.read(Number(state.read)))
      const operations = browser.page.locator(`[id=${JSON.stringify(secondKey)}]`).getByRole('region', { name: 'Operations' })
      yield* Effect.promise(() => browser.page.locator(`[id=${JSON.stringify(secondKey)}] .task-open`).click())
      yield* Effect.promise(() => operations.getByText('Publish', { exact: true }).first().waitFor())
      yield* Effect.promise(() => operations.getByText('release-9', { exact: false }).waitFor())
      yield* Effect.promise(() => operations.getByText('Failed', { exact: false }).waitFor())
      const raisedCard = browser.page.locator(`[id=${JSON.stringify(taskKey)}]`)
      yield* Effect.promise(() => raisedCard.locator('.task-open').click())
      yield* Effect.promise(() => raisedCard.getByText('Operation failures by kind: Publish ×2', { exact: true }).waitFor())
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
  })))))
