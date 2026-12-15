// The pipeline bar: the live guidance changes (Direction, Role, Responsibility and Staffing)
// moving through Drafting -> Reviewing -> Waits for you, with a diff modal for a Major change
// waiting for the owner. The page is view-only: the owner tells the host what to decide.
//
// Classes kept consistent with the work-page design so the page stylesheet can style them:
// .pipe, .shut, .pipet, .plw, .pli, .pl, .seg, .segh, .cnt, .cstack, .cc, .empty, .you,
// .warm, .ck2, .more. New minimal class: .pipe-stack-list (the accessible stack popover list;
// shown on hover/focus by the stylesheet, present in the markup for keyboard and screen
// readers). The proposal modal reuses the existing .diff and summaryView classes.
import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import {
  Name, Words, actorFor, guidanceOfProject, guidanceValue, latestGuidance, projectStaffing,
  proposalChangeMajor, proposalItem, roleOf, staffByKey,
  type Direction, type Of, type Project, type Proposal, type ProposalValue, type Risk, type RoleKey,
  type Staff, type StaffingPlan, type Subscription, type SubscriptionKey, type Summary, type Version,
} from '../../../core/schema/project.ts'
import { taskProblemWords } from '../../../core/derived/project/owner-waits.ts'
import { proposalTitle, riskWords } from './project-proposal.ts'
import { summaryView } from './summary.ts'
import { modal } from './modal.ts'
import { estimateWords, subagentsWords } from './model.ts'
import { staffInstructionLabel, staffInstructionWords, summaryWords, tellHostWords } from '../../words/project.ts'

// The pipeline's stages fix order and wording; Accepted and Removed are not shown (P7).
export const PIPELINE_STAGES = [
  { stage: 'Drafting', label: 'Drafting' },
  { stage: 'Reviewing', label: 'Reviewing' },
  { stage: 'WaitingForOwner', label: 'Waits for you' },
] as const satisfies readonly {
  readonly stage: 'Drafting' | 'Reviewing' | 'WaitingForOwner'
  readonly label: string
}[]
export type PipelineStage = (typeof PIPELINE_STAGES)[number]['stage']

const PIPELINE_KINDS = ['Direction', 'Role', 'Responsibility', 'Staffing'] as const
export type PipelineKind = (typeof PIPELINE_KINDS)[number]
const isPipelineKind = (tag: string): tag is PipelineKind =>
  (PIPELINE_KINDS as readonly string[]).includes(tag)

const stageOf = (proposal: Proposal): PipelineStage | undefined => {
  switch (proposal.phase._tag) {
    case 'Drafting':
    case 'Reviewing':
    case 'WaitingForOwner':
      return proposal.phase._tag
    case 'Accepted':
    case 'Removed':
      return undefined
  }
}

// Guidance proposals only: Settings and Contract are never pipeline cards, and Accepted and
// Removed proposals are versions or history. Onboarding and Fix subjects carry the same
// ProjectProposal value, so both are included while live.
export const isPipelineProposal = (proposal: Proposal): boolean =>
  isPipelineKind(proposal.subject.value._tag) && stageOf(proposal) !== undefined

const byChangedIn = (left: Proposal, right: Proposal): number =>
  Number(left.changedIn) - Number(right.changedIn) || String(left.key).localeCompare(String(right.key))

// The live pipeline proposals, oldest change first; stage order is applied by pipelineColumns.
export const pipelineProposals = (project: Project): readonly Proposal[] =>
  [...project.proposals.values()].filter(isPipelineProposal).sort(byChangedIn)

// A stored Risk on WaitingForOwner or sent-back Drafting is the reviewer's own judgement.
// Reviewing carries none yet. When there is no stored risk, the engine's structural Major
// rule still forces Major with its reason; otherwise no risk is shown.
export const pipelineRisk = (
  project: Project,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  proposal: Proposal,
): Risk | undefined => {
  const phase = proposal.phase
  if (phase._tag === 'WaitingForOwner' && phase.review._tag === 'Reviewed') return phase.review.risk
  if (phase._tag === 'Drafting' && phase.feedback._tag === 'Review') return phase.feedback.risk
  const forced = proposalChangeMajor(project, guidance, proposal)
  return forced === undefined ? undefined : { _tag: 'Major', why: forced }
}

// The proposer as the owner reads it: a staff member's name (through the session actor and
// the staffing plan), or "you" when the owner's own Human actor proposed it.
export const pipelineAuthor = (
  project: Project,
  input: Proposal | Proposal['proposer'],
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue> = guidanceOfProject(project),
): Of<typeof Words> => {
  const actor = 'proposer' in input ? input.proposer : input
  if (actor._tag === 'Human') return Words.make('you')
  const recipient = actorFor(project, actor)
  if (recipient?._tag === 'Staff') {
    const staff = staffByKey(project, recipient.key, guidance)
    return Words.make(staff === undefined ? String(recipient.key) : String(staff.name))
  }
  return Words.make(String(actor.key))
}

// The card title is the existing proposal title wording; the kind is the proposal value tag.
export const pipelineTitle = (project: Project, value: ProposalValue): Of<typeof Words> =>
  Words.make(proposalTitle(project, value))
export const pipelineSummary = (value: ProposalValue): Summary | undefined =>
  value._tag === 'Direction' || value._tag === 'Role' || value._tag === 'Responsibility'
    ? value.summary
    : undefined

export interface PipelineCard {
  readonly key: Proposal['key']
  readonly proposal: Proposal
  readonly stage: PipelineStage
  readonly kind: PipelineKind
  readonly title: Of<typeof Words>
  readonly author: Of<typeof Words>
  readonly risk: Risk | undefined
  readonly changedIn: Proposal['changedIn']
}

const cardOf = (
  project: Project,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  proposal: Proposal,
): PipelineCard => {
  const stage = stageOf(proposal)
  const kind = proposal.subject.value._tag
  if (stage === undefined || !isPipelineKind(kind))
    throw new Error('Only a live guidance proposal is a pipeline card.')
  return {
    key: proposal.key,
    proposal,
    stage,
    kind,
    title: pipelineTitle(project, proposal.subject.value),
    author: pipelineAuthor(project, proposal, guidance),
    risk: pipelineRisk(project, guidance, proposal),
    changedIn: proposal.changedIn,
  }
}

export const pipelineCards = (
  project: Project,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue> = guidanceOfProject(project),
): readonly PipelineCard[] => pipelineProposals(project).map((proposal) => cardOf(project, guidance, proposal))

export interface PipelineColumn {
  readonly stage: PipelineStage
  readonly label: (typeof PIPELINE_STAGES)[number]['label']
  readonly cards: readonly PipelineCard[]
}

export const pipelineColumns = (
  project: Project,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue> = guidanceOfProject(project),
): readonly PipelineColumn[] => {
  const cards = pipelineCards(project, guidance)
  return PIPELINE_STAGES.map(({ stage, label }) => ({
    stage, label, cards: cards.filter((card) => card.stage === stage),
  }))
}

export interface PipelineSelection {
  readonly columns: readonly PipelineColumn[]
  readonly cards: readonly PipelineCard[]
  readonly waiting: readonly PipelineCard[]
}

export const selectPipeline = (
  project: Project,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue> = guidanceOfProject(project),
): PipelineSelection => {
  const columns = pipelineColumns(project, guidance)
  const cards = columns.flatMap((column) => column.cards)
  const waiting = columns.find((column) => column.stage === 'WaitingForOwner')?.cards ?? []
  return { columns, cards, waiting }
}

// The folded header line: Pipeline · N changes · M waits for you. The wait segment appears
// when at least one change waits, as in the design; change/wait singular/plural follow count.
export const pipelineHeaderWords = (changes: number, waits: number): Of<typeof Words> => {
  const change = `${changes} change${changes === 1 ? '' : 's'}`
  const wait = waits > 0 ? ` · ${waits} wait${waits === 1 ? '' : 's'} for you` : ''
  return Words.make(`Pipeline · ${change}${wait}`)
}

export interface PipelineDiffLine {
  readonly kind: 'add' | 'remove'
  readonly text: Of<typeof Words>
}

const addLine = (lines: PipelineDiffLine[], text: string): void => {
  lines.push({ kind: 'add', text: Words.make(text) })
}
const removeLine = (lines: PipelineDiffLine[], text: string): void => {
  lines.push({ kind: 'remove', text: Words.make(text) })
}

const diffText = (
  lines: PipelineDiffLine[], label: string, before: string | undefined, after: string | undefined,
): void => {
  if (before === after) return
  if (before !== undefined) removeLine(lines, `${label}: ${before}`)
  if (after !== undefined) addLine(lines, `${label}: ${after}`)
}

const diffStrings = (
  lines: PipelineDiffLine[], label: string, before: readonly string[], after: readonly string[],
): void => {
  const remaining = [...before]
  const added: string[] = []
  for (const item of after) {
    const at = remaining.indexOf(item)
    if (at < 0) added.push(item)
    else remaining.splice(at, 1)
  }
  for (const item of remaining) removeLine(lines, `${label}: ${item}`)
  for (const item of added) addLine(lines, `${label}: ${item}`)
}

const diffSummaryLines = (
  lines: PipelineDiffLine[], label: string, before: Summary | undefined, after: Summary | undefined,
): void => {
  if (before === undefined && after === undefined) return
  if (before === undefined) {
    addLine(lines, `${label}: ${after!.lead}`)
    for (const point of after!.points) addLine(lines, `${label} point: ${point}`)
    return
  }
  if (after === undefined) {
    removeLine(lines, `${label}: ${before.lead}`)
    for (const point of before.points) removeLine(lines, `${label} point: ${point}`)
    return
  }
  if (before.lead !== after.lead) {
    removeLine(lines, `${label}: ${before.lead}`)
    addLine(lines, `${label}: ${after.lead}`)
  }
  diffStrings(lines, `${label} point`, before.points, after.points)
}

const diffKeyed = <T>(
  lines: PipelineDiffLine[],
  before: readonly T[],
  after: readonly T[],
  keyOf: (item: T) => string,
  format: (item: T) => string,
): void => {
  const beforeMap = new Map(before.map((item) => [keyOf(item), item] as const))
  const afterMap = new Map(after.map((item) => [keyOf(item), item] as const))
  for (const old of before) {
    const now = afterMap.get(keyOf(old))
    if (now === undefined) removeLine(lines, format(old))
    else if (JSON.stringify(old) !== JSON.stringify(now)) {
      removeLine(lines, format(old))
      addLine(lines, format(now))
    }
  }
  for (const now of after) if (!beforeMap.has(keyOf(now))) addLine(lines, format(now))
}

const roleNameOf = (project: Project, key: Of<typeof RoleKey>): string => {
  const role = roleOf(project.roles, key)
  return role === undefined ? String(key) : String(role.name)
}

const whereWords = (where: Direction['stages'][number]['where']): string =>
  where._tag === 'Project'
    ? 'in the project'
    : where._tag === 'File'
      ? String(where.file)
      : `${where.file}:${where.lines.first}–${where.lines.last}`

const scopeWords = (
  project: Project, scope: Direction['standards'][number]['scope'],
): string => scope._tag === 'Everywhere'
  ? 'Everywhere'
  : [
    `role ${scope.role._tag === 'Anyone' ? 'anyone' : roleNameOf(project, scope.role.key)}`,
    ...scope.labels.map((label) => `${label.name}=${label.value}`),
  ].join(' · ')

const quotePlace = (quote: {
  readonly file: unknown
  readonly lines: { readonly first: unknown; readonly last: unknown }
}): string => `${quote.file}:${quote.lines.first}–${quote.lines.last}`

const ruleWords = (standardName: string, rule: Direction['standards'][number]['rules'][number]): string => {
  const verification = rule.verification._tag === 'Command'
    ? `command ${rule.verification.text}`
    : `prompt ${rule.verification.question} (${quotePlace(rule.verification.source)}: ${rule.verification.source.text})`
  const example = (item: Direction['standards'][number]['rules'][number]['examples']['holds'][number]): string =>
    item._tag === 'Quote' ? `${quotePlace(item)} ${item.text}` : String(item.text)
  const holds = rule.examples.holds.map(example).join(' | ')
  const breaks = rule.examples.breaks.map(example).join(' | ')
  const known = rule.knownBreaks.length === 0
    ? ''
    : ` · known breaks: ${rule.knownBreaks.map((quote) => `${quotePlace(quote)} ${quote.text}`).join(' | ')}`
  return `Rule: ${standardName} / ${rule.name} · ${rule.brief} · ${verification} · holds: ${holds} · breaks: ${breaks}${known}`
}

const artifactWords = (artifact: Direction['artifacts'][number]): string =>
  `Artifact: ${artifact.name} · ${artifact.access} · ${artifact.count} · ${artifact.brief}`

const stageWords = (project: Project, stage: Direction['stages'][number]): string =>
  `Stage: ${stage.name} · role ${roleNameOf(project, stage.role)} · ${stage.brief} · ${whereWords(stage.where)}`

const relationWords = (relation: Direction['relations'][number]): string =>
  `Relation: ${relation.name} · ${relation.from} → ${relation.to} · ${relation.kind} · ` +
  `${summaryWords(relation.summary)} · hands over: ${relation.handsOver} · expects back: ${relation.expectsBack}`

const standardWords = (project: Project, standard: Direction['standards'][number]): string =>
  `Standard: ${standard.name} · ${summaryWords(standard.summary)} · brief: ${standard.brief} · ` +
  `scope: ${scopeWords(project, standard.scope)}`

const diffDirection = (
  lines: PipelineDiffLine[], project: Project, beforeValue: ProposalValue | undefined, after: Direction,
): void => {
  const before = beforeValue?._tag === 'Direction' ? beforeValue : undefined
  diffText(lines, 'Name', before === undefined ? undefined : String(before.name), String(after.name))
  diffSummaryLines(lines, 'Summary', before?.summary, after.summary)
  diffText(lines, 'Brief', before === undefined ? undefined : String(before.brief), String(after.brief))
  if (before === undefined) {
    addLine(lines, `Source: ${sourceWords(after.source)}`)
  } else if (JSON.stringify(before.source) !== JSON.stringify(after.source)) {
    removeLine(lines, `Source: ${sourceWords(before.source)}`)
    addLine(lines, `Source: ${sourceWords(after.source)}`)
  }
  diffStrings(lines, 'Label', before?.labels ?? [], after.labels)
  diffKeyed(
    lines, before?.artifacts ?? [], after.artifacts,
    (artifact) => String(artifact.name), artifactWords,
  )
  diffKeyed(
    lines, before?.stages ?? [], after.stages,
    (stage) => String(stage.name), (stage) => stageWords(project, stage),
  )
  diffKeyed(
    lines, before?.relations ?? [], after.relations,
    (relation) => `${relation.name}|${relation.from}|${relation.to}|${relation.kind}`, relationWords,
  )

  const beforeStandards = new Map((before?.standards ?? []).map((standard) => [String(standard.name), standard]))
  const afterStandards = new Map(after.standards.map((standard) => [String(standard.name), standard]))
  for (const old of before?.standards ?? []) {
    const name = String(old.name)
    const now = afterStandards.get(name)
    if (now === undefined) {
      removeLine(lines, standardWords(project, old))
      for (const rule of old.rules) removeLine(lines, ruleWords(name, rule))
      continue
    }
    if (JSON.stringify(old) === JSON.stringify(now)) continue
    diffSummaryLines(lines, `Standard ${name} summary`, old.summary, now.summary)
    diffText(lines, `Standard ${name} brief`, String(old.brief), String(now.brief))
    if (JSON.stringify(old.scope) !== JSON.stringify(now.scope))
      diffText(lines, `Standard ${name} scope`, scopeWords(project, old.scope), scopeWords(project, now.scope))
    diffKeyed(lines, old.rules, now.rules, (rule) => String(rule.name), (rule) => ruleWords(name, rule))
  }
  for (const now of after.standards) {
    if (beforeStandards.has(String(now.name))) continue
    addLine(lines, standardWords(project, now))
    for (const rule of now.rules) addLine(lines, ruleWords(String(now.name), rule))
  }
}

const sourceWords = (source: Direction['source']): string =>
  source._tag === 'Local'
    ? 'Local'
    : `Company · ${source.repository} · ${source.commit} · ${source.folder}`

type RoleLike = Extract<ProposalValue, { readonly _tag: 'Role' | 'Responsibility' }>
const roleLikeOf = (value: ProposalValue | undefined): RoleLike | undefined =>
  value?._tag === 'Role' || value?._tag === 'Responsibility' ? value : undefined
const roleHeadingOf = (project: Project, value: RoleLike): string =>
  value._tag === 'Role' ? String(value.name) : roleNameOf(project, value.role)

const diffRole = (
  lines: PipelineDiffLine[], project: Project, beforeValue: ProposalValue | undefined, after: RoleLike,
): void => {
  const before = roleLikeOf(beforeValue)
  diffText(lines, 'Role', before === undefined ? undefined : roleHeadingOf(project, before), roleHeadingOf(project, after))
  diffText(lines, 'Icon', before?.icon, after.icon)
  diffSummaryLines(lines, 'Summary', before?.summary, after.summary)
  diffText(lines, 'Introduction', before?.introduction, after.introduction)
  diffStrings(lines, 'Duty', before?.duties ?? [], after.duties)
}

const subscriptionLabel = (
  plan: Pick<StaffingPlan, 'subscriptions'> | undefined, key: Of<typeof SubscriptionKey>,
): string => {
  const subscription = plan?.subscriptions.get(key)
  return subscription === undefined ? String(key) : `${subscription.plan} · ${subscription.account}`
}

const subscriptionLine = (subscription: Subscription): string => {
  const sessions = subscription.sessions._tag === 'Limited'
    ? `${subscription.sessions.max} sessions`
    : 'Unlimited sessions'
  return `Subscription: ${subscription.key} · ${subscription.plan} · ${subscription.account} · ` +
    `window ${subscription.usageWindow} minutes · ${sessions} · estimate ${estimateWords(subscription.estimate)}`
}

const staffAllLines = (
  project: Project,
  plan: Pick<StaffingPlan, 'subscriptions'>,
  member: Staff,
): readonly string[] => {
  const label = (field: string) => `${field} (${member.name})`
  return [
    `Staff: ${member.name}`,
    `${label('Model')}: ${member.model}`,
    `${label('Roles')}: ${member.roles.map((role) => roleNameOf(project, role)).join(', ')}`,
    `${label('Launch')}: ${member.launch}`,
    `${label(staffInstructionLabel)}: ${staffInstructionWords(member)}`,
    `${label('Subagents')}: ${subagentsWords(project, member)}`,
    `${label('Subscription')}: ${subscriptionLabel(plan, member.subscription)}`,
    `${label('Checks')}: ${member.checks.map((check) => check._tag).join(', ')}`,
    `${label('Why')}: ${member.why}`,
  ]
}

const diffStaffing = (
  lines: PipelineDiffLine[], project: Project, beforeValue: ProposalValue | undefined,
  after: Extract<ProposalValue, { readonly _tag: 'Staffing' }>,
): void => {
  const before = beforeValue?._tag === 'Staffing' ? beforeValue : undefined
  if (before === undefined) {
    for (const member of after.staff.values())
      for (const text of staffAllLines(project, after, member)) addLine(lines, text)
    for (const subscription of after.subscriptions.values()) addLine(lines, subscriptionLine(subscription))
    return
  }
  for (const [key, old] of before.staff) {
    const now = after.staff.get(key)
    if (now === undefined) {
      for (const text of staffAllLines(project, before, old)) removeLine(lines, text)
      continue
    }
    if (JSON.stringify(old) === JSON.stringify(now)) continue
    const oldName = String(old.name)
    const newName = String(now.name)
    const at = (field: string) => `${field} (${newName})`
    if (oldName !== newName) diffText(lines, 'Staff name', oldName, newName)
    diffText(lines, at('Model'), String(old.model), String(now.model))
    diffText(lines, at('Roles'),
      old.roles.map((role) => roleNameOf(project, role)).join(', '),
      now.roles.map((role) => roleNameOf(project, role)).join(', '))
    diffText(lines, at('Launch'), String(old.launch), String(now.launch))
    diffText(lines, at(staffInstructionLabel), staffInstructionWords(old), staffInstructionWords(now))
    diffText(lines, at('Subagents'), subagentsWords(project, old), subagentsWords(project, now))
    diffText(lines, at('Subscription'),
      subscriptionLabel(before, old.subscription), subscriptionLabel(after, now.subscription))
    diffText(lines, at('Checks'),
      old.checks.map((check) => check._tag).join(', '),
      now.checks.map((check) => check._tag).join(', '))
    diffText(lines, at('Why'), String(old.why), String(now.why))
  }
  for (const [key, now] of after.staff) {
    if (before.staff.has(key)) continue
    for (const text of staffAllLines(project, after, now)) addLine(lines, text)
  }
  for (const [key, old] of before.subscriptions) {
    const now = after.subscriptions.get(key)
    if (now === undefined) removeLine(lines, subscriptionLine(old))
    else if (JSON.stringify(old) !== JSON.stringify(now)) {
      removeLine(lines, subscriptionLine(old))
      addLine(lines, subscriptionLine(now))
    }
  }
  for (const [key, now] of after.subscriptions) {
    if (!before.subscriptions.has(key)) addLine(lines, subscriptionLine(now))
  }
}

type GuidanceItem = NonNullable<ReturnType<typeof proposalItem>>

const latestAccepted = (
  project: Project,
  matches: (proposal: Proposal) => boolean,
): ProposalValue | undefined => {
  let found: { readonly number: number; readonly value: ProposalValue } | undefined
  for (const proposal of project.proposals.values()) {
    if (proposal.phase._tag !== 'Accepted' || !matches(proposal)) continue
    const number = Number(proposal.phase.number)
    if (found === undefined || number > found.number) found = { number, value: proposal.subject.value }
  }
  return found?.value
}

const acceptedForItem = (project: Project, item: GuidanceItem): ProposalValue | undefined =>
  latestAccepted(project, (proposal) => {
    const other = proposalItem(proposal)
    return other !== undefined && other.kind === item.kind && other.name === item.name
  })

const acceptedForVersion = (project: Project, version: Version): ProposalValue | undefined =>
  latestAccepted(project, (proposal) =>
    proposal.phase._tag === 'Accepted' && Number(proposal.phase.number) === Number(version.number) &&
    (() => {
      const item = proposalItem(proposal)
      return item !== undefined && item.kind === version.kind && item.name === version.name
    })())

// The accepted value a proposal changes, from its basis when it names one, else the latest
// guidance item, else a local accepted proposal. A first proposal of its kind has none.
export const previousAcceptedValue = (
  project: Project,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  proposal: Proposal,
): ProposalValue | undefined => {
  const value = proposal.subject.value
  if (value._tag === 'Contract' || value._tag === 'Settings') return undefined
  if (proposal.basis._tag === 'Version') {
    const basis = proposal.basis.version
    const direct = guidanceValue(guidance, basis) ?? acceptedForVersion(project, basis)
    if (direct !== undefined) return direct
    const latest = latestGuidance(guidance, basis.kind, basis.name)
    if (latest !== undefined) return latest.value
    const accepted = acceptedForItem(project, { kind: basis.kind, name: basis.name })
    if (accepted !== undefined) return accepted
  }
  const item = proposalItem(proposal)
  if (item !== undefined) {
    const latest = latestGuidance(guidance, item.kind, item.name)
    if (latest !== undefined) return latest.value
    const accepted = acceptedForItem(project, item)
    if (accepted !== undefined) return accepted
  }
  if (value._tag === 'Staffing') return projectStaffing(project, guidance)
  return undefined
}

// The proposal's structural change against its previous accepted value, as added and removed
// lines for the Major diff modal. No invented facts: every line is read from the stored values.
export const pipelineDiff = (
  project: Project,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  proposal: Proposal,
): readonly PipelineDiffLine[] => {
  const value = proposal.subject.value
  if (!isPipelineKind(value._tag)) return []
  const before = previousAcceptedValue(project, guidance, proposal)
  const lines: PipelineDiffLine[] = []
  switch (value._tag) {
    case 'Direction': diffDirection(lines, project, before, value); break
    case 'Role':
    case 'Responsibility': diffRole(lines, project, before, value); break
    case 'Staffing': diffStaffing(lines, project, before, value); break
  }
  return lines
}

export interface WorkPipelineProps {
  readonly project: Project
  readonly guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>
}

const canOpenDiff = (card: PipelineCard): boolean =>
  card.stage === 'WaitingForOwner' && card.risk?._tag === 'Major'

const cardNode = (
  card: PipelineCard,
  onOpen: (key: Proposal['key']) => void,
): ReturnType<typeof html> => {
  const risk = card.risk === undefined ? undefined : riskWords(card.risk)
  const label = `${card.kind} · ${card.title} · by ${card.author}${risk === undefined ? '' : ` · ${risk}`}`
  const className = `cc${card.stage === 'WaitingForOwner' ? ' you' : ''}`
  const body = html`<span class="ck2">${card.kind}${risk === undefined ? null : html` · <b>${risk}</b>`}</span>
    <b>${card.title}</b>
    <small>by ${card.author}</small>`
  return canOpenDiff(card)
    ? html`<button class=${className} type="button" aria-label=${`${label}. Open the change diff.`}
        title=${label} onClick=${() => onOpen(card.key)}>${body}</button>`
    : html`<div class=${className} aria-label=${label} title=${label}>${body}</div>`
}

const stackNode = (
  column: PipelineColumn,
  onOpen: (key: Proposal['key']) => void,
): ReturnType<typeof html> => {
  const cards = column.cards
  const first = cards[0]!
  const label = `${cards.length} changes in ${column.label}`
  const summary = cards.map((card) => `${card.title} · ${card.kind}, by ${card.author}`).join('\n')
  return html`<div class="cstack" tabIndex=${0} aria-label=${label} title=${summary}>
    ${cardNode(first, onOpen)}
    <span class="more">+${cards.length - 1} more</span>
    <ul class="pipe-stack-list" role="list" aria-label=${`Changes in ${column.label}`}>
      ${cards.map((card, index) => html`<li key=${`${card.key}:${index}`}>${cardNode(card, onOpen)}</li>`)}
    </ul>
  </div>`
}

const diffModal = (
  project: Project,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  proposal: Proposal,
  onClose: () => void,
): ReturnType<typeof html> => {
  const value = proposal.subject.value
  const title = pipelineTitle(project, value)
  const risk = pipelineRisk(project, guidance, proposal)
  const diff = pipelineDiff(project, guidance, proposal)
  const summary = pipelineSummary(value)
  const task = proposal.subject._tag === 'Fix' ? project.tasks.get(proposal.subject.task) : undefined
  const why = task === undefined ? [] : taskProblemWords(task)
  return modal({
    title: Name.make(title),
    kind: Name.make('wide'),
    headingAside: null,
    onClose,
    children: html`
      ${risk === undefined ? null : html`<p class="decision"><span class="chip">${riskWords(risk)}</span></p>`}
      ${summary === undefined ? null : html`<div>${summaryView({ summary })}</div>`}
      ${why.length === 0 ? null : html`<section aria-label="Why"><h4>Why</h4>
        ${why.map((words, index) => html`<p key=${index} class="muted">${words}</p>`)}</section>`}
      <section aria-label="The change"><h4>The change</h4>
        ${diff.length === 0
          ? html`<p class="muted">No change to the accepted guidance.</p>`
          : html`<div class="diff">${diff.map((line, index) =>
            html`<div key=${index} class=${line.kind === 'add' ? 'add' : 'del'}>${line.kind === 'add' ? '+ ' : '− '}${line.text}</div>`)}</div>`}
      </section>
      <p class="muted tell-host">${tellHostWords('decide')}</p>
    `,
  })
}

function WorkPipeline({ project, guidance }: WorkPipelineProps) {
  const [folded, setFolded] = useState(false)
  const [selected, setSelected] = useState<Proposal['key'] | null>(null)
  const selection = selectPipeline(project, guidance)
  const header = pipelineHeaderWords(selection.cards.length, selection.waiting.length)
  const selectedProposal = selected === null ? undefined : project.proposals.get(selected)
  const open = (key: Proposal['key']) => setSelected(key)
  return html`<section class=${`panel pipe${folded ? ' shut' : ''}`} aria-label="Pipeline">
    <button class="pipet" type="button" aria-expanded=${!folded} aria-controls="pipeline-list"
      aria-label=${header} onClick=${() => setFolded(!folded)}>
      <span>Pipeline</span><span class="ro">${header.slice('Pipeline'.length)}</span>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6" /></svg>
    </button>
    <div class="plw"><div class="pli">
      <ol class="pl" id="pipeline-list" inert=${folded ? '' : undefined}>
        ${selection.columns.map((column) => html`<li class=${`seg${column.stage === 'WaitingForOwner' ? ' you' : ''}`}
          key=${column.stage}>
          <div class="segh"><b>${column.label}</b>
            <span class=${`cnt${column.stage === 'WaitingForOwner' && column.cards.length > 0 ? ' warm' : ''}`}>
              ${column.cards.length}</span></div>
          ${column.cards.length === 0
            ? html`<p class="empty">Nothing here</p>`
            : column.cards.length === 1
              ? cardNode(column.cards[0]!, open)
              : stackNode(column, open)}
        </li>`)}
      </ol>
    </div></div>
    ${selectedProposal === undefined
      ? null
      : diffModal(project, guidance, selectedProposal, () => setSelected(null))}
  </section>`
}

export const workPipeline = (props: WorkPipelineProps, key?: string | number): ReturnType<typeof html> =>
  html`<${WorkPipeline} ...${props} key=${key} />`
export const pipelineBar = (props: WorkPipelineProps, key?: string | number): ReturnType<typeof html> =>
  html`<${WorkPipeline} ...${props} key=${key} />`
