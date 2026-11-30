import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { Result, Schema } from 'effect'
import {
  ProposalKey, ProposalValue, Rationale, refuse, rolesOf,
  type Project, type Refusal as ProjectRefusal, type Submission,
} from '../../../core/schema/project.ts'
import type { ProposalReply } from './project-api.ts'

const decodeProposal = Schema.decodeUnknownResult(ProposalValue, { onExcessProperty: 'error' })

// Every role once, its accepted responsibility, and a form that sends a changed responsibility
// as a Proposal: open (Anyone), then submit (the Proposer). The host reviews it; the page never
// edits the role record directly.
export function RoleCard({ project, submit }: {
  readonly project: Project
  readonly submit: (submission: Submission) => Promise<ProposalReply>
}): ReturnType<typeof html> {
  const [failure, setFailure] = useState<ProjectRefusal | null>(null)
  const [busy, setBusy] = useState(false)
  const pending = (key: string) => [...project.proposals.values()].filter(({ value, phase }) =>
    value._tag === 'Responsibility' && value.role === key && (phase._tag === 'Reviewing' || phase._tag === 'WaitingForOwner'))
  return html`<section aria-label="Responsibilities">
    ${rolesOf(project).map((role) => {
      const accepted = role.responsibility.value
      const waiting = pending(role.key)
      return html`<details key=${role.key} id=${role.key}>
        <summary><strong>${role.name}</strong> · ${role._tag} · version ${role.responsibility.number}</summary>
        <p>${accepted.summary}</p><p>${accepted.introduction}</p>
        <ul aria-label="Duties">${accepted.duties.map((duty, index) => html`<li key=${index}>${duty}</li>`)}</ul>
        ${waiting.length ? html`<p class="muted" role="status">${waiting.map(({ phase }) =>
          phase._tag === 'Reviewing' ? 'A responsibility change is with the host.' : 'A responsibility change waits for you.').join(' ')}</p>` : null}
        <details><summary>Propose a responsibility change</summary>
          <form onSubmit=${async (event: SubmitEvent) => {
            event.preventDefault()
            const form = event.currentTarget
            if (!(form instanceof HTMLFormElement) || busy) return
            const fields = new FormData(form)
            const proposal = decodeProposal({
              _tag: 'Responsibility', role: role.key, summary: fields.get('summary'),
              introduction: fields.get('introduction'),
              duties: String(fields.get('duties') ?? '').split('\n').map((duty) => duty.trim()).filter(Boolean),
            })
            if (Result.isFailure(proposal)) {
              setFailure(refuse('InvalidInput', Rationale.make('Supply a summary, an introduction and at least one duty.')))
              return
            }
            const key = ProposalKey.make('proposal:' + crypto.randomUUID())
            setBusy(true)
            try {
              const opened = await submit({ read: project.read, line: 'Proposal', key,
                move: 'open', input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: proposal.success } })
              if (Result.isFailure(opened)) { setFailure(opened.failure); return }
              const sent = await submit({ read: opened.success.read, line: 'Proposal', key,
                move: 'submit', input: { value: proposal.success } })
              setFailure(Result.isFailure(sent) ? sent.failure : null)
            } finally { setBusy(false) }
          }}>
            <label class="field">Summary<input name="summary" value=${accepted.summary} required /></label>
            <label class="field">Introduction<textarea name="introduction" required>${accepted.introduction}</textarea></label>
            <label class="field">Duties, one per line<textarea name="duties" required>${accepted.duties.join('\n')}</textarea></label>
            <button class="btn primary" disabled=${busy}>Send the responsibility for review</button>
          </form>
        </details>
      </details>`
    })}
    ${failure ? html`<p role="alert">${failure.why}</p>` : null}
  </section>`
}
