import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { Result } from 'effect'
import { Markdown, Rationale, type Of, type Project, type ReadPosition, type Refusal as ProjectRefusal, type RelayedAct, type Submission } from '../../../core/schema/project.ts'
import { actTargetWords, relayedActWords } from '../../words/project.ts'
import type { ProposalReply } from './project-api.ts'

export const actCardWords = (project: Project, act: RelayedAct): readonly Of<typeof Markdown>[] => [
  Markdown.make('Owner’s words: ' + act.words),
  Markdown.make('Relayed by ' + (project.sessions.get(act.relayedBy)?.staff.name ?? act.relayedBy) + ' (' + act.relayedBy + ')'),
  Markdown.make('Target: ' + actTargetWords(act.target)),
  Markdown.make('Risk: ' + (act.risk._tag === 'Risky' ? act.risk.why : 'direct')),
  ...(act.target._tag === 'End'
    ? [Markdown.make('Effect: End the project; every session must end first.')] : []),
]

export function ActCard({ act, project, read, submit }: {
  readonly act: RelayedAct
  readonly project: Project
  readonly read: Of<typeof ReadPosition>
  readonly submit: (submission: Submission) => Promise<ProposalReply>
}): ReturnType<typeof html> | null {
  const [busy, setBusy] = useState(false)
  const [why, setWhy] = useState('')
  const [failure, setFailure] = useState<ProjectRefusal | null>(null)
  if (act.phase._tag !== 'Asked') return html`<article class="review-stage relay-card">
    <p>${relayedActWords(project, act)}</p>
  </article>`
  const choose = async (move: 'accept' | 'decline') => {
    if (busy) return
    setBusy(true)
    const result = await submit(move === 'accept'
      ? { read, line: 'Act', key: act.key, move, input: {} }
      : { read, line: 'Act', key: act.key, move, input: { why: Rationale.make(why) } })
    setFailure(Result.isFailure(result) ? result.failure : null)
    setBusy(false)
  }
  return html`<article class="review-stage relay-card" id=${act.key}>
    <h3>Relayed owner act</h3>
    ${actCardWords(project, act).map((words) => html`<p>${words}</p>`)}
    <div class="relay-choices">
      <button class="btn primary" disabled=${busy} onClick=${() => void choose('accept')}>Yes</button>
      <label>Why no?<input value=${why} onInput=${(event: Event) => setWhy((event.target as HTMLInputElement).value)} /></label>
      <button class="btn" disabled=${busy || why.trim() === ''} onClick=${() => void choose('decline')}>No</button>
    </div>
    ${failure ? html`<p role="alert">${failure.why}</p>` : null}
  </article>`
}
