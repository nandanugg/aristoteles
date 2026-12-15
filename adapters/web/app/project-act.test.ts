/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test'
import { Schema } from 'effect'
import { type VNode } from 'preact'
import {
  DutyText, EventNumber, FilePath, Found, Brief, Owner, Introduction, LineNumber, Lines, Markdown,
  Address, Evidence, Name, PartDraft, PartitionDraft, PartOrder, Project, ProposalKey, QuoteText, Rationale,
  RelayedAct, RelayedActKey, Role, RoleKey, StaffSessionKey, Summary, TaskKey, TokenCount, Words,
  type ActMove, type Of,
} from '../../../core/schema/project.ts'
import { actCard, actEffectLines, backEffectLines, dropEffectLines, roleEffectLines, splitEffectLines } from './project-act.ts'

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

describe('a split move', () => {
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

describe('a drop move', () => {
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
const hostRole = Schema.decodeUnknownSync(Role)({
  key: 'role:host', name: 'Host', icon: 'https://example.test/icons/host.svg',
})
const pipelineRole = Schema.decodeUnknownSync(Role)({
  key: 'role:pipeline', name: 'Pipeline', icon: 'https://example.test/icons/pipeline.svg',
})
const project = Schema.decodeUnknownSync(Project)({
  owner, roles: { host: hostRole, pipeline: pipelineRole, work: [], removed: [] },
  openedIn: EventNumber.make(1),
  proposals: [], sessions: [], tasks: [], questions: [], acts: [],
  phase: { _tag: 'Onboarding' }, changedIn: EventNumber.make(4), read: 4,
})
const relayer = StaffSessionKey.make('session:' + '1'.repeat(32))
const applied = RelayedAct.make({
  key: RelayedActKey.make('act:remove'),
  move: {
    _tag: 'Remove', proposal: ProposalKey.make('proposal:waiting'), why: why('The owner withdrew it.'),
  },
  words: Markdown.make('Remove that draft, please.'),
  relayedBy: relayer, askedIn: EventNumber.make(3), changedIn: EventNumber.make(4),
  phase: { _tag: 'Applied', in: EventNumber.make(5) },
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

describe('a back move', () => {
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

describe('relayed acts that apply at once', () => {
  test('names a relayed Remove, AddBudget and Start in the act effect lines', () => {
    const remove = actEffectLines(project, applied.move).join('\n')
    expect(remove).toContain('Remove the proposal proposal:waiting: The owner withdrew it.')
    const addBudget = actEffectLines(project, {
      _tag: 'AddBudget', task: TaskKey.make('task:draft'),
      value: { tokens: { _tag: 'Limited', max: TokenCount.make(100) }, minutes: { _tag: 'Unlimited' } },
    }).join('\n')
    expect(addBudget).toContain('Add budget to task:draft')
    expect(addBudget).toContain('Budget · 100 tokens · unlimited minutes')
    expect(actEffectLines(project, { _tag: 'Start' }).join('\n'))
      .toBe('Accept and activate the onboarding drafts.')
  })

  test('the act card is read-only history with no Yes/No control', () => {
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
    const interactive = (node: unknown): string[] => {
      if (Array.isArray(node)) return node.flatMap(interactive)
      if (node !== null && typeof node === 'object') {
        const vnode = node as VNode<Record<string, unknown>>
        if (typeof vnode.type === 'function')
          return interactive((vnode.type as (props: Record<string, unknown>) => unknown)(vnode.props))
        const here = typeof vnode.type === 'string' && ['button', 'input', 'select', 'textarea', 'form'].includes(vnode.type)
          ? [vnode.type] : []
        return [...here, ...interactive(vnode.props?.children ?? '')]
      }
      return []
    }
    const card = actCard({ act: applied, project }, applied.key)
    const text = renderedText(card)
    expect(text).toContain('Relayed owner act · Applied')
    expect(text).toContain('Remove that draft, please.')
    expect(text).toContain('Remove the proposal proposal:waiting: The owner withdrew it.')
    expect(text).not.toContain('Yes')
    expect(text).not.toContain('Why no?')
    expect(interactive(card)).toEqual([])
  })
})
