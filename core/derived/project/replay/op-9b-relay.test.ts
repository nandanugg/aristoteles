import { direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
// Brief 9b M2: a relayed drop settles an unsettled Dropped task. The owner is the sender of
// a root task; the relay move names the dropped phase and the owner's HTTP yes applies it.
// A companion case settles a dropped serial predecessor through the shipped CLI and starts
// its Serial Finished successor. The task fold is the engine's own settle rule, untouched.
import { Effect, Schema } from 'effect'
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { runProjectCli } from '../../../../adapters/cli/project.ts'
import { projectActCommand } from '../../../../adapters/cli/commands/project.ts'
import { bootstrapSocket } from '../../../../adapters/live/bootstrap.ts'
import { Authority } from '../../../actions/project.ts'
import { observeSession, readOpenProject } from '../../../actions/staff-session.ts'
import { ordinaryMove } from '../../../state/required-following.ts'
import {
  AttemptNumber, Direction, Found, Brief, Name, Summary, Words, PartDraft, PartOrder, Rationale, RelayedActKey, RoleKey, StaffSessionKey,
  TaskKey, observationWaits, relayedMove, staffedIn, moveProblem, taskAdmission,
  unsettledAttempt, type LiveSession, type Of, type Project,
} from '../../../schema/project.ts'
import {
  create, host, open, ownerInput, session, staff, staffInput, startSession, withJournal, startTestServer } from '../../../../src/store/project.probe.ts'
import { activateTasks, artifactQuote, draftFor, send } from '../../../../src/store/task.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { digest } from '../../../services/project.ts'
import type { Journal } from '../../../services/project.ts'

const finding = Schema.decodeUnknownSync(Found)({ _tag: 'Finished', evidence: [artifactQuote] })
const replacementKey = StaffSessionKey.make('session:' + '9'.repeat(32))

const activeProject = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction,
    ...stagesAndRelations(direction, [{ name: 'Write', role: host.key, reviewer: host.key }]),
  })
  const active = yield* activateTasks(journal, opened.state, selected)
  return (yield* startWork(journal, active)).state
})

// The attempt's session ends before the settle; the host relays from a fresh live session.
const replacementHost = (journal: Journal, project: Project) => Effect.gen(function* () {
  const started = yield* startSession(journal, project, {
    key: replacementKey, staff: staff.key, address: session.address, staffedIn: staffedIn(project),
  })
  const live = started.state.sessions.get(replacementKey)
  if (live?._tag !== 'Live') throw new Error('Expected a live replacement host session')
  return { state: started.state, live }
})

const relayDrop = (
  journal: Journal, project: Project, live: Of<typeof LiveSession>, key: Of<typeof RelayedActKey>,
  task: Of<typeof TaskKey>, why: Of<typeof Rationale>,
) => projectActCommand(journal, 'relay', undefined, project.read, Bun.YAML.stringify({
  key, words: 'The owner stops this task.',
  move: { _tag: 'Drop', task, why, found: finding },
})).pipe(Effect.provideService(Authority, {
  actor: Effect.succeed({ _tag: 'Host', session: live } as const),
}))

// The served page authenticates the owner through the directory's Git configuration.
const ownerAccept = (path: string, project: Project, key: Of<typeof RelayedActKey>) => Effect.gen(function* () {
  const dir = dirname(dirname(path))
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
  try {
    const response = yield* Effect.promise(() => fetch(new URL('/api/project/submissions', server.url), {
      method: 'POST',
      headers: { origin: server.url.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ read: project.read, line: 'Act', key, move: 'accept', input: {} }),
    }))
    const body = yield* Effect.promise(() => response.text())
    expect({ status: response.status, body }).toMatchObject({ status: 200 })
  } finally {
    server.stop()
  }
})


test('the owner’s relayed drop settles an unsettled root task', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* activeProject(journal)
    const root = TaskKey.make('task:root-settle')
    const why = Rationale.make('The root is no longer needed.')
    project = (yield* send(journal, project.read, root, host, host)).state
    project = (yield* staffInput(journal, {
      read: project.read, line: 'Task', key: root, move: 'next', input: {},
    }, session)).state
    project = (yield* ownerInput(journal, {
      read: project.read, line: 'Task', key: root, move: 'drop', input: { why },
    })).state
    expect(project.tasks.get(root)?.phase._tag).toBe('Requested')
    project = (yield* observeSession(journal, project, session.key, 'Ended')).state
    const dropped = project.tasks.get(root)!
    expect(dropped.phase._tag).toBe('Dropped')
    expect(unsettledAttempt(dropped)).toBe(AttemptNumber.make(1))

    const replacement = yield* replacementHost(journal, project)
    project = replacement.state
    // A fresh reason is refused at relay time, before the act is asked: the fold only
    // accepts the finding under the drop's recorded reason.
    const wrongKey = RelayedActKey.make('act:root-settle-wrong')
    const wrong = yield* Effect.result(relayDrop(journal, project, replacement.live, wrongKey, root,
      Rationale.make('A different reason.')))
    expect(wrong).toMatchObject({ _tag: 'Failure', failure: {
      code: 'InvalidInput',
      why: Rationale.make('Report the finding under the task’s recorded drop reason.'),
    } })
    const refused = yield* readOpenProject(journal)
    expect(refused.acts.has(wrongKey)).toBe(false)
    expect([...refused.acts.values()].filter(({ phase }) => phase._tag === 'Asked')).toEqual([])
    expect(refused.read).toBe(project.read)

    const key = RelayedActKey.make('act:root-settle')
    const move = { _tag: 'Drop' as const, task: root, why, found: finding }
    // The relay move accepts the settle and names the dropped phase itself.
    expect(moveProblem(project, move)).toBeUndefined()
    expect(ordinaryMove(project, move)).toMatchObject({ from: 'Dropped', move: 'drop' })
    const relayed = yield* relayDrop(journal, project, replacement.live, key, root, why)
    expect(relayed.state.acts.get(key)?.phase._tag).toBe('Asked')
    yield* ownerAccept(path, relayed.state, key)

    const after = yield* readOpenProject(journal)
    const settled = after.tasks.get(root)!
    expect(settled.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'Finished' } })
    expect(unsettledAttempt(settled)).toBeUndefined()
    const events = yield* journal.eventsAfter(relayed.state.read)
    const event = events.find((candidate) =>
      candidate.line === 'Task' && candidate.key === root && candidate.from === 'Dropped' && candidate.move === 'drop')
    if (!event) throw new Error('Expected the settle drop event')
    expect(relayedMove(after, event.number, 'Drop')?.key).toBe(key)
  })))),
  30_000,
)

const part = (key: Of<typeof TaskKey>, name: string, order: Of<typeof PartOrder> = { _tag: 'Independent' }): Of<typeof PartDraft> => ({
  task: key, name: Name.make(name),
  summary: Summary.make({ lead: Words.make('Complete the part.'), points: [Words.make('It fits one attempt.')] }),
  brief: Brief.make('Complete the part.'), stage: Name.make('Write'), reviewer: RoleKey.make('role:pipeline'),
  order, why: Rationale.make('This part fits one attempt.'), labels: [], artifact: { _tag: 'None' as const },
})

test('a shipped CLI settle lets a Serial Finished successor start', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* activeProject(journal)
    const parentKey = TaskKey.make('task:relay-parent')
    const first = TaskKey.make('task:relay-first')
    const second = TaskKey.make('task:relay-second')
    const why = Rationale.make('The first part is no longer needed.')
    const { key: parentDraftKey, ...draft } = draftFor(project, parentKey, host, host)
    project = (yield* ownerInput(journal, {
      read: project.read, line: 'Task', key: parentDraftKey, move: 'open',
      input: { _tag: 'Partition', ...draft, partition: {
        why: 'Separate the work by purpose.', reviewFit: 'The handoff can be reviewed in one pass.',
        parts: [part(first, 'First part'), part(second, 'Second part', { _tag: 'Serial', after: [first], needs: 'Finished' })],
      } },
    })).state
    project = (yield* staffInput(journal, {
      read: project.read, line: 'Task', key: first, move: 'next', input: {},
    }, session)).state
    project = (yield* staffInput(journal, {
      read: project.read, line: 'Task', key: first, move: 'drop', input: { why },
    }, session)).state
    project = (yield* observeSession(journal, project, session.key, 'Ended')).state
    const dropped = project.tasks.get(first)!
    expect(dropped.phase._tag).toBe('Dropped')
    expect(unsettledAttempt(dropped)).toBe(AttemptNumber.make(1))
    // The Serial Finished successor's admission is Ready, but the unsettled attempt holds it.
    expect(taskAdmission(project, project.tasks.get(second)!)).toBe('Ready')
    expect(observationWaits(project, project.tasks.get(second)!)).toEqual([first])

    const replacement = yield* replacementHost(journal, project)
    project = replacement.state
    // The part's sender is the parent role's staff, so its own live session reports the
    // finding through the shipped CLI; the successor then starts from Sent.
    const token = 'run.' + replacementKey.slice('session:'.length) + '.' + '8'.repeat(64)
    const area = join(dirname(dirname(path)), '.work', 'test', 'project-runs')
    mkdirSync(area, { recursive: true })
    writeFileSync(join(area, replacementKey.slice('session:'.length) + '.json'), JSON.stringify({
      _tag: 'Staff', session: { _tag: 'Session', key: replacementKey },
      verifier: digest(token), proof: digest('test'),
    }))
    const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dirname(dirname(path))), ...args])
    expect(mux('new-session', '-d', '-s', 'boot-' + replacementKey.slice('session:'.length), 'sleep 60').exitCode).toBe(0)
    try {
      const foundFile = join(dirname(dirname(path)), 'found.yaml')
      writeFileSync(foundFile, Bun.YAML.stringify({ _tag: 'Finished', evidence: [artifactQuote] }))
      const out: string[] = []
      const status = yield* Effect.promise(() => runProjectCli(
        ['drop', token, first, '--on=' + project.read, '--file=' + foundFile, '--noguide'],
        {
          cwd: dirname(dirname(path)), env: { ...process.env, ARISTOTELES_TOKEN: token },
          isTTY: true, out: (line) => out.push(line), err: (line) => out.push(line),
        },
      ))
      expect(status).toBe(0)
    } finally {
      mux('kill-server')
    }

    const after = yield* readOpenProject(journal)
    expect(after.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'Finished' } })
    expect(unsettledAttempt(after.tasks.get(first)!)).toBeUndefined()
    expect(observationWaits(after, after.tasks.get(second)!)).toEqual([])
    const picked = (yield* staffInput(journal, {
      read: after.read, line: 'Task', key: second, move: 'next', input: {},
    }, replacement.live)).state
    expect(picked.tasks.get(second)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1 } })
  })))),
  30_000,
)
