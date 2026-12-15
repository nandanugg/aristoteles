import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../actions/project.ts'
import { readOpenProject } from '../actions/staff-session.ts'
import {
  Brief, Markdown, Name, Rationale, RelayedActKey, Staff, StaffSessionKey, StoredEvent, Summary, TaskKey, Words,
  boundHostSession, relayedMove, staffedIn, type Of, type Project,
} from '../schema/project.ts'
import type { Journal } from '../services/project.ts'
import {
  create, open, ownerInput, role, session, staff, staffInput, startSession, subscription, withJournal,
} from '../../src/store/project.probe.ts'
import { acceptStaffing } from '../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, send } from '../../src/store/task.probe.ts'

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
const binding = (project: Project) => {
  const current = boundHostSession(project)
  if (!current) throw new Error('Expected the bound host session')
  return current
}

const activeProject = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [makerRole])
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[staff.key, staff], [maker.key, maker]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  return yield* activateTasks(journal, staffed)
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
  const { key: draftKey, ...draft } = draftFor(project, parentKey, makerRole)
  return (yield* ownerInput(journal, {
    read: project.read, line: 'Task', key: draftKey, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
})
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
  const state = (yield* staffInput(journal, {
    read: sent.state.read, line: 'Task', key: rootKey, move: 'tooBig',
    input: { reason: 'TooBig', why: why('The root covers too much.') },
  }, binding(sent.state))).state
  if (!raised(state, rootKey)) throw new Error('Expected the raised root')
  return state
})
const relayDrop = (
  journal: Journal, project: Project,
  key: Of<typeof RelayedActKey>, task: Of<typeof TaskKey>, words: string,
) => submit(journal, {
  read: project.read, line: 'Act', key, move: 'relay',
  input: {
    words: Markdown.make(words),
    move: { _tag: 'Drop', task, why: why('The owner stopped it.'), found: { _tag: 'None' } },
  },
}).pipe(Effect.provideService(Authority, {
  actor: Effect.succeed({ _tag: 'Host' as const, session: binding(project) }),
}))

test('a host’s relayed Drop on a Raised part whose sender is another staff member drops the part as Human in one transaction', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* raisedPart(journal, yield* activeProject(journal))
    const relayed = yield* relayDrop(journal, state, partAct, first, 'Stop this part; it is too big.')
    expect(relayed.event).toMatchObject({ line: 'Act', key: partAct, move: 'relay', actor: { _tag: 'Session', key: binding(state).key } })
    const act = relayed.state.acts.get(partAct)
    if (act?.phase._tag !== 'Applied') throw new Error('Expected an applied act')
    expect(String(act.words)).toBe('Stop this part; it is too big.')
    expect(relayed.state.tasks.get(first)?.phase._tag).toBe('Dropped')
    const event = dropOf(relayed.following, first)
    if (!event) throw new Error('Expected the following drop event')
    expect(event.actor).toEqual({ _tag: 'Human' })
    expect(Number(act.phase.in)).toBe(event.number)
    expect(relayedMove(relayed.state, event.number, 'Drop')?.key).toBe(partAct)

    const after = yield* readOpenProject(journal)
    expect(after.tasks.get(first)?.phase._tag).toBe('Dropped')
    expect(relayedMove(after, event.number, 'Drop')?.key).toBe(partAct)
  }))),
))

test('a host’s relayed Drop on a Raised root task drops the root as Human in one transaction', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = yield* raisedRoot(journal, yield* activeProject(journal))
    const relayed = yield* relayDrop(journal, state, rootAct, rootKey, 'Stop the whole task.')
    expect(relayed.event).toMatchObject({ line: 'Act', key: rootAct, move: 'relay', actor: { _tag: 'Session', key: binding(state).key } })
    const act = relayed.state.acts.get(rootAct)
    if (act?.phase._tag !== 'Applied') throw new Error('Expected an applied act')
    expect(String(act.words)).toBe('Stop the whole task.')
    expect(relayed.state.tasks.get(rootKey)?.phase._tag).toBe('Dropped')
    const event = dropOf(relayed.following, rootKey)
    if (!event) throw new Error('Expected the following drop event')
    expect(event.actor).toEqual({ _tag: 'Human' })
    expect(Number(act.phase.in)).toBe(event.number)
    expect(relayedMove(relayed.state, event.number, 'Drop')?.key).toBe(rootAct)

    const after = yield* readOpenProject(journal)
    expect(after.tasks.get(rootKey)?.phase._tag).toBe('Dropped')
    expect(relayedMove(after, event.number, 'Drop')?.key).toBe(rootAct)
  }))),
))

test('an unrelayed Task.drop by the owner on a Raised part whose sender is a staff member is refused WrongActor', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* raisedPart(journal, yield* activeProject(journal))
    const byOwner = yield* Effect.result(ownerInput(journal, {
      read: state.read, line: 'Task', key: first, move: 'drop',
      input: { why: why('Drop it.'), found: { _tag: 'None' } },
    }))
    expect(refusalCode(byOwner)).toBe('WrongActor')
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  }))),
))

test('an unrelayed Task.drop by the bound host session on a Raised part whose sender is another staff member is refused WrongActor', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* raisedPart(journal, yield* activeProject(journal))
    const byHost = yield* Effect.result(staffInput(journal, {
      read: state.read, line: 'Task', key: first, move: 'drop',
      input: { why: why('Drop it.'), found: { _tag: 'None' } },
    }, binding(state)))
    expect(refusalCode(byHost)).toBe('WrongActor')
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  }))),
))

test('a Raised part’s own sender staff session drops the part directly with that session as actor', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, maker } = yield* raisedPart(journal, yield* activeProject(journal))
    const dropped = yield* staffInput(journal, {
      read: state.read, line: 'Task', key: first, move: 'drop',
      input: { why: why('The sender stops it.'), found: { _tag: 'None' } },
    }, maker)
    expect(dropped.state.tasks.get(first)?.phase._tag).toBe('Dropped')
    const event = dropOf([dropped.event], first)
    if (!event) throw new Error('Expected the direct drop event')
    expect(event.actor).toEqual({ _tag: 'Session', key: makerSession })
  }))),
))
