import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { toChildArray, type VNode } from 'preact'
import { observeSession, startChild } from '../../core/actions/staff-session.ts'
import { recordTaskCommands } from '../../core/actions/task.ts'
import { staffingRows } from '../../core/derived/project/staff-rows.ts'
import { hostReviewQueue, hostRunningGroups, hostTaskGroups } from '../../core/state/host-review.ts'
import { noHistory } from '../../core/state/history.ts'
import { paneAddress } from './app/model.ts'
import { ReviewGroupCards, ReviewQueue, StaffView } from './app/project-staff.ts'
import {
  reviewQueueDetail, reviewQueueRows, reviewQueueState, reviewQueueWords, staffWaitingWords,
} from '../words/project.ts'
import { StaffWaitChip } from './app/project-reasons.ts'
import {
  create, host, open, pipeline, session, staff, staffInput, subscription, withJournal,
} from '../../src/store/project.probe.ts'
import { maker } from '../../src/store/staff-session.probe.ts'
import { acceptStaffing, cliProposal, proposeStaffing } from '../../src/store/proposal.probe.ts'
import { startWork } from '../../src/store/project-activation.probe.ts'
import {
  activateTasks, commandOutcomes, promptDirection, resultInput, send, taskKey, toWorking,
} from '../../src/store/task.probe.ts'
import type { Journal } from '../../core/services/project.ts'
import {
  Direction, ProposalKey, Rationale, Staff, StaffingPlan, TaskKey, refuse, type LiveSession, type Of, type Project,
} from '../../core/schema/project.ts'

test('staff screen derives one row for each project role, including roles sharing staff', () =>
  withJournal(async (path) => {
    const committed = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      return yield* create(journal)
    })))
    const project = committed.state
    const rows = staffingRows(project)
    expect(rows.map(({ role }) => role.key)).toEqual([...project.roles.keys()])
    expect(new Set(rows.map(({ role }) => role.key)).size).toBe(project.roles.size)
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
const hostStaff = Schema.decodeUnknownSync(Staff)({ ...staff, roles: [host.key], subagents: 2 })
const pipelineStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:pipeline', roles: [pipeline.key], subagents: 1 })
const queueStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:queue', roles: [maker.key], subagents: 0 })
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)
const staged = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  stages: [1, 2, 3, 4].map((index) => ({ ...promptDirection.stages[0], name: 'Stage ' + index, role: host.key })),
})

const ready = (path: string) => Effect.gen(function* () {
  const journal = yield* open(path)
  const created = yield* create(journal, [maker], hostStaff)
  const staffed = yield* acceptStaffing(journal, created.state, {
    staff: new Map([[hostStaff.key, hostStaff], [pipelineStaff.key, pipelineStaff], [queueStaff.key, queueStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = yield* activateTasks(journal, staffed, staged)
  const started = yield* startWork(journal, active)
  const live = started.state.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Missing bound host session')
  return { journal, project: started.state, live }
})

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
    const target = vnode.props?.['data-terminal-for']
    if (typeof target === 'string') counts.set(target, (counts.get(target) ?? 0) + 1)
    walk(toChildArray(vnode.props?.children ?? []))
  }
  walk(view)
  return counts
}

// One live session appears on every role its staff serves and in the Sessions list; only the
// Sessions list offers the terminal, so the same session never shows the same control twice.
test('the staff screen offers one terminal control for each session with a pane', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { project } = yield* ready(path)
    const open = [...project.sessions.values()].filter((item) => paneAddress(item) !== undefined)
    expect(open.length).toBeGreaterThan(0)
    const controls = terminalControls(StaffView({
      project, history: noHistory, events: [],
      submit: async () => Result.fail(refuse('Unavailable', Rationale.make('The staff test never submits.'))),
      markerFiles: async () => { throw new Error('The staff test never reads activation files.') },
      openTerminal: () => {}, openDirection: () => {}, go: () => {},
    }))
    expect([...controls.keys()].sort()).toEqual(open.map((item) => item.key).sort())
    expect(open.map((item) => controls.get(item.key))).toEqual(open.map(() => 1))
  })))))

// Send a root task, start it, report it and record the owner's command outcomes, leaving it
// waiting for its hosted review.
const queued = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession) =>
  Effect.gen(function* () {
    let state = (yield* send(journal, project.read, key, host, maker)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {} }, live)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {
      attempt: 1, summary: 'Result',
      files: [{ path: key + '.txt', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } }, live)).state
    return (yield* recordTaskCommands(journal, key, state.read, [])).state
  })

// The position spans the Task groups card renders, as text.
const places = (project: Project): readonly string[] => {
  const card = ReviewGroupCards({ project }) as VNode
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

// The queue rows the Review queue card renders: its data and its visible cells.
const queueRows = (project: Project): ReadonlyArray<{
  readonly entry: string
  readonly rank: string
  readonly state: string
  readonly previous: string
  readonly next: string
  readonly cells: readonly string[]
}> => {
  const list = ReviewQueue({ project }) as VNode
  return childrenOf(list).map((item) => {
    const props = item.props as Record<string, unknown>
    return {
      entry: props['data-queue-entry'] as string,
      rank: props['data-rank'] as string,
      state: props['data-state'] as string,
      previous: props['data-previous'] as string,
      next: props['data-next'] as string,
      cells: childrenOf(item).map(renderedText),
    }
  })
}

// The place span the Task groups card renders for its running group.
const runningGroupPlace = (project: Project): string => {
  const card = ReviewGroupCards({ project }) as VNode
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
    const position = (value: number | null) => value === null ? 'none' : String(value)
    const rawRows = reviewQueueRows(state)
    expect(Object.keys(rawRows[0]!).sort()).toEqual(['_tag', 'next', 'previous', 'role', 'task'])
    expect(Object.keys(rawRows[1]!).sort()).toEqual(['_tag', 'next', 'previous', 'proposal', 'subject'])
    const expected = rawRows.map((row, index) => ({
      entry: row._tag === 'Task' ? row.task.key : row.proposal.key,
      rank: String(index + 1),
      state: reviewQueueState(row),
      name: row._tag === 'Task' ? String(row.task.name) : row.proposal.subject.value._tag + ' proposal',
      detail: String(reviewQueueDetail(state, row)),
      previous: position(row.previous),
      next: position(row.next),
    }))
    const rows = queueRows(state)
    expect(rows.map(({ entry }) => entry))
      .toEqual(queue.map((entry) => entry._tag === 'Task' ? entry.task.key : entry.proposal.key))
    expect(rows.map(({ rank, state, previous, next }) => ({ rank, state, previous, next })))
      .toEqual(expected.map(({ rank, state, previous, next }) => ({ rank, state, previous, next })))
    // The visible page cells carry the same rank, state, name, detail and links as the rows
    // `work wait` prints; the proposal row is not just the task-name shape.
    expect(rows.map(({ cells }) => cells)).toEqual(expected.map(({ rank, state, name, detail, previous, next }) => [
      '#' + rank, state, name, detail, `previous ${previous} · next ${next}`,
    ]))
    expect(rows[0]?.cells.slice(0, 4)).toEqual(['#1', 'Waiting', 'First work', 'host'])
    const proposalRow = rows[1]
    expect(proposalRow?.cells.slice(0, 4)).toEqual(['#2', 'Waiting', 'Staffing proposal', 'Onboarding'])
    expect(expected.find(({ entry }) => entry === proposal))
      .toMatchObject({ state: 'Waiting', name: 'Staffing proposal', detail: 'Onboarding' })
    const cli = staffWaitingWords(state, hostStaff).filter((row) => row.startsWith('Review queue · ')).map(String)
    expect(cli).toEqual(reviewQueueWords(state).map((row) => 'Review queue · ' + row))
    expect(cli.some((row) => row.includes('1. Waiting · First work · host'))).toBe(true)
    expect(cli.some((row) => row.includes('2. Waiting · Staffing proposal · Onboarding'))).toBe(true)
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
    expect(runningGroupPlace(state)).toBe('#' + (running + 1))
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
const chipText = (node: ReturnType<typeof StaffWaitChip>): string =>
  node === null ? '' : (toChildArray(node.props.children).join(''))

test('a staff card names no session or a paused session, and nothing when ready', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project } = yield* ready(path)
    // Ready: the host is live and has free slots, so the card adds no reason chip.
    expect(chipText(StaffWaitChip({ project, staff: hostStaff }))).toBe('')
    // The maker reviewer has no session at all.
    expect(chipText(StaffWaitChip({ project, staff: queueStaff }))).toBe('No session')
    const paused = (yield* observeSession(journal, project, session.key, 'Paused')).state
    expect(chipText(StaffWaitChip({ project: paused, staff: hostStaff }))).toBe('Session paused')
  })))))
