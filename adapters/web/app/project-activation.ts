import { html } from 'htm/preact'
import { useEffect, useState } from 'preact/hooks'
import { Result } from 'effect'
import {
  Rationale, approvedProposals, boundHostSession,
  type ApprovedFiles, type Of, type Project, type Refusal, type Submission,
} from '../../../core/schema/project.ts'
import type { ProposalReply } from './project-api.ts'

export function ActivationPanel({ project, submit, markerFiles }: {
  readonly project: Project
  readonly submit: (submission: Submission) => Promise<ProposalReply>
  readonly markerFiles: () => Promise<Of<typeof ApprovedFiles>>
}): ReturnType<typeof html> {
  const [files, setFiles] = useState<Of<typeof ApprovedFiles> | null>(null)
  const [failure, setFailure] = useState<Refusal['why'] | null>(null)
  const [busy, setBusy] = useState(false)
  const { phase: activation, read } = project
  const binding = boundHostSession(project)
  useEffect(() => setFiles(null), [activation._tag])
  const send = async (submission: Extract<Submission, { line: 'Project' }>) => {
    setBusy(true)
    try {
      const response = await submit(submission)
      setFailure(Result.isFailure(response) ? response.failure.why : null)
    } finally { setBusy(false) }
  }
  return html`<section aria-label="Activation" class="review-stage">
    ${activation._tag === 'Ended' ? html`<p>Project ended.</p>` : activation._tag === 'Onboarding' && approvedProposals(project)
      ? files ? html`<ul>${files.map(({ path }) => html`<li key=${path}>${path}</li>`)}</ul>
        <button class="btn primary" disabled=${busy} onClick=${() =>
          void send({ read, line: 'Project', move: 'next', input: { files } })}>Approve and activate</button>`
        : html`<button class="btn" disabled=${busy} onClick=${async () => {
          setBusy(true)
          try {
            setFiles(await markerFiles())
            setFailure(null)
          } catch {
            setFailure(Rationale.make('Could not read the activation files.'))
          } finally { setBusy(false) }
        }}>Review activation files</button>`
      : activation._tag === 'Onboarding' ? html`<p>Accept the onboarding proposals before activation.</p>`
      : activation._tag === 'Activating' ? html`<p>Waiting for the host to acknowledge activation.</p>`
      : activation._tag === 'RollingBack' ? html`<p>Restoring approved files.</p>`
      : activation.work._tag === 'NotStarted' && binding ? html`<button class="btn primary" disabled=${busy} onClick=${() =>
        void send({ read, line: 'Project', move: 'start', input: {} })}>Start work</button>`
      : activation.work._tag === 'NotStarted' ? html`<p>Waiting for a live host session.</p>`
      : html`<p>Work is open.</p>`}
    ${failure ? html`<p role="alert">${failure}</p>` : null}
  </section>`
}
