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
  const proposals = approvedProposals(project)
  const reviewFiles = async () => {
    setBusy(true)
    try {
      // markerFiles decodes with the shared ApprovedFiles schema; keep this checked value
      // intact so the owner sees exactly the paths and hashes that will be committed.
      setFiles(await markerFiles())
      setFailure(null)
    } catch {
      setFailure(Rationale.make('Could not read valid activation files. Refresh and try again.'))
    } finally { setBusy(false) }
  }
  return html`<section aria-label="Activation" class="review-stage">
    <h2>Activation</h2>
    ${activation._tag === 'Ended' ? html`<p>Project ended.</p>`
      : activation._tag === 'Onboarding' && proposals
        ? html`<p>Review the approved setup files before activation.</p>
          ${files ? html`<div class="activation-files">
            <ul>${files.map(({ path, hash, before }) => html`<li key=${path}>
              <code>${path}</code><span class="muted">${before} · ${hash}</span></li>`)}</ul>
            <button class="btn" disabled=${busy} onClick=${reviewFiles}>Refresh files</button>
            <button class="btn primary" disabled=${busy} onClick=${() =>
              void send({ read, line: 'Project', move: 'next', input: { files } })}>Approve and activate</button>
          </div>` : html`<button class="btn" disabled=${busy} onClick=${reviewFiles}>Review activation files</button>`}
        `
        : activation._tag === 'Onboarding' ? html`<p>Accept the staffing and direction proposals before activation.</p>`
        : activation._tag === 'Activating' ? html`<p>Setup files are approved. Waiting for the host to acknowledge activation.</p>
          <ul>${activation.files.map(({ path }) => html`<li key=${path}><code>${path}</code></li>`)}</ul>`
        : activation._tag === 'RollingBack' ? html`<p>Activation was refused. The host is restoring the approved files.</p>
          <p role="alert">${activation.why}</p>`
        : activation.work._tag === 'NotStarted' && binding ? html`<p>Setup is active. A live host session is ready.</p>
          <button class="btn primary" disabled=${busy} onClick=${() =>
            void send({ read, line: 'Project', move: 'start', input: {} })}>Start work</button>
          <button class="btn danger" disabled=${busy} onClick=${() =>
            void send({ read, line: 'Project', move: 'end', input: {} })}>End project</button>`
        : activation.work._tag === 'NotStarted' ? html`<p>Setup is active. Waiting for a live host session before work can start.</p>`
        : html`<p>Work is open.</p>
          <button class="btn danger" disabled=${busy} onClick=${() =>
            void send({ read, line: 'Project', move: 'end', input: {} })}>End project</button>`}
    ${failure ? html`<p role="alert">${failure}</p>` : null}
  </section>`
}
