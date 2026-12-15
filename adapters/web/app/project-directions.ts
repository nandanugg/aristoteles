// A direction as the domain holds it: its name, summary and words, where it comes from, its
// stages, and each standard's scope with its rules. A rule reads in one order — name and
// description, the check (a command or a question), the input the check reads, then the paired
// passing and failing output — so a failing sample is the last thing seen, its breaking line is
// marked, and the breaking quote keeps its red edge. The proposal's own line decides which owner
// moves the modal may submit; the page never carries a move list of its own.
import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { Result } from 'effect'
import { FileContents } from '../../../core/schema/project.ts'
import {
  Rationale, Name, proposalArtifactDiff, roleOf,
  type Direction, type Of, type Project, type Proposal, type ProposalKey, type ProposalValue, type RoleKey,
} from '../../../core/schema/project.ts'
import { acceptedDirections } from '../../../core/derived/project/next-step.ts'
import { taskProblemWords } from '../../../core/derived/project/owner-waits.ts'
import { proposalMoves } from '../../../core/derived/project/review.ts'
import type { ScreenProps } from './project-shell.ts'
import { modal } from './modal.ts'
import { reviewInput } from './review-input.ts'
import { questionCard } from './project-question.ts'
import { proposalBasisWords } from '../../words/project.ts'
import { actCard } from './project-act.ts'
import { artifactChanges } from './project-proposal.ts'
import { summaryView } from './summary.ts'
// A direction proposal is either waiting for the owner or accepted. Its subject carries the
// value it was accepted with, so a direction reads the same before and after acceptance.
export const directionOf = (proposal: Proposal): Direction | undefined =>
  proposal.subject.value._tag === 'Direction' ? proposal.subject.value : undefined

const roleName = (project: Project | undefined, key: Of<typeof RoleKey>): string =>
  (project === undefined ? undefined : roleOf(project.roles, key))?.name ?? key

const placeOf = (quote: { readonly file: string; readonly lines: { readonly first: number; readonly last: number } }) =>
  `${quote.file}:${quote.lines.first}${quote.lines.last === quote.lines.first ? '' : `–${quote.lines.last}`}`

const sourceWords = (direction: Direction) => direction.source._tag === 'Company'
  ? html`<span class="source-tag">Company</span>
      <code>${direction.source.repository}</code><span aria-hidden="true">·</span>
      <code>${direction.source.commit}</code><span aria-hidden="true">·</span>
      <code>${direction.source.folder}</code>`
  : html`<span class="source-tag">Local</span><span>Written for this project</span>`

const stageWhere = (stage: Direction['stages'][number]) => stage.where._tag === 'Project'
  ? html`<span>In the project</span>`
  : stage.where._tag === 'File'
    ? html`<code>${stage.where.file}</code>`
    : html`<code>${stage.where.file}:${stage.where.lines.first}–${stage.where.lines.last}</code>`

const scopeWords = (project: Project | undefined, scope: Direction['standards'][number]['scope']) =>
  scope._tag === 'Everywhere' ? 'Everywhere'
    : [`role ${scope.role._tag === 'Anyone' ? 'anyone' : roleName(project, scope.role.key)}`,
      ...scope.labels.map((label) => `${label.name} ${label.value}`)].join(' · ')

// The old page marked the line that broke inside its sample. The new domain's examples carry
// text only, so the pair's first differing failing line is derived at render time; a blank line
// that differs is spacing, not the point of the rule, and gets no mark.
const lineDiff = (before: string, after: string): ReadonlyArray<string> => {
  const a = before === '' ? [] : before.split('\n')
  const b = after === '' ? [] : after.split('\n')
  const same = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  const at = (i: number, j: number) => same[i]?.[j] ?? 0
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const row = same[i] as number[]
      row[j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1))
    }
  }
  const lines: string[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push(` ${a[i++]}`)
      j++
    } else if (i < a.length && (j === b.length || at(i + 1, j) >= at(i, j + 1))) {
      lines.push(`-${a[i++]}`)
    } else lines.push(`+${b[j++]}`)
  }
  return lines
}

const normalizeLines = (text: string) => text.replace(/\r\n/g, '\n').replace(/\n$/, '')

// A sample keeps its own line structure on either side of the pair: the page marks one failing
// line, it never joins the sample's lines into one run of text.
export const exampleLines = (text: string): readonly Of<typeof FileContents>[] =>
  normalizeLines(text).split('\n').map((line) => FileContents.make(line))

// The index of the first failing line that differs from its paired passing sample, or -1 when
// the pair is the same (or one side is missing). A whitespace-only inserted line is spacing, not
// the change the rule broke on, so it gets no mark.
export const breakingLineIndex = (passing: string, failing: string): number => {
  let line = 0
  for (const entry of lineDiff(normalizeLines(passing), normalizeLines(failing))) {
    if (entry.startsWith('+')) {
      if (entry.slice(1).trim() !== '') return line
      line++
    } else if (!entry.startsWith('-')) line++
  }
  return -1
}

// The checked pass/fail example arrays pair by position. Derive their shared row count without
// introducing another example record beside the domain's Quote | MadeUp evidence.
export const outputCount = (rule: Direction['standards'][number]['rules'][number]): number =>
  Math.max(rule.examples.holds.length, rule.examples.breaks.length)

// The quote a prompt reads, with the place it was taken from; a command reads the project, so
// its input is the files it runs over.
function RuleInput({ rule }: {
  readonly rule: Direction['standards'][number]['rules'][number]
}) {
  return rule.verification._tag === 'Prompt'
    ? html`<div class="input-quote">
        <code class="where">${placeOf(rule.verification.source)}</code>
        <blockquote>${rule.verification.source.text}</blockquote>
      </div>`
    : html`<span class="muted">The project’s files.</span>`
}
export const ruleInput = (props: Parameters<typeof RuleInput>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${RuleInput} ...${props} key=${key} />`

function KnownBreaks({ breaks }: {
  readonly breaks: Direction['standards'][number]['rules'][number]['knownBreaks']
}) {
  if (breaks.length === 0) return null
  return html`<div class="known-breaks">
    <span class="fit-tag breaks">Known break</span>
    ${breaks.map((quote, index) => html`<blockquote class="breaking" key=${`${placeOf(quote)}:${index}`}>
      <code class="where">${placeOf(quote)}</code>
      <span class="example-lines">${exampleLines(quote.text).map((text, line) =>
        html`<span class="example-line" key=${line}>${text || ' '}</span>`)}</span>
    </blockquote>`)}
  </div>`
}
export const knownBreaks = (props: Parameters<typeof KnownBreaks>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${KnownBreaks} ...${props} key=${key} />`

// One example's own words. A quote shows where it was taken from; a made-up one is the host's
// illustration and has no place. Both sides keep their lines; a failing example may mark the
// line that broke.
function ExampleText({ example, fit, breakingLine }: {
  readonly example: Direction['standards'][number]['rules'][number]['examples']['holds'][number]
  readonly fit: 'holds' | 'breaking'
  readonly breakingLine?: number
}) {
  return html`<blockquote class=${fit}>
    ${example._tag === 'Quote' ? html`<code class="where">${placeOf(example)}</code>` : null}
    <span class="example-lines">${exampleLines(example.text).map((text, index) =>
      html`<span class="example-line" key=${index}>${index === breakingLine
        ? html`<mark class="break-line">${text || ' '}</mark>` : text || ' '}</span>`)}</span>
  </blockquote>`
}
export const exampleText = (props: Parameters<typeof ExampleText>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${ExampleText} ...${props} key=${key} />`

// A direction's whole text: its stages and its standards with each rule's own facts. The
// verification is the rule's check; the paired passing and failing samples keep their index
// alignment, and the rule's known breaks close the failing side.
function DirectionBody({ direction, project }: {
  readonly direction: Direction
  readonly project: Project | undefined
}) {
  return html`<article class="direction-page">
    <header class="direction-head">
      <h2>${direction.name}</h2>
      <div class="direction-source">${sourceWords(direction)}</div>
    </header>
    <div class="direction-summary">${summaryView({ summary: direction.summary })}</div>
    <section aria-label="Labels and artifacts">
      <h3 class="section-title">Labels and artifacts</h3>
      ${direction.labels.length
        ? html`<ul class="direction-labels" aria-label="Declared labels">${direction.labels.map((label) =>
          html`<li key=${label}>${label}</li>`)}</ul>`
        : html`<p class="muted">No label is declared; a task may name none.</p>`}
      ${direction.artifacts.length
        ? html`<ul class="direction-artifacts" aria-label="Declared artifacts">${direction.artifacts.map((artifact) =>
          html`<li key=${artifact.name}><strong>${artifact.name}</strong>
            <span class="chip">${artifact.access}</span><span class="chip">${artifact.count}</span></li>`)}</ul>`
        : html`<p class="muted">No artifact is declared.</p>`}
    </section>
    <section aria-label="Stages">
      <h3 class="section-title">Stages</h3>
      <ol class="stages">${direction.stages.map((stage, index) => html`<li class="stage" key=${index}>
        <div class="stage-head"><span class="level-tag direction">Stage</span>
          <strong>${stage.name}</strong>
          <span class="stage-role">${roleName(project, stage.role)}</span></div>
        <p>${stage.brief}</p>
        <div class="stage-where">${stageWhere(stage)}</div>
      </li>`)}</ol>
    </section>
    <section aria-label="Relations">
      <h3 class="section-title">Relations</h3>
      ${direction.relations.length
        ? html`<ul class="relations">${direction.relations.map((relation, index) => html`
          <li class="relation" key=${`${relation.name}:${index}`}>
            <div class="relation-head"><strong>${relation.name}</strong>
              <span class="chip">${relation.kind}</span>
              <span class="relation-ends">${relation.from} → ${relation.to}</span></div>
            <div class="relation-summary">${summaryView({ summary: relation.summary })}</div>
          </li>`)}</ul>`
        : html`<p class="muted">No relation is declared.</p>`}
    </section>
    <section aria-label="Standards">
      <h3 class="section-title">Standards</h3>
      ${direction.standards.map((standard) => html`<section class="standard level-standard"
        aria-label=${`Standard ${standard.name}`} key=${standard.name}>
        <div class="level-head"><span class="level-tag standard">Standard</span>
          <h4>${standard.name}</h4></div>
        <div class="standard-summary">${summaryView({ summary: standard.summary })}</div>
        <div class="standard-scope"><span class="k">Scope</span>
          <span>${scopeWords(project, standard.scope)}</span></div>
        ${standard.rules.map((rule) => {
          const count = outputCount(rule)
          return html`<section class="rule level-rule"
            aria-label=${`Rule ${rule.name}`} key=${rule.name}>
            <div class="level-head"><span class="level-tag rule">Rule</span><h5>${rule.name}</h5></div>
            <p>${rule.brief}</p>
            <dl class="rule-facts">
              <dt>Check</dt>
              <dd>${rule.verification._tag === 'Command'
                ? html`<code class="check">${rule.verification.text}</code>`
                : html`<span>${rule.verification.question}</span>`}</dd>
              <dt>Input</dt>
              <dd>${ruleInput({ rule })}</dd>
              ${Array.from({ length: count }, (_, index) => {
                const holds = rule.examples.holds[index]
                const breaks = rule.examples.breaks[index]
                const mark = holds && breaks ? breakingLineIndex(holds.text, breaks.text) : -1
                return [
                  html`<dt key=${`passing-${index}`}>Passing output</dt>`,
                  html`<dd class="rule-output" key=${`passing-output-${index}`}>${holds
                    ? exampleText({ example: holds, fit: 'holds' }) : null}</dd>`,
                  html`<dt key=${`failing-${index}`}>Failing output</dt>`,
                  html`<dd class="rule-output" key=${`failing-output-${index}`}>
                    ${breaks ? exampleText({ example: breaks, fit: 'breaking',
                      breakingLine: mark === -1 ? undefined : mark }) : null}
                    ${index === count - 1 ? knownBreaks({ breaks: rule.knownBreaks }) : null}
                  </dd>`,
                ]
              })}
              ${count === 0 && rule.knownBreaks.length ? [
                html`<dt key="failing-output">Failing output</dt>`,
                html`<dd class="rule-output" key="failing-output-value">${knownBreaks({ breaks: rule.knownBreaks })}</dd>`,
              ] : null}
            </dl>
          </section>`
        })}
      </section>`)}
    </section>
  </article>`
}
export const directionBody = (props: Parameters<typeof DirectionBody>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${DirectionBody} ...${props} key=${key} />`

function DirectionModal({ project, guidance, proposalKey, submit, onClose }: {
  readonly project: ScreenProps['project']
  readonly guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>
  readonly proposalKey: Of<typeof ProposalKey>
  readonly submit: ScreenProps['submit']
  readonly onClose: () => void
}) {
  const proposal = project.proposals.get(proposalKey)
  const direction = proposal === undefined ? undefined : directionOf(proposal)
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  if (proposal === undefined || direction === undefined) return null
  const waiting = proposal.phase._tag === 'WaitingForOwner'
  const actions = proposalMoves(project, proposal)
  const may = (move: string) => actions.some((action) => action.move === move)
  const choose = async (submission: Parameters<ScreenProps['submit']>[0]) => {
    if (busy) return
    setBusy(true)
    try {
      const result = await submit(submission)
      if (Result.isFailure(result)) { setFailure(result.failure.why); return }
      onClose()
    } finally {
      setBusy(false)
    }
  }
  // The questions on the proposal sit in its own modal, as the old direction card's did; the
  // card's chip already names that a question waits.
  const questions = [...proposal.questions.values()].filter((question) => question.state._tag === 'Open')
  const acts = [...project.acts.values()].filter((act) =>
    (act.move._tag === 'Accept' || act.move._tag === 'SendBack') && act.move.proposal === proposal.key ||
    act.move._tag === 'Answer' && act.move.owner._tag === 'Proposal' && act.move.owner.key === proposal.key)
  const answer = async (submission: Parameters<ScreenProps['submit']>[0]) => {
    const result = await submit(submission)
    return Result.isFailure(result) ? result.failure : null
  }
  const body = html`${directionBody({ direction, project })}
    ${proposal.phase._tag === 'Accepted'
      ? html`<p class="muted">Version ${proposal.phase.number} · ${proposalBasisWords(proposal.basis)}</p>` : null}
    ${artifactChanges(proposalArtifactDiff(project, guidance, proposal))}
    ${questions.length ? html`<section class="review-questions" aria-label="Questions">
      ${questions.map((question) => questionCard({
        key: question.changedIn, question, owner: { _tag: 'Proposal', key: proposal.key },
        project, read: project.read, submit: answer,
      }))}
    </section>` : null}
    ${acts.map((act) => actCard({ act, project, read: project.read, submit }, act.key))}
    ${waiting ? html`<div class="direction-actions">
      ${proposal.phase._tag === 'WaitingForOwner' && proposal.phase.review._tag === 'Reviewed' && proposal.phase.review.facts.outcomes.length
        ? html`<p class="muted direction-review-note">${proposal.phase.review.facts.outcomes.every((outcome) => outcome._tag === 'Holds')
          ? 'The review holds for this direction.' : 'The review found a break in this direction.'}</p>` : null}
      ${may('accept') ? html`<button class="btn primary" disabled=${busy}
        onClick=${() => void choose({ read: project.read, line: 'Proposal', key: proposal.key, _tag: 'accept', move: 'accept', input: {} })}>Accept</button>` : null}
      ${may('remove') && proposal.subject._tag === 'Onboarding' ? html`<button class="btn" disabled=${busy}
        onClick=${() => void choose({ read: project.read, line: 'Proposal', key: proposal.key, _tag: 'remove', move: 'remove', input: {} })}>Remove</button>` : null}
      ${may('sendBack') ? reviewInput({ label: 'What should change?', action: 'Send back',
        onSubmit: (why: string) => choose({
          read: project.read, line: 'Proposal', key: proposal.key, _tag: 'sendBack', move: 'sendBack',
          input: { why: Rationale.make(why) },
        }) }) : null}
    </div>` : proposal.phase._tag === 'Accepted'
      ? html`<p class="muted direction-accepted">Accepted · version ${proposal.phase.number}</p>`
      : null}
    ${failure ? html`<p class="error" role="alert">${failure}</p>` : null}`
  return modal({
    title: Name.make('Direction'), kind: Name.make('wide'), headingAside: null, onClose, children: body,
  })
}
export const directionModal = (props: Parameters<typeof DirectionModal>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${DirectionModal} ...${props} key=${key} />`

// The directions screen: accepted directions and the proposals still waiting for the owner,
// oldest change first. A card opens the same modal the proposal cards use. Accepted fixes are
// not cards: they are versions, and their place is the version history below the grid, with the
// Pipeline's judgement and the reason the fix was made (D7).
function DirectionsView({ project, history, openDirection }: Pick<ScreenProps, 'project' | 'history' | 'openDirection'>) {
  const accepted = acceptedDirections(project, history.guidance)
  const proposals = [...project.proposals.values()].filter((proposal) => {
    const direction = directionOf(proposal)
    if (direction === undefined) return false
    const phase = proposal.phase
    // A Direct fix is small: it appears only in the history, never as its own direction card.
    if (phase._tag === 'Accepted' && proposal.subject._tag === 'Fix' && proposal.subject.risk._tag === 'Direct')
      return false
    return phase._tag === 'WaitingForOwner' ||
      phase._tag === 'Accepted' && accepted.some((version) =>
        version.value._tag === 'Direction' && version.value.name === direction.name &&
        Number(version.number) === Number(phase.number))
  }).sort((left, right) =>
    Number(right.phase._tag === 'WaitingForOwner') - Number(left.phase._tag === 'WaitingForOwner') ||
    left.changedIn - right.changedIn)
  const versions = [...project.proposals.values()].flatMap((proposal) => {
    const direction = directionOf(proposal)
    return direction !== undefined && proposal.phase._tag === 'Accepted'
      ? [{ proposal, direction, number: proposal.phase.number, acceptedIn: proposal.phase.acceptedIn }] : []
  }).sort((left, right) => left.acceptedIn - right.acceptedIn)
  return html`<section class="review-stage" aria-label="Directions">
    <style>
      .direction-history { list-style: none; margin: 10px 0 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
      .direction-history > li { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px;
        padding: 8px 10px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); }
      .direction-history .version-link { border: 0; background: transparent; color: var(--text); font: inherit;
        font-weight: 600; cursor: pointer; padding: 0; }
      .direction-history .muted { margin: 0; }
    </style>
    ${proposals.length ? html`<div class="review-grid">${proposals.map((proposal) => {
      const direction = directionOf(proposal)
      if (direction === undefined) return null
      return html`<button class="review-card" key=${proposal.key} data-state=${proposal.phase._tag}
        onClick=${() => openDirection(proposal.key)}>
        <span class="review-card-top">
          <span class="chip review-state" data-state=${proposal.phase._tag}>${proposal.phase._tag === 'WaitingForOwner'
            ? 'Waiting for you' : proposal.phase._tag === 'Accepted'
              ? `Accepted · v${proposal.phase.number}` : null}</span>
        </span>
        <strong>${direction.name}</strong>
        <span class="review-description">${summaryView({ summary: direction.summary })}</span>
        <span class="direction-card-meta">${direction.standards.length} standards · ${direction.stages.length} stages</span>
      </button>`
    })}
    </div>` : html`<p class="muted">No direction is accepted yet. The host drafts one during onboarding.</p>`}
    ${versions.length ? html`<section aria-label="Version history">
      <h2 class="section-title">Version history</h2>
      <ol class="direction-history">${versions.map(({ proposal, direction, number }) => {
        const subject = proposal.subject
        const task = subject._tag === 'Fix' ? project.tasks.get(subject.task) : undefined
        const problem = task === undefined ? [] : taskProblemWords(task)
        return html`<li key=${proposal.key}>
          <button class="version-link" onClick=${() => openDirection(proposal.key)}>v${number} · ${direction.name}</button>
          ${subject._tag === 'Fix'
            ? html`<span class=${`chip risk-${subject.risk._tag.toLowerCase()}`}>${subject.risk._tag}</span>`
            : html`<span class="chip">Onboarding</span>`}
          ${subject._tag === 'Fix' && subject.risk._tag === 'Risky'
            ? html`<span class="muted">Judgement: ${subject.risk.why}</span>` : null}
          ${subject._tag === 'Fix' && task !== undefined
            ? html`<span class="muted">${task.name} · ${problem.join(' · ')}</span>` : null}
        </li>`
      })}</ol>
    </section>` : null}
  </section>`
}
export const directionsView = (props: Parameters<typeof DirectionsView>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${DirectionsView} ...${props} key=${key} />`
