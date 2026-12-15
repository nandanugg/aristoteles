import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { Result, Schema } from 'effect'
import { ProposalKey, ProposalValue, responsibilityOf, rolesOf, Rationale, refuse, taskMembership, taskRole, type Project, type Refusal as ProjectRefusal, type Role, type Submission } from '../../../core/schema/project.ts'
import type { ProposalReply } from './project-api.ts'
import { staffingRows } from '../../../core/derived/project/staff-rows.ts'
import { randomKey } from './keys.ts'
import { roleKindWords, roleModel, sessionStatusClass } from './model.ts'
import { roleIcon } from './role-icon.ts'
import { summaryView } from './summary.ts'

const ROLE_CSS = `.role-directory { display: grid; gap: 1rem; }
.role-directory-heading { display: flex; align-items: start; justify-content: space-between; gap: 1rem; }
.role-directory-heading h2 { margin: .1rem 0 .25rem; }
.role-directory-heading p { max-width: 48rem; margin: 0; }
.role-directory-heading .eyebrow { color: var(--blue); font-size: .72rem; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
.role-directory-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr)); gap: .8rem; align-items: start; }
.role-directory-card { min-width: 0; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); overflow: hidden; }
.role-directory-card > summary { display: flex; align-items: center; gap: .75rem; padding: 1rem; cursor: pointer; list-style: none; }
.role-directory-card > summary::-webkit-details-marker { display: none; }
.role-directory-card > summary > span:nth-child(2) { display: grid; gap: .2rem; min-width: 0; }
.role-directory-card > summary small { color: var(--muted); }
.role-directory-card[open] > summary { border-bottom: 1px solid var(--line); }
.role-disclosure { margin-left: auto; color: var(--muted); font-size: .78rem; }
.role-directory-card[open] .role-disclosure { display: none; }
.role-directory-content { display: grid; gap: .55rem; padding: 1rem; }
.role-directory-content h3 { margin: .55rem 0 0; font-size: .9rem; }
.role-directory-content p { margin: .15rem 0; }
.role-directory-content ul { margin: 0; padding-left: 1.2rem; }
.role-introduction { color: var(--muted); }
.role-assignment { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem .75rem; padding: .7rem; border-radius: .6rem; background: var(--surface-2); font-size: .84rem; }
.role-assignment .k { color: var(--muted); }
.role-directory-content form { display: grid; gap: .6rem; margin-top: .5rem; padding-top: .8rem; border-top: 1px solid var(--line); }
@media (max-width: 760px) { .role-directory-heading { align-items: center; } }`

const decodeProposal = Schema.decodeUnknownResult(ProposalValue, { onExcessProperty: 'error' })

// Every role once, its accepted responsibility, and a form that sends a changed responsibility
// as a Proposal: open (Anyone), then submit (the Proposer). The host reviews it; the page never
// edits the role record directly.
export const responsibilityProposal = (role: Role['key'], fields: FormData) => decodeProposal({
  _tag: 'Responsibility', role,
  icon: fields.get('icon'),
  summary: {
    lead: fields.get('lead'),
    points: String(fields.get('points') ?? '').split('\n').map((point) => point.trim()).filter(Boolean),
  },
  introduction: fields.get('introduction'),
  duties: String(fields.get('duties') ?? '').split('\n').map((duty) => duty.trim()).filter(Boolean),
})

function RoleCard({ project, submit }: {
  readonly project: Project
  readonly submit: (submission: Submission) => Promise<ProposalReply>
}): ReturnType<typeof html> {
  const [failure, setFailure] = useState<ProjectRefusal | null>(null)
  const [busy, setBusy] = useState(false)
  const pending = (key: string) => [...project.proposals.values()].filter(({ subject, phase }) =>
    subject.value._tag === 'Responsibility' && subject.value.role === key && (phase._tag === 'Reviewing' || phase._tag === 'WaitingForOwner'))
  const rows = staffingRows(project)
  return html`<section class="role-directory" aria-label="Project roles">
    <style>${ROLE_CSS}</style>
    <header class="role-directory-heading">
      <div><p class="eyebrow">People and responsibilities</p><h2>Roles</h2>
        <p class="muted">Each role describes its work and review responsibility. Staffing and task counts come from the current project.</p></div>
      <span class="staff-count">${rolesOf(project).length} roles</span>
    </header>
    <div class="role-directory-grid">
    ${rolesOf(project).map((role) => {
      const responsibility = responsibilityOf(project, role.key)
      if (!responsibility) return null
      const value = responsibility.value
      const row = rows.find((candidate) => candidate.role.key === role.key)
      const tasks = [...project.tasks.values()].filter((task) =>
        taskRole(task) === role.key && taskMembership(project, task) === 'Current')
      const assignedStaff = row?._tag === 'Staffed' ? row.staff : undefined
      const session = row?._tag === 'Staffed' && row.session._tag === 'Session' ? row.session.session : undefined
      return html`<details class="role-directory-card" key=${role.key}>
        <summary>${roleIcon({ icon: role.icon, name: role.name })}<span><strong>${role.name}</strong>
          <small>${roleKindWords(project, role)} · ${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'}</small></span><span class="role-disclosure">Details</span></summary>
        <div class="role-directory-content">
          <p class="role-introduction">${value.introduction}</p>
          <div class="role-assignment"><span class="k">Staff</span><strong>${assignedStaff?.name ?? 'Unstaffed'}</strong>
            ${assignedStaff ? html`<span>${roleModel(assignedStaff, role.key)}</span>` : null}
            ${session ? html`<span class=${`status ${sessionStatusClass(session)}`}>${session._tag}</span>` : null}
          </div>
          <h3>Responsibilities</h3><div>${summaryView({ summary: value.summary })}</div><ul>${value.duties.map((duty) => html`<li key=${duty}>${duty}</li>`)}</ul>
        <form onSubmit=${async (event: SubmitEvent) => {
          event.preventDefault()
          const form = event.currentTarget
          if (!(form instanceof HTMLFormElement) || busy) return
          const fields = new FormData(form)
          const proposal = responsibilityProposal(role.key, fields)
          if (Result.isFailure(proposal) || proposal.success._tag !== 'Responsibility') {
            setFailure(refuse('InvalidInput', Rationale.make('Supply an icon URL, a summary lead, at least one point, an introduction and at least one duty.')))
            return
          }
          const value = proposal.success
          const key = ProposalKey.make(randomKey('proposal'))
          setBusy(true)
          try {
            const opened = await submit({ read: project.read, line: 'Proposal', key,
              _tag: 'open', move: 'open', input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value } })
            if (Result.isFailure(opened)) { setFailure(opened.failure); return }
            const sent = await submit({ read: opened.success.read, line: 'Proposal', key,
              _tag: 'submit', move: 'submit', input: { value, risk: { _tag: 'None' } } })
            setFailure(Result.isFailure(sent) ? sent.failure : null)
          } finally { setBusy(false) }
        }}>
          <h3>Propose a responsibility change</h3>
          <label class="field">Icon URL<input name="icon" type="url" value=${role.icon} required /></label>
          <label class="field">Lead<input name="lead" value=${value.summary.lead} required /></label>
          <label class="field">Points<textarea name="points" required>${value.summary.points.join('\n')}</textarea></label>
          <label class="field">Introduction<textarea name="introduction" required>${value.introduction}</textarea></label>
          <label class="field">Duties<textarea name="duties" required>${value.duties.join('\n')}</textarea></label>
          <button class="btn primary" disabled=${busy}>Send for review</button>
        </form></div>
      ${pending(role.key).length ? html`<p class="muted" role="status">${pending(role.key).map(({ phase }) => phase._tag === 'Reviewing' ? 'A responsibility change is with the host.' : 'A responsibility change waits for you.').join(' ')}</p>` : null}
      </details>`
    })}
    </div>
    ${failure ? html`<p role="alert">${failure.why}</p>` : null}
  </section>`
}
export const roleCard = (props: Parameters<typeof RoleCard>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${RoleCard} ...${props} key=${key} />`
