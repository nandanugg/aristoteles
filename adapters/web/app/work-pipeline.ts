// The pipeline bar: the live guidance changes (Direction, Role and Staffing)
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
  proposalChangeMajor, proposalItem, staffByKey,
  type Direction, type Of, type Project, type Proposal, type ProposalValue, type Risk,
  type Subscription, type Summary, type Version,
} from '../../../core/schema/project.ts'
import { taskProblemWords } from '../../../core/derived/project/owner-waits.ts'
import { proposalTitle } from './project-proposal.ts'
import { summaryView } from './summary.ts'
import { modal } from './modal.ts'
import { estimateWords, subagentsWords } from './model.ts'
import {
  pipelineArtifactLineWords, pipelineAuthorYouWords, pipelineByAuthorWords, pipelineCardLabelWords,
  pipelineCheckListWords, pipelineDiffFieldWords, pipelineDiffLabels, pipelineDiffMarkedWords,
  pipelineDiffPointLabelWords, pipelineDiffPointWords, pipelineEmptyStageWords, pipelineHeaderParts,
  pipelineHeadingWords, pipelineKindRiskParts, pipelineModalChangeWords, pipelineModalWhyWords,
  pipelineMoreWords,
  pipelineNoChangeWords, pipelineOpenDiffWords, pipelineRelationLineWords, pipelineRiskWords,
  pipelineRoleHeadingWords, pipelineRoleListWords, pipelineRoleNameWords, pipelineRuleLineWords, pipelineScopeWords,
  pipelineSourceValueWords, pipelineStackAriaWords, pipelineStackListAriaWords,
  pipelineStackSummaryWords, pipelineStaffAllLines, pipelineStaffFieldLabelWords,
  pipelineStageLineWords, pipelineStageWords, pipelineStandardFieldLabelWords,
  pipelineStandardLineWords, pipelineSubscriptionLabelWords, pipelineSubscriptionLineWords,
  staffInstructionLabel, staffInstructionWords, tellHostWords,
} from '../../words/project.ts'

export { pipelineHeaderWords } from '../../words/project.ts'

// The pipeline's stages fix order and wording; Accepted and Removed are not shown (P7).
export const PIPELINE_STAGES = [
  { stage: 'Drafting', label: Words.make(pipelineStageWords('Drafting')) },
  { stage: 'Reviewing', label: Words.make(pipelineStageWords('Reviewing')) },
  { stage: 'WaitingForOwner', label: Words.make(pipelineStageWords('WaitingForOwner')) },
] as const satisfies readonly {
  readonly stage: 'Drafting' | 'Reviewing' | 'WaitingForOwner'
  readonly label: Of<typeof Words>
}[]
export type PipelineStage = (typeof PIPELINE_STAGES)[number]['stage']

const PIPELINE_KINDS = ['Direction', 'Role', 'Staffing'] as const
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
  if (actor._tag === 'Human') return pipelineAuthorYouWords()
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
export const pipelineSummary = (value: ProposalValue): Summary | undefined => {
  switch (value._tag) {
    case 'Direction': return value.summary
    case 'Role': {
      switch (value.change._tag) {
        case 'Added':
        case 'Edited': return value.change.summary
        case 'Removed': return undefined
        default: {
          const exhaustive: never = value.change
          return exhaustive
        }
      }
    }
    case 'Staffing':
    case 'Settings':
    case 'Contract': return undefined
    default: {
      const exhaustive: never = value
      return exhaustive
    }
  }
}

interface PipelineCard {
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

interface PipelineColumn {
  readonly stage: PipelineStage
  readonly label: Of<typeof Words>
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

interface PipelineSelection {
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

interface PipelineDiffLine {
  readonly kind: 'add' | 'remove'
  readonly text: Of<typeof Words>
}

const addLine = (lines: PipelineDiffLine[], text: Of<typeof Words>): void => {
  lines.push({ kind: 'add', text })
}
const removeLine = (lines: PipelineDiffLine[], text: Of<typeof Words>): void => {
  lines.push({ kind: 'remove', text })
}

const diffText = (
  lines: PipelineDiffLine[], label: string, before: string | undefined, after: string | undefined,
): void => {
  if (before === after) return
  if (before !== undefined) removeLine(lines, pipelineDiffFieldWords(label, before))
  if (after !== undefined) addLine(lines, pipelineDiffFieldWords(label, after))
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
  for (const item of remaining) removeLine(lines, pipelineDiffFieldWords(label, item))
  for (const item of added) addLine(lines, pipelineDiffFieldWords(label, item))
}

const diffSummaryLines = (
  lines: PipelineDiffLine[], label: string, before: Summary | undefined, after: Summary | undefined,
): void => {
  if (before === undefined && after === undefined) return
  if (before === undefined) {
    addLine(lines, pipelineDiffFieldWords(label, String(after!.lead)))
    for (const point of after!.points) addLine(lines, pipelineDiffPointWords(label, String(point)))
    return
  }
  if (after === undefined) {
    removeLine(lines, pipelineDiffFieldWords(label, String(before.lead)))
    for (const point of before.points) removeLine(lines, pipelineDiffPointWords(label, String(point)))
    return
  }
  if (before.lead !== after.lead) {
    removeLine(lines, pipelineDiffFieldWords(label, String(before.lead)))
    addLine(lines, pipelineDiffFieldWords(label, String(after.lead)))
  }
  diffStrings(lines, pipelineDiffPointLabelWords(label), before.points, after.points)
}

const diffKeyed = <T>(
  lines: PipelineDiffLine[],
  before: readonly T[],
  after: readonly T[],
  keyOf: (item: T) => string,
  format: (item: T) => Of<typeof Words>,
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

const diffDirection = (
  lines: PipelineDiffLine[], project: Project, beforeValue: ProposalValue | undefined, after: Direction,
): void => {
  const before = beforeValue?._tag === 'Direction' ? beforeValue : undefined
  diffText(lines, pipelineDiffLabels.name, before === undefined ? undefined : String(before.name), String(after.name))
  diffSummaryLines(lines, pipelineDiffLabels.summary, before?.summary, after.summary)
  diffText(lines, pipelineDiffLabels.brief, before === undefined ? undefined : String(before.brief), String(after.brief))
  if (before === undefined) {
    addLine(lines, pipelineDiffFieldWords(pipelineDiffLabels.source, pipelineSourceValueWords(after.source)))
  } else if (JSON.stringify(before.source) !== JSON.stringify(after.source)) {
    removeLine(lines, pipelineDiffFieldWords(pipelineDiffLabels.source, pipelineSourceValueWords(before.source)))
    addLine(lines, pipelineDiffFieldWords(pipelineDiffLabels.source, pipelineSourceValueWords(after.source)))
  }
  diffStrings(lines, pipelineDiffLabels.label, before?.labels ?? [], after.labels)
  diffKeyed(
    lines, before?.artifacts ?? [], after.artifacts,
    (artifact) => String(artifact.name), pipelineArtifactLineWords,
  )
  diffKeyed(
    lines, before?.stages ?? [], after.stages,
    (stage) => String(stage.name), (stage) => pipelineStageLineWords(project, stage),
  )
  diffKeyed(
    lines, before?.relations ?? [], after.relations,
    (relation) => `${relation.name}|${relation.from}|${relation.to}|${relation.kind}`, pipelineRelationLineWords,
  )

  const beforeStandards = new Map((before?.standards ?? []).map((standard) => [String(standard.name), standard]))
  const afterStandards = new Map(after.standards.map((standard) => [String(standard.name), standard]))
  for (const old of before?.standards ?? []) {
    const name = String(old.name)
    const now = afterStandards.get(name)
    if (now === undefined) {
      removeLine(lines, pipelineStandardLineWords(project, old))
      for (const rule of old.rules) removeLine(lines, pipelineRuleLineWords(name, rule))
      continue
    }
    if (JSON.stringify(old) === JSON.stringify(now)) continue
    diffSummaryLines(lines, pipelineStandardFieldLabelWords(name, 'summary'), old.summary, now.summary)
    diffText(lines, pipelineStandardFieldLabelWords(name, 'brief'), String(old.brief), String(now.brief))
    if (JSON.stringify(old.scope) !== JSON.stringify(now.scope))
      diffText(lines, pipelineStandardFieldLabelWords(name, 'scope'),
        pipelineScopeWords(project, old.scope), pipelineScopeWords(project, now.scope))
    diffKeyed(lines, old.rules, now.rules, (rule) => String(rule.name), (rule) => pipelineRuleLineWords(name, rule))
  }
  for (const now of after.standards) {
    if (beforeStandards.has(String(now.name))) continue
    addLine(lines, pipelineStandardLineWords(project, now))
    for (const rule of now.rules) addLine(lines, pipelineRuleLineWords(String(now.name), rule))
  }
}

type RoleLike = Extract<
  Extract<ProposalValue, { readonly _tag: 'Role' }>['change'],
  { readonly _tag: 'Added' | 'Edited' }
>
const roleLikeOf = (value: ProposalValue | undefined): RoleLike | undefined => {
  if (value?._tag !== 'Role') return undefined
  switch (value.change._tag) {
    case 'Added':
    case 'Edited': return value.change
    case 'Removed': return undefined
    default: {
      const exhaustive: never = value.change
      return exhaustive
    }
  }
}

const diffRole = (
  lines: PipelineDiffLine[], project: Project, beforeValue: ProposalValue | undefined, after: RoleLike,
): void => {
  const before = roleLikeOf(beforeValue)
  diffText(lines, pipelineDiffLabels.role,
    before === undefined ? undefined : pipelineRoleHeadingWords(project, before),
    pipelineRoleHeadingWords(project, after))
  diffText(lines, pipelineDiffLabels.icon, before?.icon, after.icon)
  diffSummaryLines(lines, pipelineDiffLabels.summary, before?.summary, after.summary)
  diffText(lines, pipelineDiffLabels.introduction, before?.introduction, after.introduction)
  diffStrings(lines, pipelineDiffLabels.duty, before?.duties ?? [], after.duties)
}

const subscriptionLine = (subscription: Subscription): Of<typeof Words> =>
  pipelineSubscriptionLineWords(subscription, String(estimateWords(subscription.estimate)))

const diffStaffing = (
  lines: PipelineDiffLine[], project: Project, beforeValue: ProposalValue | undefined,
  after: Extract<ProposalValue, { readonly _tag: 'Staffing' }>,
): void => {
  const before = beforeValue?._tag === 'Staffing' ? beforeValue : undefined
  if (before === undefined) {
    for (const member of after.staff.values())
      for (const text of pipelineStaffAllLines(project, after, member, subagentsWords(project, member))) addLine(lines, text)
    for (const subscription of after.subscriptions.values()) addLine(lines, subscriptionLine(subscription))
    return
  }
  for (const [key, old] of before.staff) {
    const now = after.staff.get(key)
    if (now === undefined) {
      for (const text of pipelineStaffAllLines(project, before, old, subagentsWords(project, old)))
        removeLine(lines, text)
      continue
    }
    if (JSON.stringify(old) === JSON.stringify(now)) continue
    const oldName = String(old.name)
    const newName = String(now.name)
    const at = (field: string) => pipelineStaffFieldLabelWords(field, newName)
    if (oldName !== newName) diffText(lines, pipelineDiffLabels.staffName, oldName, newName)
    diffText(lines, at(pipelineDiffLabels.model), String(old.model), String(now.model))
    diffText(lines, at(pipelineDiffLabels.roles),
      pipelineRoleListWords(project, old.roles),
      pipelineRoleListWords(project, now.roles))
    diffText(lines, at(pipelineDiffLabels.launch), String(old.launch), String(now.launch))
    diffText(lines, at(staffInstructionLabel), staffInstructionWords(old), staffInstructionWords(now))
    diffText(lines, at(pipelineDiffLabels.subagents), subagentsWords(project, old), subagentsWords(project, now))
    diffText(lines, at(pipelineDiffLabels.subscription),
      pipelineSubscriptionLabelWords(before, old.subscription),
      pipelineSubscriptionLabelWords(after, now.subscription))
    diffText(lines, at(pipelineDiffLabels.checks),
      pipelineCheckListWords(old.checks), pipelineCheckListWords(now.checks))
    diffText(lines, at(pipelineDiffLabels.why), String(old.why), String(now.why))
  }
  for (const [key, now] of after.staff) {
    if (before.staff.has(key)) continue
    for (const text of pipelineStaffAllLines(project, after, now, subagentsWords(project, now))) addLine(lines, text)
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
  switch (value._tag) {
    case 'Settings':
    case 'Contract': return []
    case 'Direction': {
      const before = previousAcceptedValue(project, guidance, proposal)
      const lines: PipelineDiffLine[] = []
      diffDirection(lines, project, before, value)
      return lines
    }
    case 'Role': {
      const before = previousAcceptedValue(project, guidance, proposal)
      const lines: PipelineDiffLine[] = []
      switch (value.change._tag) {
        case 'Added':
        case 'Edited':
          diffRole(lines, project, before, value.change)
          return lines
        case 'Removed':
          diffText(lines, pipelineDiffLabels.role, pipelineRoleNameWords(project, value.change.role), undefined)
          diffText(lines, pipelineDiffLabels.why, undefined, String(value.change.why))
          return lines
        default: {
          const exhaustive: never = value.change
          return exhaustive
        }
      }
    }
    case 'Staffing': {
      const before = previousAcceptedValue(project, guidance, proposal)
      const lines: PipelineDiffLine[] = []
      diffStaffing(lines, project, before, value)
      return lines
    }
    default: {
      const exhaustive: never = value
      return exhaustive
    }
  }
}

const canOpenDiff = (card: PipelineCard): boolean =>
  card.stage === 'WaitingForOwner' && card.risk?._tag === 'Major'

const cardNode = (
  card: PipelineCard,
  onOpen: (key: Proposal['key']) => void,
): ReturnType<typeof html> => {
  const risk = card.risk === undefined ? undefined : pipelineRiskWords(card.risk)
  const kindRisk = pipelineKindRiskParts(card.kind, risk)
  const label = pipelineCardLabelWords(card.kind, String(card.title), String(card.author), risk)
  const className = `cc${card.stage === 'WaitingForOwner' ? ' you' : ''}`
  const body = html`<span class="ck2">${kindRisk.kind}${kindRisk.risk === undefined
    ? null : html`${kindRisk.separator}<b>${kindRisk.risk}</b>`}</span>
    <b>${card.title}</b>
    <small>${pipelineByAuthorWords(String(card.author))}</small>`
  return canOpenDiff(card)
    ? html`<button class=${className} type="button" aria-label=${pipelineOpenDiffWords(label)}
        title=${label} onClick=${() => onOpen(card.key)}>${body}</button>`
    : html`<div class=${className} aria-label=${label} title=${label}>${body}</div>`
}

const stackNode = (
  column: PipelineColumn,
  onOpen: (key: Proposal['key']) => void,
): ReturnType<typeof html> => {
  const cards = column.cards
  const first = cards[0]!
  const label = pipelineStackAriaWords(cards.length, column.label)
  const summary = pipelineStackSummaryWords(cards.map((card) => ({
    title: String(card.title), kind: card.kind, author: String(card.author),
  })))
  return html`<div class="cstack" tabIndex=${0} aria-label=${label} title=${summary}>
    ${cardNode(first, onOpen)}
    <span class="more">${pipelineMoreWords(cards.length - 1)}</span>
    <ul class="pipe-stack-list" role="list" aria-label=${pipelineStackListAriaWords(column.label)}>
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
      ${risk === undefined ? null : html`<p class="decision"><span class="chip">${pipelineRiskWords(risk)}</span></p>`}
      ${summary === undefined ? null : html`<div>${summaryView({ summary })}</div>`}
      ${why.length === 0 ? null : html`<section aria-label=${pipelineModalWhyWords}><h4>${pipelineModalWhyWords}</h4>
        ${why.map((words, index) => html`<p key=${index} class="muted">${words}</p>`)}</section>`}
      <section aria-label=${pipelineModalChangeWords}><h4>${pipelineModalChangeWords}</h4>
        ${diff.length === 0
          ? html`<p class="muted">${pipelineNoChangeWords}</p>`
          : html`<div class="diff">${diff.map((line, index) =>
            html`<div key=${index} class=${line.kind === 'add' ? 'add' : 'del'}>${pipelineDiffMarkedWords(line.kind, String(line.text))}</div>`)}</div>`}
      </section>
      <p class="muted tell-host">${tellHostWords('decide')}</p>
    `,
  })
}

function WorkPipeline({ project, guidance }: {
  readonly project: Project
  readonly guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>
}) {
  const [folded, setFolded] = useState(false)
  const [selected, setSelected] = useState<Proposal['key'] | null>(null)
  const selection = selectPipeline(project, guidance)
  const header = pipelineHeaderParts(selection.cards.length, selection.waiting.length)
  const selectedProposal = selected === null ? undefined : project.proposals.get(selected)
  const open = (key: Proposal['key']) => setSelected(key)
  return html`<section class=${`panel pipe${folded ? ' shut' : ''}`} aria-label=${pipelineHeadingWords}>
    <button class="pipet" type="button" aria-expanded=${!folded} aria-controls="pipeline-list"
      aria-label=${header.words} onClick=${() => setFolded(!folded)}>
      <span>${header.heading}</span><span class="ro">${header.detail}</span>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6" /></svg>
    </button>
    <div class="plw"><div class="pli">
      <ol class="pl" id="pipeline-list" inert=${folded}>
        ${selection.columns.map((column) => html`<li class=${`seg${column.stage === 'WaitingForOwner' ? ' you' : ''}`}
          key=${column.stage}>
          <div class="segh"><b>${column.label}</b>
            <span class=${`cnt${column.stage === 'WaitingForOwner' && column.cards.length > 0 ? ' warm' : ''}`}>
              ${column.cards.length}</span></div>
          ${column.cards.length === 0
            ? html`<p class="empty">${pipelineEmptyStageWords}</p>`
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

export const workPipeline = (
  props: Parameters<typeof WorkPipeline>[0],
  key?: string | number,
): ReturnType<typeof html> =>
  html`<${WorkPipeline} ...${props} key=${key} />`
export const pipelineBar = (
  props: Parameters<typeof WorkPipeline>[0],
  key?: string | number,
): ReturnType<typeof html> =>
  html`<${WorkPipeline} ...${props} key=${key} />`
