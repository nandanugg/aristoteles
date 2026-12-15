/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test'
import { Schema } from 'effect'
import { toChildArray, type VNode } from 'preact'
import { noHistory } from '../../../core/state/history.ts'
import {
  Address, Direction, Name, Project, Role, RoleKey, Staff, StaffingPlan, StaffSessionKey, Subscription, Task,
  rememberProjectGuidance, runnerId, type Of, type ProposalValue, type Project as ProjectRecord, type Task as TaskRecord,
} from '../../../core/schema/project.ts'
import {
  SHORT_TITLE_LENGTH, orderedStaff, shortTitle, staffActive, staffInitials, staffRoleNames, staffRows,
  staffRunnerView, staffTasks, workStaff,
} from './work-staff.ts'
import { threadHref } from './model.ts'

const role = (key: string, name: string) => Schema.decodeUnknownSync(Role)({
  key: 'role:' + key, name, icon: `https://example.test/roles/${key}.svg`,
})
const host = role('host', 'Host')
const pipeline = role('pipeline', 'Pipeline')
const maker = role('maker', 'Maker')
const prover = role('prover', 'Prover')
const writer = role('writer', 'Writer')
const subscription = Schema.decodeUnknownSync(Subscription)({
  key: 'subscription:local', account: 'test', plan: 'fixed', usageWindow: 300,
  sessions: { _tag: 'Unlimited' }, estimate: { _tag: 'NoEstimate' },
})
const staffOf = (key: string, name: string, roles: Staff['roles'], model: string, subagents: unknown) =>
  Schema.decodeUnknownSync(Staff)({
    _tag: 'Staff', key: 'staff:' + key, name, roles, model, launch: 'agent', brief: { _tag: 'None' },
    subagents, subscription: subscription.key, why: 'Reason', checks: [{ _tag: 'Started' }],
  })
const hostStaff = staffOf('host', 'Host Staff', [host.key, pipeline.key, prover.key], 'opus',
  { _tag: 'Present', count: 2, model: 'haiku', roles: [host.key, prover.key] })
const makerStaff = staffOf('maker', 'Maker Staff', [maker.key], 'sonnet',
  { _tag: 'Present', count: 1, model: 'sonnet-sub', roles: [maker.key] })
const idleStaff = staffOf('idle', 'Idle Staff', [writer.key], 'idle-model', { _tag: 'None' })

const direction = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction', name: 'Work', summary: { lead: 'Work.', points: ['Work.'] }, brief: 'Work.',
  source: { _tag: 'Local' }, labels: [], artifacts: [],
  stages: [
    { name: 'Build', role: host.key, brief: 'Build.', where: { _tag: 'Project' } },
    { name: 'Make', role: maker.key, brief: 'Make.', where: { _tag: 'Project' } },
    { name: 'Prove', role: prover.key, brief: 'Prove.', where: { _tag: 'Project' } },
    { name: 'Check', role: pipeline.key, brief: 'Check.', where: { _tag: 'Project' } },
  ],
  relations: [], standards: [],
})
const responsibility = {
  number: 1, value: { summary: { lead: 'Work.', points: ['Work.'] }, introduction: 'Intro', duties: ['Duty'] },
}
const attempt = (actor: Of<typeof StaffSessionKey>, where: 'Session' | 'Subagent') => ({
  number: 1, actor: { _tag: 'Session' as const, key: actor }, where,
  feedback: { _tag: 'None' as const }, contract: { _tag: 'None' as const }, retryLimit: 1, operations: [],
})
const working = (actor: Of<typeof StaffSessionKey>, where: 'Session' | 'Subagent') => ({
  _tag: 'Working' as const, attempt: attempt(actor, where),
  previous: { _tag: 'None' as const }, lastAttempt: { _tag: 'None' as const },
})
const reviewing = (actor: Of<typeof StaffSessionKey>, waiting = false) => ({
  _tag: 'Reviewing' as const,
  result: {
    _tag: 'Attempt' as const, answer: 'Result', files: [], reportedIn: 2,
    attempt: attempt(actor, 'Session'), found: { _tag: 'None' as const }, state: { _tag: 'None' as const },
  },
  outcomes: [], basis: { _tag: 'None' as const },
  assignment: waiting
    ? { _tag: 'Waiting' as const, queuedIn: 2 }
    : { _tag: 'Assigned' as const, actor: { _tag: 'Session' as const, key: actor }, queuedIn: 2 },
})
const taskOf = (key: string, name: string, stage: string, reviewer: Of<typeof RoleKey>, phase: unknown): TaskRecord =>
  Schema.decodeUnknownSync(Task)({
    key, name, summary: { lead: 'Summary.', points: ['Point.'] }, brief: 'Brief', stage, reviewer,
    responsibility, direction: { number: 1, value: direction }, reviewerResponsibility: responsibility,
    labels: [], artifact: { _tag: 'None' }, run: { _tag: 'None' }, questions: [], retryCount: 0,
    automaticRetry: { _tag: 'Available' }, changedIn: 1, work: { _tag: 'Leaf' }, phase,
  })

const hostSession = StaffSessionKey.make('session:' + '1'.repeat(32))
const makerSession = StaffSessionKey.make('session:' + '2'.repeat(32))
const threadAddress = {
  _tag: 'Thread' as const,
  thread: Address.Thread.make('maker-thread'),
  environment: Address.Environment.make('environment-1'),
}
const tasks = [
  taskOf('task:work', 'Add a CSV export endpoint for reports', 'Build', pipeline.key, working(hostSession, 'Session')),
  taskOf('task:review', 'Check last login time', 'Make', pipeline.key, reviewing(hostSession)),
  taskOf('task:waiting', 'Waiting review task', 'Make', pipeline.key, reviewing(hostSession, true)),
  taskOf('task:sub', 'Prove the export cases', 'Prove', pipeline.key, working(hostSession, 'Subagent')),
  taskOf('task:maker-work', 'Fix reset token reuse', 'Make', pipeline.key, working(makerSession, 'Session')),
  taskOf('task:other-sub', 'Cross staff subagent', 'Prove', pipeline.key, working(makerSession, 'Subagent')),
]
const build = (
  sessions: readonly unknown[] = [
    { _tag: 'Live', key: hostSession, staff: hostStaff.key, staffedIn: 1, startedIn: 1, changedIn: 1,
      address: { _tag: 'Pane', id: Address.Pane.make('%1') } },
    { _tag: 'Live', key: makerSession, staff: makerStaff.key, staffedIn: 1, startedIn: 1, changedIn: 1,
      address: threadAddress },
  ],
  taskList: readonly TaskRecord[] = tasks,
  planStaff: readonly Staff[] = [makerStaff, idleStaff, hostStaff],
): ProjectRecord => {
  const base = Schema.decodeUnknownSync(Project)({
    owner: { _tag: 'Human' },
    roles: { host, pipeline, work: [maker, prover, writer], removed: [] },
    openedIn: 1, proposals: [], sessions, tasks: [], questions: [], acts: [],
    phase: { _tag: 'Onboarding' }, changedIn: 1, read: 1,
  })
  const project = { ...base, tasks: new Map(taskList.map((task) => [task.key, task])) }
  const guidance: ReadonlyMap<Of<typeof Name>, ProposalValue> = new Map([[
    Name.make('Staffing/staffing@1'),
    {
      _tag: 'Staffing', ...Schema.decodeUnknownSync(StaffingPlan)({
        staff: planStaff, subscriptions: [subscription],
      }),
    },
  ]])
  return rememberProjectGuidance(project, guidance)
}
const project = build()

describe('shortTitle', () => {
  test('keeps a title within the limit unchanged', () => {
    const title = 'Short title'
    expect(title.length).toBeLessThanOrEqual(SHORT_TITLE_LENGTH)
    expect(shortTitle(title)).toBe(title)
  })
  test('shortens a long title to the limit with an ellipsis', () => {
    expect(shortTitle('Add a CSV export endpoint for reports')).toBe('Add a CSV export …')
  })
})

describe('staff ordering and roles', () => {
  test('orderedStaff puts the host-serving staff first', () => {
    expect(orderedStaff(project)[0]?.key).toBe(hostStaff.key)
  })
  test('orderedStaff keeps every other plan staff in plan order', () => {
    expect(orderedStaff(project).slice(1).map((member) => member.key)).toEqual([
      makerStaff.key, idleStaff.key,
    ])
  })
  test('staffRoleNames resolves each staff role through the project roles', () => {
    expect(staffRoleNames(project, hostStaff).map(String)).toEqual(['Host', 'Pipeline', 'Prover'])
  })
  test('staffRows keeps a staff member with no session as an idle row', () => {
    const row = staffRows(project).find(({ staff }) => staff.key === idleStaff.key)
    expect(row?.session).toBeUndefined()
    expect(row?.current).toEqual([])
    expect(row?.subagents).toEqual([])
    expect(staffActive(row!)).toBe(false)
  })
})

describe('current tasks and subagents', () => {
  test('staffTasks puts a session Working attempt at its worker role', () => {
    const row = staffTasks(project, hostStaff).current.find((task) => String(task.key) === 'task:work')
    expect(String(row?.roleName)).toBe('Host')
  })
  test('staffTasks puts an assigned review at its reviewer role', () => {
    const row = staffTasks(project, hostStaff).current.find((task) => String(task.key) === 'task:review')
    expect(String(row?.roleName)).toBe('Pipeline')
  })
  test('staffTasks leaves a waiting review out of the staff current tasks', () => {
    const keys = staffTasks(project, hostStaff).current.map((task) => String(task.key))
    expect(keys).not.toContain('task:waiting')
  })
  test('staffTasks shows only a Working Subagent attempt whose actor belongs to the staff', () => {
    expect(staffTasks(project, hostStaff).subagents.map((task) => ({
      key: String(task.key), role: String(task.roleName), model: String(task.model), short: String(task.short),
    }))).toEqual([
      { key: 'task:sub', role: 'Prover', model: 'haiku', short: shortTitle('Prove the export cases') },
    ])
  })
  test('staffTasks falls back to the staff model for a subagent task at a role not handed to subagents', () => {
    const [row] = staffTasks(project, makerStaff).subagents
    expect(String(row?.key)).toBe('task:other-sub')
    expect(String(row?.model)).toBe('sonnet')
  })
  test('staffTasks keeps a Working Subagent attempt out of the staff current tasks', () => {
    expect(staffTasks(project, hostStaff).current.map((task) => String(task.key))).not.toContain('task:sub')
  })
  test('staffTasks shows no subagent line when subagents are allowed but no subagent task is active', () => {
    const capable = staffOf('capable', 'Capable Staff', [prover.key], 'capable-model',
      { _tag: 'Present', count: 2, model: 'capable-sub', roles: [prover.key] })
    const sessionKey = StaffSessionKey.make('session:' + '3'.repeat(32))
    const sessionProject = build(
      [{ _tag: 'Live', key: sessionKey, staff: capable.key, staffedIn: 1, startedIn: 1, changedIn: 1,
        address: { _tag: 'Pane', id: Address.Pane.make('%3') } }],
      [taskOf('task:normal', 'Normal prover work', 'Prove', pipeline.key, working(sessionKey, 'Session'))],
      [capable],
    )
    const rows = staffTasks(sessionProject, capable)
    expect(rows.current.map((task) => String(task.key))).toEqual(['task:normal'])
    expect(rows.subagents).toEqual([])
    const view = workStaff({
      project: sessionProject, history: noHistory, events: [], threads: new Map(),
      openTerminal: () => {}, openTask: () => {}, downFor: () => undefined, usageFor: () => undefined,
    })
    expect(renderedText(view)).toContain(shortTitle('Normal prover work'))
    expect(find(view, (props) => props.class === 'sa')).toHaveLength(0)
  })

  test('staffTasks shows no subagent line when the staff has no subagents ability', () => {
    const noSubagents = staffOf('other', 'Other Staff', [prover.key], 'plain-model', { _tag: 'None' })
    const sub = build([{ _tag: 'Live', key: hostSession, staff: noSubagents.key, staffedIn: 1, startedIn: 1, changedIn: 1,
      address: { _tag: 'Pane', id: Address.Pane.make('%1') } }],
    [taskOf('task:hidden', 'Hidden subagent work', 'Prove', pipeline.key, working(hostSession, 'Subagent'))],
    [noSubagents])
    expect(staffTasks(sub, noSubagents).subagents).toEqual([])
  })
})

describe('runner view', () => {
  test('staffRunnerView offers Watch for a live pane session', () => {
    expect(staffRunnerView(project, hostStaff, new Map())).toEqual({ _tag: 'Pane', key: hostSession })
  })
  test('staffRunnerView falls back to the thread address label before the read arrives', () => {
    expect(staffRunnerView(project, makerStaff, new Map())).toMatchObject({
      _tag: 'Thread',
      key: makerSession,
      name: null,
      label: String(runnerId(threadAddress)),
    })
  })
  test('staffRunnerView falls back to the thread address link before the read arrives', () => {
    expect(staffRunnerView(project, makerStaff, new Map())).toMatchObject({
      _tag: 'Thread',
      key: makerSession,
      href: threadHref(runnerId(threadAddress)),
    })
  })
  test('staffRunnerView uses the live thread name when the read is present', () => {
    const threads = new Map<Of<typeof StaffSessionKey>, { readonly name: Of<typeof Name> | null; readonly href: string }>([
      [makerSession, { name: Name.make('Maker · Fix reset token reuse'), href: 'https://t3.test/threads/maker' }],
    ])
    expect(staffRunnerView(project, makerStaff, threads)).toMatchObject({
      _tag: 'Thread', name: 'Maker · Fix reset token reuse', label: 'Maker · Fix reset token reuse',
    })
  })
  test('staffRunnerView uses the live thread link when the read is present', () => {
    const threads = new Map<Of<typeof StaffSessionKey>, { readonly name: Of<typeof Name> | null; readonly href: string }>([
      [makerSession, { name: Name.make('Maker · Fix reset token reuse'), href: 'https://t3.test/threads/maker' }],
    ])
    expect(staffRunnerView(project, makerStaff, threads)).toMatchObject({
      _tag: 'Thread', href: 'https://t3.test/threads/maker',
    })
  })
  test('staffInitials takes one letter from each of two name words', () => {
    expect(staffInitials(hostStaff)).toBe('HS')
  })
  test('staffInitials takes the first two letters of a one-word name', () => {
    expect(staffInitials('Worker')).toBe('WO')
  })
})

// Walk and render the Preact tree the component returns without a browser.
const renderedText = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(renderedText).join('')
  if (node !== null && typeof node === 'object') {
    const vnode = node as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function')
      return renderedText((vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props))
    return renderedText(vnode.props?.children ?? '')
  }
  return ''
}
const find = (node: unknown, match: (props: Record<string, unknown>) => boolean): Record<string, unknown>[] => {
  const found: Record<string, unknown>[] = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) walk(item); return }
    if (value === null || typeof value !== 'object') return
    const vnode = value as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function') {
      walk((vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props))
      return
    }
    if (match(vnode.props ?? {})) found.push(vnode.props ?? {})
    walk(toChildArray(vnode.props?.children ?? []))
  }
  walk(node)
  return found
}

describe('workStaff rendering', () => {
  const render = (props: Partial<Parameters<typeof workStaff>[0]> = {}) =>
    workStaff({
      project, history: noHistory, events: [], threads: new Map(), openTerminal: () => {},
      openTask: () => {}, downFor: () => undefined, usageFor: () => undefined, ...props,
    })

  test('workStaff labels the staff panel for assistive readers', () => {
    const view = render()
    expect(find(view, (props) => props.class === 'panel' && props['aria-label'] === 'Staff')).toHaveLength(1)
  })

  test('workStaff renders the role pill of each current task', () => {
    const view = render()
    const pills = find(view, (props) => props.class === 'rlab').map((props) => renderedText(props.children))
    expect(pills).toEqual(expect.arrayContaining(['Host', 'Pipeline', 'Prover']))
  })

  test('workStaff shows the shortened task title with the full title on hover', () => {
    const view = render()
    expect(renderedText(view)).toContain(shortTitle('Add a CSV export endpoint for reports'))
    const links = find(view, (props) => props.class === 'linkbtn' && props.title === 'Add a CSV export endpoint for reports')
    expect(links).toHaveLength(1)
    expect(links[0]?.title).toBe('Add a CSV export endpoint for reports')
  })

  test('workStaff shows no raw task phase tag', () => {
    const text = renderedText(render())
    expect(text).not.toContain('Working')
    expect(text).not.toContain('Reviewing')
  })

  test('workStaff renders a Watch button for a live pane session', () => {
    expect(find(render(), (props) => props.class === 'linkbtn' && props.children === 'Watch')).toHaveLength(1)
  })

  test('workStaff opens the pane when Watch is clicked', () => {
    const opened: string[] = []
    const view = render({ openTerminal: (key) => opened.push(String(key)) })
    const watch = find(view, (props) => props.class === 'linkbtn' && props.children === 'Watch')
    ;(watch[0]?.onClick as () => void)()
    expect(opened).toEqual([String(hostSession)])
  })

  test('workStaff renders a T3 thread line with its fallback link', () => {
    const view = render()
    expect(renderedText(view)).toContain(
      `In T3 Code, thread ${String(runnerId(threadAddress))} · Open in T3 Code`)
    expect(find(view, (props) => props.href === threadHref(runnerId(threadAddress)))).toHaveLength(1)
  })

  test('workStaff shows the live thread name from the threads map', () => {
    const threads = new Map<Of<typeof StaffSessionKey>, { readonly name: Of<typeof Name> | null; readonly href: string }>([
      [makerSession, { name: Name.make('Maker · Fix reset token reuse'), href: 'https://t3.test/threads/maker' }],
    ])
    const text = renderedText(render({ threads }))
    expect(text).toContain('Maker · Fix reset token reuse')
    expect(text).not.toContain(String(runnerId(threadAddress)))
  })

  test('workStaff links the live thread from the threads map', () => {
    const threads = new Map<Of<typeof StaffSessionKey>, { readonly name: Of<typeof Name> | null; readonly href: string }>([
      [makerSession, { name: Name.make('Maker · Fix reset token reuse'), href: 'https://t3.test/threads/maker' }],
    ])
    expect(find(render({ threads }), (props) => props.href === 'https://t3.test/threads/maker')).toHaveLength(1)
  })

  test('workStaff renders a subagent line with its model', () => {
    expect(renderedText(render())).toContain('subagent · haiku')
  })

  test('workStaff renders one subagent line per active subagent task', () => {
    expect(find(render(), (props) => props.class === 'sa')).toHaveLength(2)
  })

  test('workStaff marks the card warning-styled when a down warning is given', () => {
    const view = render({ downFor: (staff) => staff.key === hostStaff.key ? 'Not answering since 10:39.' : undefined })
    expect(find(view, (props) => typeof props.class === 'string' && props.class.includes('sr2 warn'))).toHaveLength(1)
  })

  test('workStaff shows the down warning prefix with the given words', () => {
    const view = render({ downFor: (staff) => staff.key === hostStaff.key ? 'Not answering since 10:39.' : undefined })
    expect(renderedText(view)).toContain('⚠ Not answering since 10:39.')
  })

  test('workStaff renders the unreadable usage placeholder when usageFor returns undefined', () => {
    expect(renderedText(render({ usageFor: () => undefined }))).toContain("Usage can't be read for this staff member.")
  })

  test('workStaff renders the unreadable usage placeholder when usageFor returns null', () => {
    expect(renderedText(render({ usageFor: () => null }))).toContain("Usage can't be read for this staff member.")
  })

  test('workStaff renders the usage node in place of the unreadable placeholder', () => {
    const replaced = renderedText(render({ usageFor: () => '41% of 5-hour limit' }))
    expect(replaced).toContain('41% of 5-hour limit')
    expect(replaced).not.toContain("Usage can't be read for this staff member.")
  })
})
