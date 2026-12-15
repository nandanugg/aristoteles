/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test'
import { Schema } from 'effect'
import {
  DutyText, EventNumber, FilePath, Found, Brief, Owner, Introduction, LaunchText, LineNumber, Lines, Markdown, ModelName,
  Address, Evidence, Name, PartDraft, PartitionDraft, PartOrder, Project, ReadPosition, QuoteText, Rationale, RelayedAct, RelayedActKey, Role, RoleKey, rememberProjectGuidance, roleProposal, staffing, type ProposalValue,
  Staff, StaffKey, StaffSessionKey, Starting, SubagentCount, Subscription, SubscriptionKey, Summary, TaskKey, Words,
  type ActMove, type Of,
} from '../../../core/schema/project.ts'
import { backEffectLines, declinedActWords, dropEffectLines, roleEffectLines, splitEffectLines } from './project-act.ts'

const why = (text: string) => Rationale.make(text)

const partition = PartitionDraft.make({
  why: why('The brief names two separate chores.'),
  reviewFit: why('Each chore has its own rule to check.'),
  parts: [
    PartDraft.make({
      task: TaskKey.make('task:draft'), name: Name.make('Draft the plan'),
      summary: Summary.make({ lead: Words.make('Write the plan for the change.'), points: [Words.make('It names every changed file.')] }),
      brief: Brief.make('Write the plan for the change.'), stage: Name.make('Build'), reviewer: RoleKey.make('role:pipeline'),
      order: PartOrder.make({ _tag: 'Independent' }), why: why('It needs no earlier part.'), labels: [], artifact: { _tag: 'None' },
    }),
    PartDraft.make({
      task: TaskKey.make('task:check'), name: Name.make('Check the plan'),
      summary: Summary.make({ lead: Words.make('Check the plan against the guide.'), points: [Words.make('It names any unmet rule.')] }),
      brief: Brief.make('Check the plan against the guide.'), stage: Name.make('Check'), reviewer: RoleKey.make('role:pipeline'),
      order: PartOrder.make({
        _tag: 'Serial', after: [TaskKey.make('task:draft')], needs: 'Result',
      }),
      why: why('It reads the plan the first part writes.'), labels: [], artifact: { _tag: 'None' },
    }),
  ],
})

describe('a split ask', () => {
  test('names every part with its own summary, stage, order and why', () => {
    const lines = splitEffectLines(
      partition,
      (task: Of<typeof TaskKey>) => task === 'task:draft' ? 'Draft the plan' : task,
    )
    const text = lines.join('\n')

    expect(text).toContain('Why split: The brief names two separate chores.')
    expect(text).toContain('Fits the review: Each chore has its own rule to check.')
    expect(text).toContain('1. Draft the plan · Build · Independent · summary: Write the plan for the change. It names every changed file. · why: It needs no earlier part.')
    expect(text).toContain('2. Check the plan · Check · Serial · after Draft the plan · needs Result · summary: Check the plan against the guide. It names any unmet rule. · why: It reads the plan the first part writes.')
  })
})

const quote = Schema.decodeUnknownSync(Evidence)({
  source: { _tag: 'None' },
  observed: {
    _tag: 'Quote', file: FilePath.make('src/board.ts'),
    lines: Lines.make({ first: LineNumber.make(4), last: LineNumber.make(5) }),
    text: QuoteText.make('export const done = true'),
  },
})

describe('a drop ask', () => {
  test('names the finding and the evidence the drop rests on', () => {
    const move = {
      _tag: 'Drop', task: TaskKey.make('task:draft'), why: why('The work moved to another task.'),
      found: Found.make({ _tag: 'Partly', evidence: [quote] }),
    } satisfies Extract<Of<typeof ActMove>, { readonly _tag: 'Drop' }>
    const text = dropEffectLines('Draft the plan', move).join('\n')

    expect(text).toContain('Drop Draft the plan: The work moved to another task.')
    expect(text).toContain('Found: Partly')
    expect(text).toContain('src/board.ts:4–5 · export const done = true')
  })

  test('says so when the drop reports no finding', () => {
    const move = {
      _tag: 'Drop', task: TaskKey.make('task:draft'), why: why('The task is no longer needed.'),
      found: { _tag: 'None' } as const,
    } satisfies Extract<Of<typeof ActMove>, { readonly _tag: 'Drop' }>

    expect(dropEffectLines('Draft the plan', move).join('\n')).toContain('Found: no finding reported.')
  })
})

const owner = Owner.make({ _tag: 'Human' })
const worker = Staff.make({
  _tag: 'Staff', key: StaffKey.make('staff:worker'), name: Name.make('Worker'),
  model: ModelName.make('test-model'), launch: LaunchText.make('agent'), brief: { _tag: 'None' },
  subagents: { _tag: 'Present', count: SubagentCount.make(1), model: ModelName.make('test-model'), roles: [RoleKey.make('role:host')] },
  roles: [RoleKey.make('role:host')],
  subscription: SubscriptionKey.make('subscription:local'), why: why('The fixture staff.'),
  checks: [{ _tag: 'Started' }],
})
const subscription = Schema.decodeUnknownSync(Subscription)({
  key: 'subscription:local', account: 'test', plan: 'fixed',
  usageWindow: 300, sessions: { _tag: 'Unlimited' }, estimate: { _tag: 'NoEstimate' },
})
const workerSession = StaffSessionKey.make('session:worker')
const sessions = new Map([[workerSession, Starting.make({
  _tag: 'Starting', key: workerSession, staff: worker.key, staffedIn: EventNumber.make(1),
  startedIn: EventNumber.make(1), changedIn: EventNumber.make(1),
})]])
const hostRole = Schema.decodeUnknownSync(Role)({
  key: 'role:host', name: 'Host', icon: 'https://example.test/icons/host.svg',
  responsibility: {
    number: 1, acceptedIn: 1,
    value: { summary: { lead: 'Review work.', points: ['Review work.'] }, introduction: 'Start with evidence.', duties: ['Check output'] },
  },
})
const pipelineRole = Schema.decodeUnknownSync(Role)({
  key: 'role:pipeline', name: 'Pipeline', icon: 'https://example.test/icons/pipeline.svg',
  responsibility: {
    number: 1, acceptedIn: 1,
    value: { summary: { lead: 'Guide work.', points: ['Guide work.'] }, introduction: 'Read the evidence.', duties: ['Check output'] },
  },
})
const project = Schema.decodeUnknownSync(Project)({
  owner, roles: { host: hostRole, pipeline: pipelineRole, work: [] },
  openedIn: EventNumber.make(1),
  proposals: [], sessions: [...sessions.values()], tasks: [], questions: [], acts: [],
  phase: { _tag: 'Onboarding' }, changedIn: EventNumber.make(4), read: ReadPosition.make(4),
})
const roleValue = (role: Role, summary: string, introduction: string, duties: readonly string[]) =>
  Schema.decodeUnknownSync(roleProposal)({
    _tag: 'Role', name: role.name, icon: role.icon, summary: { lead: summary, points: [summary] },
    introduction, duties,
  })
const guidance = new Map<Of<typeof Name>, ProposalValue>([
  [Name.make('Role/role:host@1'), roleValue(hostRole, 'Review work.', 'Start with evidence.', ['Check output'])],
  [Name.make('Role/role:pipeline@1'), roleValue(pipelineRole, 'Guide work.', 'Read the evidence.', ['Check output'])],
  [Name.make('Staffing/staffing@1'), Schema.decodeUnknownSync(staffing)({
    _tag: 'Staffing', staff: [worker], subscriptions: [subscription],
  })],
])
rememberProjectGuidance(project, guidance)
const declined = RelayedAct.make({
  key: RelayedActKey.make('act:drop'),
  move: {
    _tag: 'Drop', task: TaskKey.make('task:draft'), why: why('The work moved on.'),
    found: { _tag: 'None' },
  },
  words: Markdown.make('Drop it, please.'),
  relayedBy: workerSession, askedIn: EventNumber.make(3), changedIn: EventNumber.make(4),
  phase: { _tag: 'Declined', why: why('The work stays.'), by: { _tag: 'Human' } },
})

describe('an accepted new role', () => {
  test('names the role and the duties the project accepts with it', () => {
    const text = roleEffectLines({
      _tag: 'Role', name: Name.make('Writer'), icon: Address.Web.make('https://example.test/icons/writer.svg'),
      summary: Summary.make({ lead: Words.make('Write the release notes.'), points: [Words.make('The notes name what changed.')] }),
      introduction: Introduction.make('Own the notes from draft to release.'),
      duties: [DutyText.make('Draft the notes'), DutyText.make('Check the facts')],
    }).join('\n')

    expect(text).toContain('Accept the role Writer')
    expect(text).toContain('Icon · https://example.test/icons/writer.svg')
    expect(text).toContain('Write the release notes.')
    expect(text).toContain('Own the notes from draft to release.')
    expect(text).toContain('- Draft the notes')
    expect(text).toContain('- Check the facts')
  })
})

describe('a back ask', () => {
  test('shows the new summary lead and points and not the staff brief', () => {
    const move = {
      _tag: 'Back', task: TaskKey.make('task:draft'),
      summary: Summary.make({ lead: Words.make('Keep the report to one page.'), points: [Words.make('Cite one source.')] }),
      brief: Brief.make('Narrow the report to one page and cite the source.'),
      why: why('One page is enough.'),
    } satisfies Extract<ActMove, { _tag: 'Back' }>
    const text = backEffectLines('Draft the plan', move).join('\n')

    expect(text).toContain('Back Draft the plan to a corrected brief.')
    expect(text).toContain('New summary:')
    expect(text).toContain('Keep the report to one page.')
    expect(text).toContain('- Cite one source.')
    expect(text).toContain('Why: One page is enough.')
    expect(text).not.toContain('Narrow the report to one page and cite the source.')
  })
})

describe('a declined act', () => {
  test('names the owner who declined or the staff who withdrew', () => {
    expect(declinedActWords(project, declined, { _tag: 'Human' }))
      .toBe('Declined by the owner: The work stays.')
    expect(declinedActWords(project, declined, { _tag: 'Session', key: workerSession }))
      .toBe('Withdrawn by Worker: The work stays.')
    expect(declinedActWords(project, declined, undefined))
      .toBe('Declined: The work stays.')
  })
})
