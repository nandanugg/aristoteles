import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { projectActCommand } from '../../../../adapters/cli/commands/project.ts'
import { runProjectCli } from '../../../../adapters/cli/project.ts'
import { hostSessionCredentials, openHostSession } from '../../../../adapters/live/host-session.ts'
import { readOpenProject } from '../../../actions/staff-session.ts'
import { Authority, type AuthenticatedActor } from '../../../actions/project.ts'
import { activateTasks, draftFor, send } from '../../../../src/store/task.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { acceptStaffing } from '../../../../src/store/proposal.probe.ts'
import {
  create, open, ownerInput, role, session, staff, staffInput, startSession, subscription, withJournal,
} from '../../../../src/store/project.probe.ts'
import {
  Brief, Name, Rationale, ReadPosition, RelayedActKey, StaffSessionKey, StoredEvent, Summary, TaskKey, Words,
  boundHostSession, relayedRisk, relayedMove, staffedIn, type Of, type Project,
  Staff } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { expectConsistent } from './derivation.probe.ts'

// Review 1 defect D3: the Raised drop branch's early sender check ignored the applied
// relayed act, so the owner's accepted drop of a Raised part was refused WrongActor.
// The relay runs through the shipped act command with the host's own credential, the
// owner accepts from the owner terminal, and the move is the engine's following
// human drop event.

const makerRole = role('maker')
const maker = Schema.decodeUnknownSync(Staff)({
  _tag: 'Staff', key: 'staff:maker', name: 'Maker', roles: [makerRole.key], subagents: { _tag: 'None' },
  model: 'test-model', launch: 'agent', brief: { _tag: 'None' }, why: 'Do the part.', subscription: subscription.key,
  checks: [{ _tag: 'Started' }],
})
const makerSession = StaffSessionKey.make('session:' + '2'.repeat(32))
const parentKey = TaskKey.make('task:sample')
const rootKey = TaskKey.make('task:root')
const first = TaskKey.make('task:first')
const second = TaskKey.make('task:second')
const partAct = RelayedActKey.make('act:part')
const rootAct = RelayedActKey.make('act:root')
const why = (text: string) => Rationale.make(text)
const part = (key: Of<typeof TaskKey>) => ({
  task: key, name: Name.make(String(key)),
  summary: Summary.make({ lead: Words.make('Do the part.'), points: [Words.make('It fits one attempt.')] }),
  brief: Brief.make('Do the part.'),
  stage: 'maker', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, order: { _tag: 'Independent' as const }, why: why('This fits one attempt.'),
})
const partition = {
  why: why('Two sections, one part each.'), reviewFit: why('One review.'),
  parts: [part(first), part(second)] as const,
}
const refusalCode = (result: Result.Result<unknown, { readonly code: string }>) =>
  Result.isFailure(result) ? result.failure.code : undefined
const raised = (project: Project, key: Of<typeof TaskKey>) => project.tasks.get(key)?.phase._tag === 'Raised'
const dropOf = (events: readonly Of<typeof StoredEvent>[], key: Of<typeof TaskKey>) =>
  events.find((event): event is Extract<Of<typeof StoredEvent>, { line: 'Task' }> =>
    event.line === 'Task' && event.key === key && event.from === 'Raised' && event.move === 'drop')

// The project runs with two staff: the bound host serves the host and pipeline roles,
// and the maker serves the part's work role. A part's sender is therefore the maker,
// exactly the case the review found.
const activeProject = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [makerRole])
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[staff.key, staff], [maker.key, maker]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = yield* activateTasks(journal, staffed)
  return (yield* startWork(journal, active)).state
})
const makerLive = (journal: Journal, project: Project) => Effect.gen(function* () {
  const started = yield* startSession(journal, project, {
    key: makerSession, staff: maker.key, address: session.address, staffedIn: staffedIn(project),
  })
  const live = started.state.sessions.get(makerSession)
  if (live?._tag !== 'Live') throw new Error('Expected the maker session to be live')
  return { state: started.state, live }
})
const openParts = (journal: Journal, project: Project) => Effect.gen(function* () {
  // The parent's role staff is the sender of every part it opens, so the maker — not
  // the bound host — is the sender whose actor the drop check compares.
  const { key: draftKey, ...draft } = draftFor(project, parentKey, makerRole)
  return (yield* ownerInput(journal, {
    read: project.read, line: 'Task', key: draftKey, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
})
// The part is Sent under its parent's partition and the maker raises it as too big.
const raisedPart = (journal: Journal, project: Project) => Effect.gen(function* () {
  const opened = yield* openParts(journal, project)
  const makerNow = yield* makerLive(journal, opened)
  const state = (yield* staffInput(journal, {
    read: makerNow.state.read, line: 'Task', key: first, move: 'tooBig',
    input: { reason: 'TooBig', why: why('One part cannot cover both sections.') },
  }, makerNow.live)).state
  if (!raised(state, first)) throw new Error('Expected the raised part')
  return { state, maker: makerNow.live }
})
const raisedRoot = (journal: Journal, project: Project) => Effect.gen(function* () {
  const sent = yield* send(journal, project.read, rootKey)
  const binding = boundHostSession(sent.state)
  if (!binding) throw new Error('Expected the bound host session')
  const state = (yield* staffInput(journal, {
    read: sent.state.read, line: 'Task', key: rootKey, move: 'tooBig',
    input: { reason: 'TooBig', why: why('The root covers too much.') },
  }, binding)).state
  if (!raised(state, rootKey)) throw new Error('Expected the raised root')
  return state
})

// The host credential is the one the shipped CLI authenticates: a fresh host secret for
// the bound session, collected and proved as a host actor.
const hostAuthority = (path: string, journal: Journal, project: Project) => Effect.gen(function* () {
  const binding = boundHostSession(project)
  if (!binding) throw new Error('Expected the bound host session')
  const nonce = yield* openHostSession(dirname(dirname(path)), journal, binding.key)
  const credentials = hostSessionCredentials(dirname(dirname(path)), journal, {
    observe: () => Effect.succeed('Running' as const),
  })
  if (binding.address._tag !== 'Pane') throw new Error('Expected a pane host session')
  const before = process.env.TMUX_PANE
  process.env.TMUX_PANE = binding.address.id
  try {
    const secret = yield* credentials.collect(binding.key, nonce)
    return yield* credentials.authenticate(binding.key, secret)
  } finally {
    if (before === undefined) delete process.env.TMUX_PANE
    else process.env.TMUX_PANE = before
  }
})
const relayDrop = (
  journal: Journal, project: Project, host: Extract<AuthenticatedActor, { _tag: 'Host' }>,
  key: Of<typeof RelayedActKey>, task: Of<typeof TaskKey>, words: string,
) => projectActCommand(journal, 'relay', undefined, project.read, Bun.YAML.stringify({
  key, words,
  move: { _tag: 'Drop', task, why: why('The owner stopped it.'), found: { _tag: 'None' } },
})).pipe(Effect.provideService(Authority, { actor: Effect.succeed(host) }))
const acceptFromOwner = (path: string, key: Of<typeof RelayedActKey>, read: Of<typeof ReadPosition>) => {
  const out: string[] = []
  const err: string[] = []
  return Effect.promise(() => runProjectCli(['act', 'accept', key, '--on=' + read], {
    cwd: dirname(dirname(path)), env: {  }, isTTY: true,
    out: (line) => out.push(line), err: (line) => err.push(line),
  })).pipe(Effect.map((status) => ({ status, out: out.join('\n'), err: err.join('\n') })))
}

test('the owner’s relayed drop of a Raised part is applied as the owner’s own act', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* raisedPart(journal, yield* activeProject(journal))
    expectConsistent(state)
    const host = yield* hostAuthority(path, journal, state)
    const relayed = yield* relayDrop(journal, state, host, partAct, first, 'Stop this part; it is too big.')
    expectConsistent(relayed.state)
    const asked = relayed.state.acts.get(partAct)
    if (asked?.phase._tag !== 'Asked') throw new Error('Expected an open ask')
    expect(relayedRisk(asked.move)._tag).toBe('Risky')
    expect(String(asked.words)).toBe('Stop this part; it is too big.')

    const accepted = yield* acceptFromOwner(path, partAct, relayed.state.read)
    expect(accepted.status).toBe(0)
    expect(accepted.err).toBe('')
    expect(accepted.out).toContain('Committed event')

    const after = yield* readOpenProject(journal)
    expectConsistent(after)
    expect(after.tasks.get(first)?.phase._tag).toBe('Dropped')
    const event = dropOf((yield* journal.eventsAfter(ReadPosition.make(0))), first)
    if (!event) throw new Error('Expected the move drop event')
    expect(event.actor).toEqual({ _tag: 'Human' })
    const act = after.acts.get(partAct)
    if (act?.phase._tag !== 'Applied') throw new Error('Expected the applied act')
    expect(Number(act.phase.in)).toBe(event.number)
    expect(relayedMove(after, event.number, 'Drop')?.key).toBe(partAct)
    for (const mapped of [state, relayed.state, after]) {
      expectConsistent(mapped)
    }
  }))),
))

test('the owner’s relayed drop of a Raised root still drops it', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = yield* raisedRoot(journal, yield* activeProject(journal))
    expectConsistent(state)
    const host = yield* hostAuthority(path, journal, state)
    const relayed = yield* relayDrop(journal, state, host, rootAct, rootKey, 'Stop the whole task.')
    expectConsistent(relayed.state)
    const accepted = yield* acceptFromOwner(path, rootAct, relayed.state.read)
    expect(accepted.status).toBe(0)
    expect(accepted.err).toBe('')

    const after = yield* readOpenProject(journal)
    expectConsistent(after)
    expect(after.tasks.get(rootKey)?.phase._tag).toBe('Dropped')
    const event = dropOf((yield* journal.eventsAfter(ReadPosition.make(0))), rootKey)
    if (!event) throw new Error('Expected the move drop event')
    expect(event.actor).toEqual({ _tag: 'Human' })
    expect(relayedMove(after, event.number, 'Drop')?.key).toBe(rootAct)
    for (const mapped of [state, relayed.state, after]) {
      expectConsistent(mapped)
    }
  }))),
))

test('an unrelayed drop of a Raised part is still refused WrongActor', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* raisedPart(journal, yield* activeProject(journal))
    expectConsistent(state)
    // The owner is not the part's sender, and no applied act names this drop.
    const byOwner = yield* Effect.result(ownerInput(journal, {
      read: state.read, line: 'Task', key: first, move: 'drop',
      input: { why: why('Drop it.'), found: { _tag: 'None' } },
    }))
    expect(refusalCode(byOwner)).toBe('WrongActor')
    // The bound host session is live but is not the part's sender either.
    const binding = boundHostSession(state)
    if (!binding) throw new Error('Expected the bound host session')
    const byHost = yield* Effect.result(staffInput(journal, {
      read: state.read, line: 'Task', key: first, move: 'drop',
      input: { why: why('Drop it.'), found: { _tag: 'None' } },
    }, binding))
    expect(refusalCode(byHost)).toBe('WrongActor')
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  }))),
))

test('the Raised part’s sender still drops it directly', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, maker } = yield* raisedPart(journal, yield* activeProject(journal))
    const dropped = (yield* staffInput(journal, {
      read: state.read, line: 'Task', key: first, move: 'drop',
      input: { why: why('The sender stops it.'), found: { _tag: 'None' } },
    }, maker)).state
    expect(dropped.tasks.get(first)?.phase._tag).toBe('Dropped')
    const event = dropOf((yield* journal.eventsAfter(ReadPosition.make(0))), first)
    if (!event) throw new Error('Expected the direct drop event')
    expect(event.actor).toEqual({ _tag: 'Session', key: makerSession })
  }))),
))
