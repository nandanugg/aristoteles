/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test'
import { Schema } from 'effect'
import { options, toChildArray, type VNode } from 'preact'
import {
  ContractValue, Direction, LiveSession, Name, Project, Proposal, ProposalValue, Role,
  Staff, Subscription, Summary, type Of,
} from '../../../core/schema/project.ts'
import {
  PIPELINE_STAGES, isPipelineProposal, pipelineAuthor, pipelineColumns, pipelineDiff, pipelineHeaderWords,
  pipelineProposals, pipelineRisk, pipelineTitle, previousAcceptedValue, selectPipeline, workPipeline,
} from './work-pipeline.ts'


const baseDirection = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction', name: 'Write a document',
  summary: { lead: 'Show the evidence for every result.', points: ['Each result names what it changed and the check that passed.'] },
  brief: 'A direction with a scoped rule.',
  source: { _tag: 'Company', repository: 'https://example.test/directions', commit: 'a'.repeat(40), folder: 'docs' },
  stages: [
    { name: 'Write', role: 'role:host', brief: 'Write the document.', where: { _tag: 'Project' } },
    { name: 'Review', role: 'role:pipeline', brief: 'Review the document.', where: { _tag: 'Project' } },
  ],
  relations: [
    {
      name: 'Write completion', from: 'Write', to: 'Review', kind: 'Completion',
      summary: { lead: 'Review the written document.', points: ['Check the result against the direction.'] },
      handsOver: 'Hand the document to review.', expectsBack: 'Say whether the document holds the direction.',
    },
    {
      name: 'Review completion', from: 'Review', to: 'Write', kind: 'Completion',
      summary: { lead: 'Return the review to writing.', points: ['Write the next revision from the review.'] },
      handsOver: 'Hand the review back to writing.', expectsBack: 'Report the revised document.',
    },
  ],
  standards: [{
    _tag: 'Standard', name: 'Evidence', summary: { lead: 'Report what the checks show.', points: ['Cite the observation behind each claim.'] },
    brief: 'Report what the tests show.', scope: { _tag: 'Everywhere' },
    rules: [{
      _tag: 'Rule', name: 'Tests pass', brief: 'Run the tests.',
      verification: { _tag: 'Command', text: 'bun test' },
      knownBreaks: [], examples: { holds: [{ _tag: 'MadeUp', text: 'All tests pass.' }], breaks: [{ _tag: 'MadeUp', text: 'One test fails.' }] },
    }],
  }],
})

const summary = (lead: string, points: readonly string[] = ['Supporting point.']) =>
  Schema.decodeUnknownSync(Summary)( { lead, points })

const role = (key: string, name: string) =>
  Schema.decodeUnknownSync(Role)( { key, name, icon: `https://example.test/roles/${name.toLowerCase()}.svg` })

const hostRole = role('role:host', 'Host')
const pipelineRole = role('role:pipeline', 'Pipeline')
const checkerRole = role('role:checker', 'Checker')
const staffKey = 'staff:lead'
const helperKey = 'staff:helper'
const localSubscriptionKey = 'subscription:local'
const secondSubscriptionKey = 'subscription:other'
const sessionKey = 'session:' + '1'.repeat(32)

const subscription = (key = localSubscriptionKey, plan = 'fixed', max = 2) =>
  Schema.decodeUnknownSync(Subscription)( {
    key, account: 'test', plan, usageWindow: 300,
    sessions: { _tag: 'Limited', max }, estimate: { _tag: 'NoEstimate' },
  })

const staffMember = (over: Partial<Record<string, unknown>> = {}) => Schema.decodeUnknownSync(Staff)( {
  _tag: 'Staff', key: staffKey, name: 'Lead', model: 'model-a', launch: 'agent',
  brief: { _tag: 'Present', text: 'Keep it short.' }, subagents: { _tag: 'None' },
  roles: [hostRole.key, pipelineRole.key], subscription: localSubscriptionKey,
  why: 'Leads the work', checks: [{ _tag: 'Started' }, { _tag: 'Watched' }],
  ...over,
})

const staffing = (over: Readonly<Record<string, unknown>> = {}) =>
  Schema.decodeUnknownSync(ProposalValue)( {
    _tag: 'Staffing',
    staff: [staffMember()],
    subscriptions: [subscription()],
    ...over,
  }) as Extract<Of<typeof ProposalValue>, { readonly _tag: 'Staffing' }>

const directionWith = (name: string) => Schema.decodeUnknownSync(Direction)( { ...baseDirection, name })

const roleValue = (name = 'Writer') => Schema.decodeUnknownSync(ProposalValue)( {
  _tag: 'Role',
  change: {
    _tag: 'Added', name, icon: 'https://example.test/roles/writer.svg',
    summary: summary('Write the release notes.'), introduction: 'Own the notes.',
    duties: ['Draft the notes', 'Check the facts'],
  },
})

const editedRoleValue = (over: Readonly<Record<string, unknown>> = {}) =>
  Schema.decodeUnknownSync(ProposalValue)( {
    _tag: 'Role',
    change: {
      _tag: 'Edited', role: hostRole.key, icon: hostRole.icon,
      summary: summary('Host the project work.'), introduction: 'Keep the work moving.',
      duties: ['Open tasks'],
      ...over,
    },
  }) as Extract<Of<typeof ProposalValue>, { readonly _tag: 'Role' }>

const settingsValue = () => Schema.decodeUnknownSync(ProposalValue)( {
  _tag: 'Settings', retryLimit: 1, hostWait: 10,
})

const contractValue = Schema.decodeUnknownSync(ContractValue)( {
  _tag: 'Contract', promises: ['One promise'], basis: { _tag: 'None' },
})

const liveSession = Schema.decodeUnknownSync(LiveSession)( {
  _tag: 'Live', key: sessionKey, staff: staffKey, staffedIn: 1, startedIn: 1, changedIn: 1,
  address: { _tag: 'Pane', id: '%1' },
})

const emptyFindings = { outcomes: [], notes: [] }

const drafting = (feedback: unknown = { _tag: 'None' }) => ({ _tag: 'Drafting', feedback })
const reviewing = () => ({ _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: 1 } })
const waiting = (review: unknown = { _tag: 'None' }) => ({ _tag: 'WaitingForOwner', queuedIn: 1, review })
const accepted = (number = 1) => ({ _tag: 'Accepted', number, acceptedIn: number + 1 })
const removed = () => ({ _tag: 'Removed' })

const proposal = (input: {
  readonly key: string
  readonly value: ProposalValue
  readonly phase?: unknown
  readonly changedIn?: number
  readonly proposer?: unknown
  readonly basis?: unknown
  readonly subject?: { readonly _tag: 'Fix' } | undefined
}): Proposal => {
  const value = Schema.encodeSync(ProposalValue)(input.value)
  return Schema.decodeUnknownSync(Proposal)( {
    key: input.key,
    subject: input.subject
      ? { _tag: 'Fix', task: 'task:fix', value }
      : { _tag: 'Onboarding', value },
    questions: [], basis: input.basis ?? { _tag: 'None' },
    proposer: input.proposer ?? { _tag: 'Human' }, retryCount: 0,
    returnedAfterMajor: { _tag: 'None' },
    phase: input.phase ?? drafting(), changedIn: input.changedIn ?? 1,
  })
}

const contractProposal = Schema.decodeUnknownSync(Proposal)( {
  key: 'proposal:contract', subject: { _tag: 'Contract', parent: 'task:parent', value: contractValue },
  questions: [], basis: { _tag: 'None' }, proposer: { _tag: 'Human' }, retryCount: 0,
  returnedAfterMajor: { _tag: 'None' }, phase: waiting(), changedIn: 2,
})

const project = (
  proposals: readonly Proposal[],
  options: { readonly guidanceSession?: boolean } = {},
) => Schema.decodeUnknownSync(Project)( {
  owner: { _tag: 'Human' },
  roles: { host: hostRole, pipeline: pipelineRole, work: [checkerRole], removed: [] },
  openedIn: 1,
  proposals: proposals.map((item) => Schema.encodeSync(Proposal)(item)),
  sessions: options.guidanceSession ? [liveSession] : [],
  tasks: [],
  questions: [], acts: [],
  phase: { _tag: 'Onboarding' },
  changedIn: 20, read: 20,
})

const guidance = (entries: readonly (readonly [string, ProposalValue])[]) =>
  new Map<Of<typeof Name>, ProposalValue>(entries.map(([key, value]) => [Name.make(key), value]))

type DiffLine = ReturnType<typeof pipelineDiff>[number]

const hasLine = (lines: readonly DiffLine[], kind: DiffLine['kind'], text: string): boolean =>
  lines.some((line) => line.kind === kind && line.text.includes(text))

describe('pipeline selection', () => {
  test('keeps live guidance proposals including Staffing and Fix subjects, and drops the rest', () => {
    const proposals = [
      proposal({ key: 'proposal:resp', value: editedRoleValue(), phase: drafting(), changedIn: 8 }),
      proposal({
        key: 'proposal:staffing', value: staffing(), phase: drafting(), changedIn: 3,
        subject: { _tag: 'Fix' },
      }),
      proposal({ key: 'proposal:review-direction', value: directionWith('Review direction'), phase: reviewing(), changedIn: 6 }),
      proposal({ key: 'proposal:review-role', value: roleValue('Reviewer'), phase: reviewing(), changedIn: 1 }),
      proposal({ key: 'proposal:wait', value: directionWith('Waiting direction'), phase: waiting(), changedIn: 4 }),
      proposal({ key: 'proposal:draft-direction', value: directionWith('Draft direction'), phase: drafting(), changedIn: 9 }),
      proposal({ key: 'proposal:accepted', value: directionWith('Old direction'), phase: accepted(), changedIn: 2 }),
      proposal({ key: 'proposal:removed', value: roleValue('Old role'), phase: removed(), changedIn: 2 }),
      proposal({ key: 'proposal:settings', value: settingsValue(), phase: waiting(), changedIn: 2 }),
      contractProposal,
    ]
    const current = project(proposals)

    expect(pipelineProposals(current).map((item) => String(item.key))).toEqual([
      'proposal:review-role', 'proposal:staffing', 'proposal:wait',
      'proposal:review-direction', 'proposal:resp', 'proposal:draft-direction',
    ])
    expect(pipelineProposals(current).some((item) => item.key === 'proposal:accepted')).toBe(false)
    expect(pipelineProposals(current).some((item) => item.key === 'proposal:removed')).toBe(false)
    expect(pipelineProposals(current).some((item) => item.key === 'proposal:settings')).toBe(false)
    expect(pipelineProposals(current).some((item) => item.key === 'proposal:contract')).toBe(false)
    expect(isPipelineProposal(proposals[1]!)).toBe(true)
    expect(isPipelineProposal(proposals[8]!)).toBe(false)

    const selection = selectPipeline(current, new Map())
    expect(PIPELINE_STAGES.map(({ stage, label }) => [stage, String(label)])).toEqual([
      ['Drafting', 'Drafting'], ['Reviewing', 'Reviewing'], ['WaitingForOwner', 'Waits for you'],
    ])
    expect(selection.columns.map((column) => column.stage)).toEqual(['Drafting', 'Reviewing', 'WaitingForOwner'])
    expect(selection.columns[0]!.cards.map((card) => String(card.key))).toEqual([
      'proposal:staffing', 'proposal:resp', 'proposal:draft-direction',
    ])
    expect(selection.columns[1]!.cards.map((card) => String(card.key))).toEqual([
      'proposal:review-role', 'proposal:review-direction',
    ])
    expect(selection.columns[2]!.cards.map((card) => String(card.key))).toEqual(['proposal:wait'])
    expect(selection.cards).toHaveLength(6)
    expect(selection.waiting).toHaveLength(1)
  })

  test('the header line counts changes and waits with correct singular and plural words', () => {
    expect(String(pipelineHeaderWords(0, 0))).toBe('Pipeline · 0 changes')
    expect(String(pipelineHeaderWords(1, 0))).toBe('Pipeline · 1 change')
    expect(String(pipelineHeaderWords(1, 1))).toBe('Pipeline · 1 change · 1 wait for you')
    expect(String(pipelineHeaderWords(3, 2))).toBe('Pipeline · 3 changes · 2 waits for you')
  })
})

describe('pipeline cards', () => {
  test('names the author from the proposer staff or the owner, and reuses proposal titles', () => {
    const staffingProposal = proposal({
      key: 'proposal:staffing', value: staffing(), phase: drafting(), changedIn: 1,
      proposer: { _tag: 'Session', key: sessionKey },
    })
    const humanProposal = proposal({
      key: 'proposal:human', value: editedRoleValue(), phase: drafting(), changedIn: 2,
    })
    const current = project([staffingProposal, humanProposal], { guidanceSession: true })
    const plan = staffing()
    const planGuidance = guidance([[`Staffing/staffing@1`, plan]])

    expect(String(pipelineAuthor(current, staffingProposal, planGuidance))).toBe('Lead')
    expect(String(pipelineAuthor(current, staffingProposal.proposer, planGuidance))).toBe('Lead')
    expect(String(pipelineAuthor(current, humanProposal))).toBe('you')
    expect(String(pipelineTitle(current, directionWith('Direction name')))).toBe('Direction name')
    expect(String(pipelineTitle(current, roleValue('Writer')))).toBe('Writer')
    expect(String(pipelineTitle(current, editedRoleValue()))).toBe('Host')
    expect(String(pipelineTitle(current, plan))).toBe('Staffing')

    const columns = pipelineColumns(current, planGuidance)
    const staffingCard = columns[0]!.cards.find((card) => card.key === 'proposal:staffing')!
    expect(staffingCard.kind).toBe('Staffing')
    expect(String(staffingCard.title)).toBe('Staffing')
    expect(String(staffingCard.author)).toBe('Lead')
  })

  test('shows stored risk where it exists and structural Major where the helper indicates it', () => {
    const storedMajor = proposal({
      key: 'proposal:major', value: directionWith('Major direction'),
      phase: waiting({ _tag: 'Reviewed', findings: emptyFindings, risk: { _tag: 'Major', why: 'Stored reason.' } }),
      changedIn: 1,
    })
    const storedMinor = proposal({
      key: 'proposal:minor', value: editedRoleValue(),
      phase: waiting({ _tag: 'Reviewed', findings: emptyFindings, risk: { _tag: 'Minor' } }), changedIn: 2,
    })
    const draftMinor = proposal({
      key: 'proposal:draft-minor', value: editedRoleValue(),
      phase: drafting({ _tag: 'Review', findings: emptyFindings, risk: { _tag: 'Minor' } }), changedIn: 3,
    })
    const draftOwner = proposal({
      key: 'proposal:draft-owner', value: editedRoleValue(),
      phase: drafting({ _tag: 'Owner', why: 'Owner sent it back.' }), changedIn: 4,
    })
    const reviewingRoleEdit = proposal({
      key: 'proposal:review-resp', value: editedRoleValue(), phase: reviewing(), changedIn: 5,
    })
    const reviewingDirection = proposal({
      key: 'proposal:review-dir', value: directionWith('Review direction'), phase: reviewing(), changedIn: 6,
    })
    const forcedWaiting = proposal({
      key: 'proposal:forced', value: directionWith('Forced direction'), phase: waiting(), changedIn: 7,
    })
    const current = project([
      storedMajor, storedMinor, draftMinor, draftOwner, reviewingRoleEdit, reviewingDirection, forcedWaiting,
    ])
    const map = new Map<Of<typeof Name>, ProposalValue>()

    const storedMajorRisk = pipelineRisk(current, map, storedMajor)
    expect(storedMajorRisk?._tag).toBe('Major')
    expect(storedMajorRisk?._tag === 'Major' ? String(storedMajorRisk.why) : '').toBe('Stored reason.')
    expect(pipelineRisk(current, map, storedMinor)).toEqual({ _tag: 'Minor' })
    expect(pipelineRisk(current, map, draftMinor)).toEqual({ _tag: 'Minor' })
    expect(pipelineRisk(current, map, draftOwner)).toBeUndefined()
    expect(pipelineRisk(current, map, reviewingRoleEdit)).toBeUndefined()
    const forcedReview = pipelineRisk(current, map, reviewingDirection)
    expect(forcedReview?._tag).toBe('Major')
    expect(forcedReview?._tag === 'Major' ? String(forcedReview.why) : '').toContain('direction')
    const forcedWait = pipelineRisk(current, map, forcedWaiting)
    expect(forcedWait?._tag).toBe('Major')
    expect(forcedWait?._tag === 'Major' ? String(forcedWait.why) : '').toContain('stages')
  })
})

const directionAfter = Schema.decodeUnknownSync(Direction)( {
  ...baseDirection,
  summary: summary('Show evidence for every result with proof.', ['Each result names what it changed.']),
  brief: 'A direction with a scoped rule and a security check.',
  labels: ['stage-name'],
  artifacts: [{ name: 'Report', brief: 'Written report.', access: 'Write', count: 'One' }],
  stages: [
    ...baseDirection.stages,
    {
      name: 'Security', role: checkerRole.key, brief: 'Check security.',
      where: { _tag: 'Project' },
    },
  ],
  relations: [
    baseDirection.relations[0]!,
    {
      name: 'Security completion', from: 'Security', to: 'Review', kind: 'Completion',
      summary: summary('Review the security check.', ['Check the result.']),
      handsOver: 'Hand over the security result.', expectsBack: 'Say whether security holds.',
    },
  ],
  standards: [
    {
      ...baseDirection.standards[0]!,
      summary: summary('Report what the checks show with proof.', ['Cite the observation behind each claim.']),
      rules: [
        ...baseDirection.standards[0]!.rules,
        {
          _tag: 'Rule', name: 'Security passes', brief: 'Run the security check.',
          verification: { _tag: 'Command', text: 'bun run security' },
          knownBreaks: [],
          examples: {
            holds: [{ _tag: 'MadeUp', text: 'Security passes.' }],
            breaks: [{ _tag: 'MadeUp', text: 'Security fails.' }],
          },
        },
      ],
    },
  ],
})

describe('pipeline diffs', () => {
  test('a Direction diff covers summary, labels, artifacts, stages, relations, standards and rules', () => {
    const proposalAfter = proposal({
      key: 'proposal:direction', value: directionAfter, phase: waiting(), basis: {
        _tag: 'Version', version: { kind: 'Direction', name: baseDirection.name, number: 1 },
      },
    })
    const current = project([proposalAfter])
    const beforeGuidance = guidance([[`Direction/${baseDirection.name}@1`, baseDirection]])
    const lines = pipelineDiff(current, beforeGuidance, proposalAfter)

    expect(hasLine(lines, 'remove', 'Show the evidence for every result.')).toBe(true)
    expect(hasLine(lines, 'add', 'Show evidence for every result with proof.')).toBe(true)
    expect(hasLine(lines, 'add', 'Label: stage-name')).toBe(true)
    expect(hasLine(lines, 'add', 'Artifact: Report · Write · One · Written report.')).toBe(true)
    expect(hasLine(lines, 'add', 'Stage: Security · role Checker')).toBe(true)
    expect(hasLine(lines, 'add', 'Relation: Security completion · Security → Review')).toBe(true)
    expect(hasLine(lines, 'remove', 'Relation: Review completion · Review → Write')).toBe(true)
    expect(hasLine(lines, 'remove', 'Standard Evidence summary: Report what the checks show.')).toBe(true)
    expect(hasLine(lines, 'add', 'Standard Evidence summary: Report what the checks show with proof.')).toBe(true)
    expect(hasLine(lines, 'add', 'Rule: Evidence / Security passes')).toBe(true)
    expect(hasLine(lines, 'add', 'Run the security check.')).toBe(true)
  })

  test('a Direction diff reads a previous value from an accepted proposal when guidance is absent', () => {
    const acceptedBase = proposal({
      key: 'proposal:base', value: baseDirection, phase: accepted(1), changedIn: 1,
    })
    const proposalAfter = proposal({
      key: 'proposal:direction', value: directionAfter, phase: waiting(),
      basis: { _tag: 'Version', version: { kind: 'Direction', name: baseDirection.name, number: 1 } },
    })
    const current = project([acceptedBase, proposalAfter])
    expect(previousAcceptedValue(current, new Map(), proposalAfter)).toEqual(baseDirection)
    const lines = pipelineDiff(current, new Map(), proposalAfter)
    expect(hasLine(lines, 'add', 'Stage: Security')).toBe(true)
  })

  test('a Role diff adds every field for Added, and shows changed fields only for Edited', () => {
    const newRole = proposal({ key: 'proposal:writer', value: roleValue(), phase: drafting() })
    const empty = project([newRole])
    const roleLines = pipelineDiff(empty, new Map(), newRole)
    expect(hasLine(roleLines, 'add', 'Role: Writer')).toBe(true)
    expect(hasLine(roleLines, 'add', 'Summary: Write the release notes.')).toBe(true)
    expect(hasLine(roleLines, 'add', 'Duty: Draft the notes')).toBe(true)
    expect(roleLines.every((line) => line.kind === 'add')).toBe(true)

    const before = Schema.decodeUnknownSync(ProposalValue)( {
      _tag: 'Role',
      change: {
        _tag: 'Added', name: 'Host', icon: hostRole.icon,
        summary: summary('Old lead.', ['Old point.', 'Keep point.']),
        introduction: 'Old introduction.', duties: ['Old duty', 'Keep duty'],
      },
    })
    const after = editedRoleValue({
      summary: summary('New lead.', ['Keep point.']),
      introduction: 'New introduction.',
      duties: ['Keep duty', 'New duty'],
    })
    const responsibility = proposal({
      key: 'proposal:resp', value: after, phase: waiting(),
      basis: { _tag: 'Version', version: { kind: 'Role', name: 'role:host', number: 1 } },
    })
    const current = project([responsibility])
    const beforeGuidance = guidance([['Role/role:host@1', before]])
    const lines = pipelineDiff(current, beforeGuidance, responsibility)

    expect(hasLine(lines, 'remove', 'Summary: Old lead.')).toBe(true)
    expect(hasLine(lines, 'add', 'Summary: New lead.')).toBe(true)
    expect(hasLine(lines, 'remove', 'Summary point: Old point.')).toBe(true)
    expect(hasLine(lines, 'remove', 'Introduction: Old introduction.')).toBe(true)
    expect(hasLine(lines, 'add', 'Introduction: New introduction.')).toBe(true)
    expect(hasLine(lines, 'remove', 'Duty: Old duty')).toBe(true)
    expect(hasLine(lines, 'add', 'Duty: New duty')).toBe(true)
    expect(hasLine(lines, 'remove', 'Duty: Keep duty')).toBe(false)
    expect(hasLine(lines, 'remove', 'Role: Host')).toBe(false)
  })

  test('a Staffing diff covers staff fields, added or removed staff, and subscriptions', () => {
    const before = staffing({
      staff: [staffMember()],
      subscriptions: [subscription()],
    })
    const helper = staffMember({
      key: helperKey, name: 'Helper', model: 'model-h', roles: [checkerRole.key],
      brief: { _tag: 'None' }, subagents: { _tag: 'Present', count: 1, model: 'model-h', roles: [checkerRole.key] },
      subscription: secondSubscriptionKey, why: 'Checks the work.',
    })
    const after = staffing({
      staff: [
        staffMember({
          model: 'model-b', brief: { _tag: 'None' },
          subagents: { _tag: 'Present', count: 1, model: 'model-b', roles: [hostRole.key] },
          why: 'Leads the changed work.',
        }),
        helper,
      ],
      subscriptions: [
        { ...subscription(), sessions: { _tag: 'Limited', max: 3 } },
        subscription(secondSubscriptionKey, 'fixed-other', 1),
      ],
    })
    const proposalAfter = proposal({
      key: 'proposal:staffing', value: after, phase: waiting(),
      basis: { _tag: 'Version', version: { kind: 'Staffing', name: Name.make('staffing'), number: 1 } },
    })
    const current = project([proposalAfter])
    const beforeGuidance = guidance([['Staffing/staffing@1', before]])
    const lines = pipelineDiff(current, beforeGuidance, proposalAfter)

    expect(hasLine(lines, 'remove', 'Model (Lead): model-a')).toBe(true)
    expect(hasLine(lines, 'add', 'Model (Lead): model-b')).toBe(true)
    expect(hasLine(lines, 'remove', 'Custom instruction (Lead): Keep it short.')).toBe(true)
    expect(hasLine(lines, 'add', 'Custom instruction (Lead): None')).toBe(true)
    expect(hasLine(lines, 'remove', 'Subagents (Lead): None')).toBe(true)
    expect(hasLine(lines, 'add', 'Subagents (Lead): 1 · model-b · Host')).toBe(true)
    expect(hasLine(lines, 'add', 'Staff: Helper')).toBe(true)
    expect(hasLine(lines, 'add', 'Roles (Helper): Checker')).toBe(true)
    expect(hasLine(lines, 'add', `Subscription (Helper): fixed-other · test`)).toBe(true)
    expect(hasLine(lines, 'remove', `Subscription: ${localSubscriptionKey} · fixed · test`)).toBe(true)
    expect(hasLine(lines, 'add', `Subscription: ${localSubscriptionKey} · fixed · test`)).toBe(true)
    expect(hasLine(lines, 'add', `Subscription: ${secondSubscriptionKey} · fixed-other · test`)).toBe(true)

    const acceptedBefore = proposal({
      key: 'proposal:accepted-staff', value: before, phase: accepted(1), changedIn: 1,
    })
    const firstProposal = proposal({
      key: 'proposal:first-staff', value: after, phase: drafting(), changedIn: 2,
    })
    const acceptedProject = project([acceptedBefore, firstProposal])
    expect(previousAcceptedValue(acceptedProject, new Map(), firstProposal)).toEqual(before)
    const acceptedLines = pipelineDiff(acceptedProject, new Map(), firstProposal)
    expect(hasLine(acceptedLines, 'remove', 'Model (Lead): model-a')).toBe(true)
    expect(hasLine(acceptedLines, 'add', 'Model (Lead): model-b')).toBe(true)

    const planOnly = proposal({ key: 'proposal:new-staff', value: before, phase: drafting() })
    const firstLines = pipelineDiff(project([planOnly]), new Map(), planOnly)
    expect(firstLines.every((line) => line.kind === 'add')).toBe(true)
    expect(hasLine(firstLines, 'add', 'Staff: Lead')).toBe(true)
    expect(hasLine(firstLines, 'add', `Subscription: ${localSubscriptionKey}`)).toBe(true)
  })
})



// ---- rendered pipeline bar (browser-safe hooks harness) ----

type HostNode = Readonly<{ type: unknown; props: Record<string, unknown> }>

const hookOptions = options as unknown as {
  __r?: (node: unknown) => void
  diffed?: (node: unknown) => void
  __s?: boolean
}

const withHookContext = <A>(node: VNode<Record<string, unknown>>, run: () => A): A => {
  const component = {
    props: node.props,
    __h: [],
    __v: { __m: [0, 0], __: null },
    setState: () => {},
  }
  const fake = { ...node, __c: component }
  const prior = hookOptions.__s
  hookOptions.__s = true
  try {
    hookOptions.__r?.(fake)
    return run()
  } finally {
    hookOptions.__s = prior
    hookOptions.diffed?.(fake)
  }
}

const expandNode = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(expandNode)
  if (node === null || typeof node !== 'object') return node
  const vnode = node as VNode<Record<string, unknown>>
  if (typeof vnode.type === 'function') {
    const rendered = withHookContext(vnode, () =>
      (vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props))
    return expandNode(rendered)
  }
  const props = vnode.props ?? {}
  if (props.children === undefined) return vnode
  return { ...vnode, props: { ...props, children: expandNode(props.children) } }
}

const mountPipeline = (props: Parameters<typeof workPipeline>[0]) => {
  const factory = workPipeline(props) as VNode<Record<string, unknown>>
  const view = factory.type as unknown as (props: Record<string, unknown>) => unknown
  const component = {
    props: factory.props,
    __h: [],
    __v: { __m: [0, 0], __: null },
    setState: () => {},
  }
  const node = { ...factory, __c: component }
  const render = (): unknown => {
    const prior = hookOptions.__s
    hookOptions.__s = true
    try {
      hookOptions.__r?.(node)
      return expandNode(view(factory.props))
    } finally {
      hookOptions.__s = prior
      hookOptions.diffed?.(node)
    }
  }
  return { render }
}

const findVNodes = (root: unknown, match: (node: HostNode) => boolean): HostNode[] => {
  const found: HostNode[] = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) walk(item); return }
    if (value === null || typeof value !== 'object') return
    const vnode = value as VNode<Record<string, unknown>>
    const props = vnode.props ?? {}
    const node = { type: vnode.type, props }
    if (match(node)) found.push(node)
    walk(toChildArray(props.children ?? []))
  }
  walk(root)
  return found
}

const textOf = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node !== null && typeof node === 'object') {
    const vnode = node as VNode<Record<string, unknown>>
    return textOf(vnode.props?.children ?? '')
  }
  return ''
}

const guideDirection = Schema.decodeUnknownSync(Direction)({
  ...directionAfter,
  name: 'Guide the release',
})

const renderPipelineFixture = () => project([
  proposal({ key: 'proposal:base', value: baseDirection, phase: accepted(1), changedIn: 1 }),
  proposal({ key: 'proposal:writer', value: roleValue('Writer'), phase: drafting(), changedIn: 2 }),
  proposal({ key: 'proposal:resp-draft', value: editedRoleValue(), phase: drafting(), changedIn: 3 }),
  proposal({ key: 'proposal:staffing', value: staffing(), phase: reviewing(), changedIn: 4 }),
  proposal({
    key: 'proposal:major', value: guideDirection,
    phase: waiting({ _tag: 'Reviewed', findings: emptyFindings, risk: { _tag: 'Major', why: 'The direction purpose changes' } }),
    basis: { _tag: 'Version', version: { kind: 'Direction', name: baseDirection.name, number: 1 } },
    changedIn: 5,
  }),
  proposal({
    key: 'proposal:resp-wait', value: editedRoleValue(),
    phase: waiting({ _tag: 'Reviewed', findings: emptyFindings, risk: { _tag: 'Major', why: 'The role responsibility changes' } }),
    changedIn: 6,
  }),
  proposal({ key: 'proposal:settings', value: settingsValue(), phase: waiting(), changedIn: 7 }),
  contractProposal,
  proposal({ key: 'proposal:removed', value: roleValue('Old role'), phase: removed(), changedIn: 8 }),
])

const pipelineProps = () => ({ project: renderPipelineFixture(), guidance: guidance([]) })

const pipelineCardLabels = (root: unknown): string[] =>
  findVNodes(root, (node) => {
    const classes = String(node.props.class ?? '').split(/\s+/u)
    return classes.includes('cc')
  }).map((node) => String(node.props['aria-label'] ?? node.props.title ?? ''))

describe('workPipeline rendering', () => {
  test('workPipeline renders the three live guidance stages with counts', () => {
    const { render } = mountPipeline(pipelineProps())
    const tree = render()
    const header = findVNodes(tree, (node) => node.props.class === 'pipet')[0]!
    expect(header.props['aria-label']).toBe('Pipeline · 5 changes · 2 waits for you')
    expect(header.props['aria-expanded']).toBe(true)
    const stages = findVNodes(tree, (node) =>
      typeof node.props.class === 'string' && node.props.class.split(/\s+/u).includes('seg'))
    expect(stages).toHaveLength(3)
    expect(stages.map((stage) => {
      const head = findVNodes(stage.props.children, (node) => node.props.class === 'segh')[0]!
      const parts = toChildArray(head.props.children as never)
      return [textOf(parts[0]), textOf(parts[1])]
    })).toEqual([
      ['Drafting', '2'], ['Reviewing', '1'], ['Waits for you', '2'],
    ])
  })

  test('workPipeline card labels show kind, title, author, risk', () => {
    const { render } = mountPipeline(pipelineProps())
    const tree = render()
    const labels = pipelineCardLabels(tree)
    expect(labels).toEqual(expect.arrayContaining([
      expect.stringContaining('Role · Writer · by you · Major — A role is added.'),
      expect.stringContaining('Role · Host · by you'),
      expect.stringContaining('Staffing · Staffing · by you'),
      expect.stringContaining('Direction · Guide the release · by you · Major — The direction purpose changes'),
    ]))
    const cards = findVNodes(tree, (node) =>
      typeof node.props.class === 'string' && node.props.class.split(/\s+/u).includes('cc'))
    const writerCard = cards.find((card) => String(card.props.class).includes('cc') &&
      String(card.props['aria-label'] ?? card.props.title).includes('Role · Writer'))!
    expect(textOf(findVNodes(writerCard.props.children, (node) => node.props.class === 'ck2')[0]!))
      .toContain('Role · Major — A role is added.')
    expect(findVNodes(writerCard.props.children, (node) => node.type === 'small')[0]?.props.children).toBe('by you')
  })

  test('the pipeline fold button toggles the bar', () => {
    const { render } = mountPipeline(pipelineProps())
    let tree = render()
    const sectionOf = () => findVNodes(tree, (node) =>
      node.type === 'section' && String(node.props.class ?? '').includes('pipe'))[0]!
    const headerOf = () => findVNodes(tree, (node) => node.props.class === 'pipet')[0]!
    const listOf = () => findVNodes(tree, (node) => node.props.id === 'pipeline-list')[0]!
    expect(String(sectionOf().props.class)).not.toContain('shut')
    expect(headerOf().props['aria-expanded']).toBe(true)
    expect(listOf().props.inert).toBe(false)
    ;(headerOf().props.onClick as () => void)()
    tree = render()
    expect(String(sectionOf().props.class)).toContain('shut')
    expect(headerOf().props['aria-expanded']).toBe(false)
    expect(listOf().props.inert).toBe(true)
    ;(headerOf().props.onClick as () => void)()
    tree = render()
    expect(String(sectionOf().props.class)).not.toContain('shut')
    expect(headerOf().props['aria-expanded']).toBe(true)
    expect(listOf().props.inert).toBe(false)
  })

  test('a stage with several changes shows a stack', () => {
    const { render } = mountPipeline(pipelineProps())
    const stack = findVNodes(render(), (node) => node.props.class === 'cstack')[0]!
    expect(stack.props['aria-label']).toBe('2 changes in Drafting')
    expect(stack.props.title).toBe('Writer · Role, by you\nHost · Role, by you')
    const more = findVNodes(stack.props.children, (node) => node.props.class === 'more')[0]!
    expect(textOf(more)).toBe('+1 more')
  })

  test('the pipeline stack list carries every change', () => {
    const { render } = mountPipeline(pipelineProps())
    const stack = findVNodes(render(), (node) => node.props.class === 'cstack')[0]!
    const list = findVNodes(stack.props.children, (node) =>
      node.type === 'ul' && node.props.class === 'pipe-stack-list')[0]!
    expect(list.props.role).toBe('list')
    expect(list.props['aria-label']).toBe('Changes in Drafting')
    const items = findVNodes(list.props.children, (node) => node.type === 'li')
    expect(items).toHaveLength(2)
    expect(items.map((item) => pipelineCardLabels(item.props.children))).toEqual([
      [expect.stringContaining('Role · Writer')],
      [expect.stringContaining('Role · Host')],
    ])
  })

  test('the Major waiting card opens the change diff', () => {
    const { render } = mountPipeline(pipelineProps())
    let tree = render()
    const open = findVNodes(tree, (node) =>
      String(node.props['aria-label'] ?? '').includes('Guide the release') &&
      String(node.props['aria-label'] ?? '').endsWith('Open the change diff.'))[0]!
    expect(open).toBeDefined()
    ;(open.props.onClick as () => void)()
    tree = render()
    const dialog = findVNodes(tree, (node) => node.type === 'div' && node.props.role === 'dialog')[0]!
    expect(dialog.props['aria-label']).toBe('Guide the release')
    const chip = findVNodes(dialog.props.children, (node) =>
      String(node.props.class ?? '').includes('chip'))[0]!
    expect(textOf(chip)).toBe('Major — The direction purpose changes')
    const text = textOf(dialog)
    expect(text).toContain('Show evidence for every result with proof.')
    expect(text).toContain('Each result names what it changed and the check that passed.')
  })

  test('the Major change diff shows added/removed lines', () => {
    const { render } = mountPipeline(pipelineProps())
    let tree = render()
    const open = findVNodes(tree, (node) =>
      String(node.props['aria-label'] ?? '').includes('Guide the release') &&
      String(node.props['aria-label'] ?? '').endsWith('Open the change diff.'))[0]!
    ;(open.props.onClick as () => void)()
    tree = render()
    const added = findVNodes(tree, (node) =>
      typeof node.props.class === 'string' && node.props.class.split(/\s+/u).includes('add')).map(textOf)
    const removed = findVNodes(tree, (node) =>
      typeof node.props.class === 'string' && node.props.class.split(/\s+/u).includes('del')).map(textOf)
    expect(added).toEqual(expect.arrayContaining([
      '+ Name: Guide the release',
      '+ Summary: Show evidence for every result with proof.',
      '+ Brief: A direction with a scoped rule and a security check.',
      '+ Label: stage-name',
    ]))
    expect(removed).toEqual(expect.arrayContaining([
      '− Name: Write a document',
      '− Summary: Show the evidence for every result.',
      '− Brief: A direction with a scoped rule.',
    ]))
  })

  test('the Major change dialog shows no decision controls', () => {
    const { render } = mountPipeline(pipelineProps())
    let tree = render()
    const open = findVNodes(tree, (node) =>
      String(node.props['aria-label'] ?? '').includes('Guide the release') &&
      String(node.props['aria-label'] ?? '').endsWith('Open the change diff.'))[0]!
    ;(open.props.onClick as () => void)()
    tree = render()
    const dialog = findVNodes(tree, (node) => node.type === 'div' && node.props.role === 'dialog')[0]!
    expect(findVNodes(dialog.props.children, (node) =>
      ['form', 'input', 'select', 'textarea'].includes(String(node.type)))).toHaveLength(0)
    const buttons = findVNodes(dialog.props.children, (node) => node.type === 'button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]?.props['aria-label']).toBe('Close')
    expect(findVNodes(dialog.props.children, (node) =>
      node.type === 'button' && /accept|send back|remove|decide/iu.test(String(node.props['aria-label'] ?? '')))).toHaveLength(0)
  })

  test('the Major change dialog tells the host to decide', () => {
    const { render } = mountPipeline(pipelineProps())
    let tree = render()
    const open = findVNodes(tree, (node) =>
      String(node.props['aria-label'] ?? '').includes('Guide the release') &&
      String(node.props['aria-label'] ?? '').endsWith('Open the change diff.'))[0]!
    ;(open.props.onClick as () => void)()
    tree = render()
    const tell = findVNodes(tree, (node) =>
      typeof node.props.class === 'string' && node.props.class.split(/\s+/u).includes('tell-host'))[0]!
    expect(textOf(tell)).toBe('Tell the host what you decide.')
  })
})
