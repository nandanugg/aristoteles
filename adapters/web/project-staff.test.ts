import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DateTime, Effect, Schema } from 'effect'
import { toChildArray, type VNode } from 'preact'
import { observeSession, readProjectWithHistory, recordStaffCheck, startChild } from '../../core/actions/staff-session.ts'
import { recordTaskCommands } from '../../core/actions/task.ts'
import { staffingRows } from '../../core/derived/project/staff-rows.ts'
import { hostReviewQueue, hostRunningGroups, hostTaskGroups } from '../../core/state/host-review.ts'
import { reviewGroupCards, reviewQueue, sessionList, staffView } from './app/project-staff.ts'
import { roleModel, subagentsWords } from './app/model.ts'
import {
  queuePosition, reviewQueueDetail, reviewQueueOwn, reviewQueueRows, reviewQueueState, reviewQueueWords,
  staffWaitingWords,
} from '../words/project.ts'
import { staffWaitChip } from './app/project-reasons.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, startSession, subscription, withJournal,
} from '../../src/store/project.probe.ts'
import { maker } from '../../src/store/staff-session.probe.ts'
import { cliProposal, proposeStaffing, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { staffAuthorityOf } from '../../src/store/question.probe.ts'
import {
  activateTasks, commandOutcomes, promptDirection, resultInput, send, taskKey, toWorking,
} from '../../src/store/task.probe.ts'
import type { Journal } from '../../core/services/project.ts'
import {
  Address, Direction, ProposalKey, Rationale, ReadPosition, Staff, StaffingPlan, StaffSessionKey, TaskKey,
  guidanceOfProject, rememberProjectGuidance, staffCheckOrder, staffedIn, type LiveSession, type Of, type Project,
} from '../../core/schema/project.ts'

test('staff screen derives one row for each project role, including roles sharing staff', () =>
  withJournal(async (path) => {
    const committed = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      return yield* create(journal)
    })))
    const project = committed.state
    const rows = staffingRows(project)
    const roles = [project.roles.host, project.roles.pipeline, ...project.roles.work.values()]
    expect(rows.map(({ role }) => role.key)).toEqual(roles.map((role) => role.key))
    expect(new Set(rows.map(({ role }) => role.key)).size).toBe(roles.length)
    expect(rows.filter((row) => row._tag === 'Staffed').length).toBe(2)
  }))

test('a review assigned to staff with its own subagents is not a host group', () =>
  withJournal(async (path) => {
    const committed = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const working = yield* toWorking(journal, promptDirection)
      const reported = yield* staffInput(journal, {
        ...resultInput(working.state.read), read: working.state.read,
      })
      const queued = yield* commandOutcomes(journal, reported.state.read)
      return yield* startChild(journal, queued.state, taskKey, session, 'Review')
    })))
    const project = committed.state
    expect(project.tasks.get(taskKey)?.phase._tag).toBe('Reviewing')
    // The fixture's only staff is the host with two subagents: its review is its own, not a
    // hosted group, so neither half of the host derivation may list it.
    expect(hostRunningGroups(project)).toEqual([])
    expect(hostTaskGroups(project)).toEqual([])
  }))

// A host with two slots and a maker role whose reviewer has none, so its review is hosted.
const hostStaff = Schema.decodeUnknownSync(Staff)({ ...staff, roles: [host.key],
  subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] } })
const pipelineStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:pipeline', roles: [pipeline.key],
  subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] } })
const queueStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:queue', roles: [maker.key],
  subagents: { _tag: 'None' } })
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)
const staged = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [
    ...[1, 2, 3, 4].map((index) => ({ name: 'Stage ' + index, role: host.key, reviewer: maker.key })),
    { name: 'Maker work', role: maker.key, reviewer: host.key },
    { name: 'Maker review', role: maker.key, reviewer: maker.key },
  ]),
})

const ready = (path: string) => Effect.gen(function* () {
  const journal = yield* open(path)
  const created = yield* create(journal, [maker], hostStaff)
  const plan = {
    staff: new Map([[hostStaff.key, hostStaff], [pipelineStaff.key, pipelineStaff], [queueStaff.key, queueStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  }
  const staffingKey = ProposalKey.make('proposal:staffing-ready')
  const proposed = yield* proposeStaffing(journal, created.state, plan, staffingKey)
  const staffed = (yield* cliProposal(journal, proposed.state, {
    line: 'Proposal', key: staffingKey, move: 'submit',
    input: { value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } },
  })).state
  const started = yield* activateTasks(journal, staffed, staged)
  const live = started.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Missing bound host session')
  return { journal, project: started, live }
})

// A factory returns the component's own node; a test that reads the rendered page calls the
// top-level component once, so the tree below it is the drawn tree.
const rendered = (node: VNode): unknown =>
  typeof node.type === 'function'
    ? (node.type as unknown as (props: Record<string, unknown>) => unknown)(node.props)
    : node

// The terminal controls a view draws, counted by the session each one opens. Function
// components are called so the count sees what the page draws, not the component nodes.
const terminalControls = (view: VNode): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>()
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { for (const item of node) walk(item); return }
    if (node === null || typeof node !== 'object') return
    const vnode = node as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function') {
      walk((vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props))
      return
    }
    const terminalFor = vnode.props?.['data-terminal-for']
    if (typeof terminalFor === 'string') counts.set(terminalFor, (counts.get(terminalFor) ?? 0) + 1)
    walk(toChildArray(vnode.props?.children ?? []))
  }
  walk(view)
  return counts
}

// The thread cards a view draws, keyed by the session each one names.
const threadCards = (view: VNode): ReadonlyMap<string, string> => {
  const found = new Map<string, string>()
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { for (const item of node) walk(item); return }
    if (node === null || typeof node !== 'object') return
    const vnode = node as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function') {
      walk((vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props))
      return
    }
    const threadFor = vnode.props?.['data-thread-for']
    const threadId = vnode.props?.['data-thread-id']
    if (typeof threadFor === 'string' && typeof threadId === 'string') found.set(threadFor, threadId)
    walk(toChildArray(vnode.props?.children ?? []))
  }
  walk(view)
  return found
}

// One live session appears on every role its staff serves and in the Sessions list; only the
// Sessions list offers the terminal, so the same session never shows the same control twice.
test('the staff screen offers one terminal control for each session with a pane', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project } = yield* ready(path)
    const { history } = yield* readProjectWithHistory(journal)
    const open = [...project.sessions.values()].filter((item) =>
      (item._tag === 'Live' || item._tag === 'Paused') && item.address._tag === 'Pane')
    expect(open.length).toBeGreaterThan(0)
    const controls = terminalControls(staffView({ project, history, events: [], openTerminal: () => {} }))
    expect([...controls.keys()].sort()).toEqual(open.map((item) => item.key).sort())
    expect(open.map((item) => controls.get(item.key))).toEqual(open.map(() => 1))
  })))))

test('a thread session shows its thread id and no terminal control', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project } = yield* ready(path)
    const { history: pageHistory } = yield* readProjectWithHistory(journal)
    const key = StaffSessionKey.make('session:' + '3'.repeat(32))
    const thread = Address.Thread.make('9f1e4b1c-2a3d-4e5f-8a9b-0c1d2e3f4a5b')
    const environment = Address.Environment.make('environment-1')
    const started = yield* startSession(journal, project, {
      key, staff: queueStaff.key, address: { _tag: 'Thread', thread, environment }, staffedIn: staffedIn(project),
    })
    const threadLive = started.state.sessions.get(key)
    if (threadLive?._tag !== 'Live') throw new Error('Expected the thread session')
    const task = TaskKey.make('task:thread-work')
    let state = (yield* send(journal, started.state.read, task, maker, host)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(task), move: 'next', input: {} }, threadLive)).state
    const working = staffView({ project: state, history: pageHistory, events: [], openTerminal: () => {} })
    expect(renderedText(working)).toContain('Current work · ')
    state = (yield* ownerInput(journal, { read: state.read, line: 'Task', key: task, move: 'drop',
      input: { why: Rationale.make('The owner ends the session.') } })).state
    const immediate = staffView({ project: state, history: pageHistory, events: [], openTerminal: () => {} })
    expect(renderedText(immediate)).not.toContain("hasn't stopped")
    const history = yield* journal.eventsAfter(ReadPosition.make(0))
    const aged = history.map((event) => event.line === 'Task' && event.key === task && event.move === 'stop'
      ? { ...event, at: DateTime.makeUnsafe(event.at.epochMilliseconds - 11 * 60_000) } : event)
    const view = staffView({ project: state, history: pageHistory, events: aged, openTerminal: () => {} })
    expect(terminalControls(view).has(key)).toBe(false)
    expect(threadCards(view).get(key)).toBe(environment + '/' + thread)
    expect(renderedText(view)).toContain("hasn't stopped — stop it in T3 Code")
    expect(renderedText(view)).toContain('Open in T3 Code')
  })))))

// Send a root task, start it, report it and record the owner's command outcomes, leaving it
// waiting for its hosted review.
const queued = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession) =>
  Effect.gen(function* () {
    let state = (yield* send(journal, project.read, key, host, maker)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {} }, live)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {
      attempt: 1, answer: 'Result',
      files: [{ path: key + '.txt', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } }, live)).state
    return (yield* recordTaskCommands(journal, key, state.read, [])).state
  })

// The position spans the Task groups card renders, as text.
const places = (project: Project): readonly string[] => {
  const card = rendered(reviewGroupCards({ project })) as VNode
  return (toChildArray(card.props.children) as Array<VNode | string>)
    .filter((item): item is VNode => typeof item !== 'string')
    .map((item) => {
      const head = toChildArray(item.props.children)[0] as VNode
      const place = toChildArray(head.props.children)[0] as VNode
      return toChildArray(place.props.children).join('')
    })
}

test('a waiting task group prints its queue rank, never the assignment event number', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project, live } = yield* ready(path)
    const key = TaskKey.make('task:queue')
    const state = yield* queued(journal, project, key, live)
    const [group] = hostTaskGroups(state)
    // The group's own position is the waiting member's queuedIn, an event number.
    expect(group?.position).toBeGreaterThan(1)
    expect(places(state)).toEqual(['#1'])
  })))))

// The text a VNode tree renders, including function components.
const renderedText = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(renderedText).join('')
  if (node !== null && typeof node === 'object') {
    const vnode = node as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function')
      return renderedText((vnode.type as (props: Record<string, unknown>) => unknown)(vnode.props))
    return renderedText(vnode.props?.children ?? '')
  }
  return ''
}

const childrenOf = (node: VNode): readonly VNode[] =>
  (toChildArray((node.props as Record<string, unknown>).children ?? []) as unknown[])
    .filter((item): item is VNode => item !== null && typeof item === 'object')

// The staff check status pills a view draws: their classes, visible words and hover title.
// Function components are called so the walk sees what the page draws.
const staffCheckPills = (view: VNode): ReadonlyArray<{
  readonly classes: string
  readonly text: string
  readonly title: string
}> => {
  const found: Array<{ classes: string; text: string; title: string }> = []
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { for (const item of node) walk(item); return }
    if (node === null || typeof node !== 'object') return
    const vnode = node as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function') {
      walk((vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props))
      return
    }
    const props = vnode.props ?? {}
    const classes = typeof props.class === 'string' ? props.class
      : typeof props.className === 'string' ? props.className : ''
    if (classes.split(/\s+/).includes('staff-check')) {
      found.push({
        classes,
        text: renderedText(vnode).trim(),
        title: typeof props.title === 'string' ? props.title : '',
      })
    }
    walk(toChildArray(props.children ?? []))
  }
  walk(view)
  return found
}

// The queue rows the Review queue card renders: its data and its visible cells.
const queueRows = (project: Project, you?: Staff): ReadonlyArray<{
  readonly entry: string
  readonly rank: string
  readonly state: string
  readonly cells: readonly string[]
}> => {
  const list = rendered(reviewQueue({ project, you })) as VNode
  return childrenOf(list).map((item) => {
    const props = item.props as Record<string, unknown>
    return {
      entry: props['data-queue-entry'] as string,
      rank: props['data-rank'] as string,
      state: props['data-state'] as string,
      cells: childrenOf(item).map(renderedText),
    }
  })
}

// The place span the Task groups card renders for its running group.
const runningGroupPlace = (project: Project): string => {
  const card = rendered(reviewGroupCards({ project })) as VNode
  const groups = (toChildArray(card.props.children) as unknown[])
    .filter((item): item is VNode => item !== null && typeof item === 'object')
  const running = groups.find((item) => (item.props as Record<string, unknown>)['data-state'] === 'Running')
  if (running === undefined) return ''
  const head = childrenOf(running)[0]
  if (head === undefined) return ''
  const place = childrenOf(head)[0]
  return place === undefined ? '' : renderedText(place)
}

test('the page and work wait list one ordered review queue with each entry’s neighbours', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const plan = {
      staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    }
    const key = TaskKey.make('task:queue')
    const proposal = ProposalKey.make('proposal:queue')
    let state = yield* queued(journal, base, key, live)
    state = (yield* proposeStaffing(journal, state, plan, proposal)).state
    state = (yield* cliProposal(journal, state, {
      line: 'Proposal', key: proposal, move: 'submit',
      input: { value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } },
    })).state
    const queue = hostReviewQueue(state)
    const rawRows = reviewQueueRows(state)
    expect(Object.keys(rawRows[0]!).sort()).toEqual(['_tag', 'next', 'previous', 'role', 'task'])
    expect(Object.keys(rawRows[1]!).sort()).toEqual(['_tag', 'next', 'previous', 'proposal', 'subject'])
    const expected = rawRows.map((row, index) => ({
      entry: row._tag === 'Task' ? row.task.key : row.proposal.key,
      rank: queuePosition(index),
      state: reviewQueueState(row),
      name: row._tag === 'Task' ? String(row.task.name) : row.proposal.subject.value._tag + ' proposal',
      detail: String(reviewQueueDetail(state, row)),
      own: reviewQueueOwn(state, row, hostStaff),
    }))
    const rows = queueRows(state, hostStaff)
    expect(rows.map(({ entry }) => entry))
      .toEqual(queue.map((entry) => entry._tag === 'Task' ? entry.task.key : entry.proposal.key))
    expect(rows.map(({ rank, state }) => ({ rank, state })))
      .toEqual(expected.map(({ rank, state }) => ({ rank, state })))
    // The visible page cells carry the same rank, state, name, detail and own-work marker as
    // the rows `work wait` prints; the proposal row is not just the task-name shape.
    expect(rows.map(({ cells }) => cells)).toEqual(expected.map(({ rank, state, name, detail, own }) => [
      '#' + rank, state, name, detail, ...(own ? ['<- you'] : []),
    ]))
    expect(rows[0]?.cells).toEqual(['#1', 'Waiting', 'First work', 'host', '<- you'])
    const proposalRow = rows[1]
    expect(proposalRow?.cells).toEqual(['#2', 'Waiting', 'Staffing proposal', 'Onboarding'])
    expect(expected.find(({ entry }) => entry === proposal))
      .toMatchObject({ state: 'Waiting', name: 'Staffing proposal', detail: 'Onboarding', own: false })
    const cli = staffWaitingWords(state, hostStaff).filter((row) => row.startsWith('Review queue · ')).map(String)
    expect(cli).toEqual(reviewQueueWords(state, hostStaff).map((row) => 'Review queue · ' + row))
    expect(cli.some((row) => row.includes('1. Waiting · First work · host · <- you'))).toBe(true)
    // The owner proposed the staffing plan and the host only reviews it, so neither the page
    // nor `work wait` marks that row for the host.
    expect(cli.some((row) => row.includes('2. Waiting · Staffing proposal · Onboarding'))).toBe(true)
    expect(cli.some((row) => row.includes('<- you') && row.includes('Staffing proposal'))).toBe(false)
    expect(rows.map(({ cells }) => cells.includes('<- you')))
      .toEqual(reviewQueueWords(state, hostStaff).map((row) => String(row).includes('<- you')))
  })))),
)

test('the queue marks the host’s own task and proposal, never the rows it reviews', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const plan = {
      staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    }
    const own = TaskKey.make('task:own')
    const reviewed = ProposalKey.make('proposal:reviewed')
    const proposed = ProposalKey.make('proposal:proposed')
    // The host's own task: its role is the host's, and the maker reviews it.
    let state = yield* queued(journal, base, own, live)
    // A reviewer's proposal: the owner proposes the staffing plan the host reviews.
    state = (yield* proposeStaffing(journal, state, plan, reviewed)).state
    state = (yield* cliProposal(journal, state, {
      line: 'Proposal', key: reviewed, move: 'submit',
      input: { value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } },
    })).state
    // The host's own proposal: it proposes a direction the host then reviews.
    const ownDirection = Schema.decodeUnknownSync(Direction)({
      ...promptDirection, name: 'Host direction', brief: 'Guide the host review.',
    })
    state = (yield* cliProposal(journal, state, {
      line: 'Proposal', key: proposed, move: 'open',
      input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: ownDirection },
    }, staffAuthorityOf(live))).state
    state = (yield* cliProposal(journal, state, {
      line: 'Proposal', key: proposed, move: 'submit', input: { value: ownDirection },
    }, staffAuthorityOf(live))).state
    const rows = reviewQueueRows(state)
    const ownTask = rows.find((row) => row._tag === 'Task' && row.task.key === own)
    const reviewedProposal = rows.find((row) => row._tag === 'Proposal' && row.proposal.key === reviewed)
    const proposedProposal = rows.find((row) => row._tag === 'Proposal' && row.proposal.key === proposed)
    if (ownTask === undefined || reviewedProposal === undefined || proposedProposal === undefined)
      throw new Error('Missing queue row')
    expect(reviewQueueOwn(state, ownTask, hostStaff)).toBe(true)
    expect(reviewQueueOwn(state, proposedProposal, hostStaff)).toBe(true)
    expect(reviewQueueOwn(state, reviewedProposal, hostStaff)).toBe(false)
    // The page and `work wait` mark exactly the same entries for the same caller.
    const page = new Map(queueRows(state, hostStaff).map(({ entry, cells }) => [entry, cells.includes('<- you')]))
    const cli = reviewQueueWords(state, hostStaff).map(String)
    const keyOf = (row: (typeof rows)[number]) => row._tag === 'Task' ? row.task.key : row.proposal.key
    const words = new Map(rows.map((row, index) => [keyOf(row), cli[index]!.includes('<- you')]))
    expect(page).toEqual(words)
    expect(page.get(own)).toBe(true)
    expect(page.get(proposed)).toBe(true)
    expect(page.get(reviewed)).toBe(false)
  })))),
)

test('a host reviewing another worker’s task sees no <- you', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base } = yield* ready(path)
    const other = TaskKey.make('task:other')
    // The maker serves the task's role and works it in its own session; the host only reviews it.
    const workerSession = yield* startSession(journal, base, {
      key: StaffSessionKey.make('session:queue-worker'), staff: queueStaff.key,
      address: session.address, staffedIn: staffedIn(base),
    })
    let state = workerSession.state
    const worker = state.sessions.get(StaffSessionKey.make('session:queue-worker'))
    if (worker?._tag !== 'Live') throw new Error('Missing maker session')
    state = (yield* send(journal, state.read, other, maker, maker)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(other), move: 'next', input: {} }, worker)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(other), move: 'next', input: {
      attempt: 1, answer: 'Result',
      files: [{ path: other + '.txt', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } }, worker)).state
    state = (yield* recordTaskCommands(journal, other, state.read, [])).state
    const [row] = reviewQueueRows(state)
    if (row?._tag !== 'Task') throw new Error('Missing task queue row')
    expect(reviewQueueOwn(state, row, hostStaff)).toBe(false)
    expect(queueRows(state, hostStaff)[0]?.cells).toEqual(['#1', 'Waiting', 'First work', 'maker'])
    expect(reviewQueueWords(state, hostStaff).map(String)[0]).toBe('1. Waiting · First work · maker')
    expect(queueRows(state, hostStaff)[0]?.cells).not.toContain('<- you')
  })))),
)

test('the task groups card shows the running group’s queue rank', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const plan = {
      staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    }
    const key = TaskKey.make('task:running')
    const proposal = ProposalKey.make('proposal:after-running')
    let state = yield* queued(journal, base, key, live)
    state = (yield* startChild(journal, state, key, live, 'Review')).state
    state = (yield* proposeStaffing(journal, state, plan, proposal)).state
    state = (yield* cliProposal(journal, state, {
      line: 'Proposal', key: proposal, move: 'submit',
      input: { value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } },
    })).state
    const rows = reviewQueueRows(state)
    const running = rows.findIndex((row) => row._tag === 'Task' && row.task.key === key)
    expect(running).toBe(0)
    const runningRow = rows[running]
    if (runningRow?._tag !== 'Task') throw new Error('Missing running task queue row')
    expect(reviewQueueState(runningRow)).toBe('Running')
    expect(runningGroupPlace(state)).toBe('#' + queuePosition(running))
    const later = rows.findIndex((row) => row._tag === 'Proposal' && row.proposal.key === proposal)
    expect(later).toBe(1)
    const proposalRow = rows[later]
    if (proposalRow?._tag !== 'Proposal') throw new Error('Missing proposal queue row')
    expect(reviewQueueState(proposalRow)).toBe('Waiting')
    expect(proposalRow.proposal.subject.value._tag).toBe('Staffing')
    expect(String(reviewQueueDetail(state, proposalRow))).toBe('Onboarding')
  })))),
)

// The words the staff chip renders, or an empty string when it shows nothing.
const chipText = (node: ReturnType<typeof staffWaitChip>): string => renderedText(node)

test('a staff card names no session or a paused session, and nothing when ready', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project } = yield* ready(path)
    // Ready: the host is live and has free slots, so the card adds no reason chip.
    expect(chipText(staffWaitChip({ project, staff: hostStaff }))).toBe('')
    // The maker reviewer has no session at all.
    expect(chipText(staffWaitChip({ project, staff: queueStaff }))).toBe('No session')
    const paused = (yield* observeSession(journal, project, session.key, 'Paused')).state
    expect(chipText(staffWaitChip({ project: paused, staff: hostStaff }))).toBe('Session paused')
  })))))

test('staff cards show subagents Present count, subagent model and the model for each role', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const boss = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:boss', name: 'Boss',
      model: 'parent-model',
      roles: [host.key, pipeline.key, maker.key],
      subagents: { _tag: 'Present', count: 2, model: 'child-model', roles: [host.key, pipeline.key] } })
    const created = (yield* create(journal, [maker], boss)).state
    const { history } = yield* readProjectWithHistory(journal)
    const view = staffView({ project: created, history, events: [], openTerminal: () => {} })
    expect(roleModel(boss, host.key)).toBe('child-model')
    expect(roleModel(boss, maker.key)).toBe('parent-model')
    expect(subagentsWords(created, boss)).toBe('2 · child-model · host, pipeline')
    const text = renderedText(view)
    expect(text).toContain('2 · child-model · host, pipeline')
    expect(text).toContain('child-model')
    expect(text).toContain('parent-model')
  })))),
)

test('staff cards and session rows show the check pill: partial count with open checks, Ready when every check is recorded', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const { history } = yield* readProjectWithHistory(journal)
    const total = staffCheckOrder.length
    let events = yield* journal.eventsAfter(ReadPosition.make(0))
    const viewOf = (project: Project) => staffView({ project, history, events, openTerminal: () => {} })
    const sessionsOf = (project: Project) => sessionList({ project, history, events, openTerminal: () => {} })
    let state = base

    // Stored opening/trial checks are already present: the host has Started and Watched,
    // the two trial-tested staff have Started. No pill shows a zero count.
    const initial = staffCheckPills(viewOf(state))
    const initialHost = initial.filter((pill) => pill.text === `2 of ${total} checks`)
    const initialTrial = initial.filter((pill) => pill.text === `1 of ${total} checks`)
    expect(initial).toHaveLength(initialHost.length + initialTrial.length)
    expect(initialHost).toHaveLength(2)
    for (const pill of initialHost) {
      const classes = pill.classes.split(/\s+/)
      expect(classes).toContain('partial')
      expect(classes).not.toContain('ready')
      expect(classes).not.toContain('reject')
      expect(pill.title).toBe('Open checks: Answered, Stopped, Metered')
    }
    expect(initialTrial).toHaveLength(2)
    expect(initial.some((pill) => pill.text.includes('0 of'))).toBe(false)

    // A live check event adds Answered to the host's stored checks.
    const answered = yield* recordStaffCheck(journal, state, live.key, { _tag: 'Answered' })
    if (answered === null) throw new Error('Expected a new staff check fact')
    state = answered.state
    events = yield* journal.eventsAfter(ReadPosition.make(0))
    // A check already stored at the opening is not recorded again.
    expect(yield* recordStaffCheck(journal, state, live.key, { _tag: 'Started' })).toBeNull()
    const partial = staffCheckPills(viewOf(state))
    const partialHost = partial.filter((pill) => pill.text === `3 of ${total} checks`)
    expect(partialHost).toHaveLength(2)
    for (const pill of partialHost) {
      expect(pill.classes.split(/\s+/)).toContain('partial')
      expect(pill.title).toBe('Open checks: Stopped, Metered')
    }
    expect(partial.filter((pill) => pill.text === `1 of ${total} checks`)).toHaveLength(2)
    const partialSessions = staffCheckPills(sessionsOf(state))
    expect(partialSessions).toHaveLength(1)
    for (const pill of partialSessions) {
      expect(pill.text).toBe(`3 of ${total} checks`)
      expect(pill.classes.split(/\s+/)).toContain('partial')
      expect(pill.title).toBe('Open checks: Stopped, Metered')
    }

    // Every StaffCheck member: the host card and its session rows turn green Ready, while
    // the trial staff keep their yellow partial count.
    for (const tag of ['Stopped', 'Metered'] as const) {
      const checked = yield* recordStaffCheck(journal, state, live.key, { _tag: tag })
      if (checked === null) throw new Error('Expected a new staff check fact')
      state = checked.state
      events = yield* journal.eventsAfter(ReadPosition.make(0))
    }
    const done = staffCheckPills(viewOf(state))
    const readyPills = done.filter((pill) => pill.text === 'Ready')
    expect(readyPills).toHaveLength(2)
    for (const pill of readyPills) {
      const classes = pill.classes.split(/\s+/)
      expect(classes).toContain('ready')
      expect(classes).not.toContain('partial')
      expect(pill.title).toBe(`All ${total} checks recorded`)
    }
    expect(done.filter((pill) => pill.text === `1 of ${total} checks`)).toHaveLength(2)
    expect(done.some((pill) => pill.text.includes('0 of'))).toBe(false)
    const readySessions = staffCheckPills(sessionsOf(state))
    expect(readySessions).toHaveLength(1)
    for (const pill of readySessions) {
      expect(pill.text).toBe('Ready')
      expect(pill.classes.split(/\s+/)).toContain('ready')
    }
  })))),
)

test('a staff with no check facts renders no pill on the staff view or its session rows', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base } = yield* ready(path)
    const { history } = yield* readProjectWithHistory(journal)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const guidance = new Map(guidanceOfProject(base))
    for (const [key, value] of guidance) {
      if (value._tag !== 'Staffing') continue
      const staff = new Map([...value.staff].map(([staffKey, member]) => [
        staffKey, { ...member, checks: [] } as unknown as Staff,
      ]))
      guidance.set(key, { ...value, staff })
    }
    const project = rememberProjectGuidance({ ...base }, guidance)
    for (const view of [
      staffView({ project, history, events, openTerminal: () => {} }),
      sessionList({ project, history, events, openTerminal: () => {} }),
    ]) {
      expect(staffCheckPills(view)).toEqual([])
      expect(renderedText(view)).not.toContain('0 of')
    }
  })))))

test('the staff check pill styles Ready green and the derived count yellow, never red', () => {
  const css = readFileSync(join(import.meta.dir, 'app', 'style.css'), 'utf8')
  const partial = css.match(/\.chip\.staff-check\s*\{([^}]*)\}/)?.[1] ?? ''
  expect(partial).toContain('var(--amber)')
  expect(partial).toContain('var(--amber-tint)')
  expect(partial).not.toContain('--reject')
  const ready = css.match(/\.chip\.staff-check\.ready\s*\{([^}]*)\}/)?.[1] ?? ''
  expect(ready).toContain('var(--accept)')
  expect(ready).toContain('var(--accept-tint)')
  expect(ready).not.toContain('--reject')
  expect(css).toMatch(/\.staff-sessions \.staff-check\s*\{[^}]*flex:\s*none/)
  const onboarding = readFileSync(join(import.meta.dir, 'app', 'onboarding.css'), 'utf8')
  const onboardingPartial = onboarding.match(/\.onboarding-next \.staff-check-state\.partial\s*\{([^}]*)\}/)?.[1] ?? ''
  expect(onboardingPartial).toContain('var(--amber)')
  expect(onboardingPartial).toContain('var(--amber-tint)')
  expect(onboardingPartial).not.toContain('--reject')
  const onboardingReady = onboarding.match(/\.onboarding-next \.staff-check-state\.ready\s*\{([^}]*)\}/)?.[1] ?? ''
  expect(onboardingReady).toContain('var(--accept)')
  expect(onboardingReady).toContain('var(--accept-tint)')
  expect(onboardingReady).not.toContain('--reject')
})

