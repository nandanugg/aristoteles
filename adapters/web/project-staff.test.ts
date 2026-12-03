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
import { reviewQueueWords, staffWaitingWords } from '../words/project.ts'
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

// The queue rows the Review queue card renders, as the entry and its adjacent positions.
const queueRows = (project: Project): ReadonlyArray<{
  readonly entry: string
  readonly previous: string
  readonly next: string
}> => {
  const list = ReviewQueue({ project }) as VNode
  return (toChildArray(list.props.children) as VNode[]).map((item) => {
    const props = item.props as Record<string, unknown>
    return {
      entry: props['data-queue-entry'] as string,
      previous: props['data-previous'] as string,
      next: props['data-next'] as string,
    }
  })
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
    const rows = queueRows(state)
    expect(rows.map(({ entry }) => entry))
      .toEqual(queue.map((entry) => entry._tag === 'Task' ? entry.task.key : entry.proposal.key))
    expect(rows.map(({ previous }) => previous))
      .toEqual(queue.map(({ previous }) => previous === null ? '' : String(previous)))
    expect(rows.map(({ next }) => next))
      .toEqual(queue.map(({ next }) => next === null ? '' : String(next)))
    // The CLI rows come from the same derivation, in the same order and with the same links.
    expect(staffWaitingWords(state, hostStaff).filter((row) => row.startsWith('Review queue · ')).map(String))
      .toEqual(reviewQueueWords(state).map((row) => 'Review queue · ' + row))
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
