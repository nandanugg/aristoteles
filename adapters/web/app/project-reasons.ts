import { html } from 'htm/preact'
import { staffWaitReason, waitReason } from '../../../core/derived/project/waits.ts'
import { staffWaitWords, waitReasonWords } from '../../words/project.ts'
import type { Project, Staff, Task } from '../../../core/schema/project.ts'

// Why a task row waits: the engine's own admission, queue, capacity, session and attempt
// facts, in the same words `work wait` prints. The words name who ends the wait and why, so
// the only silent state left is a staff that is not moving, which has its own staff chip.
export function WaitReasonChip({ project, task }: {
  readonly project: Project
  readonly task: Task
}) {
  const reason = waitReason(project, task)
  const shown = waitReasonWords(project, task)
  if (shown === null) return null
  return html`<span class=${`chip reason-chip reason-${reason._tag}`} title=${shown.title}>
    ${shown.label}
  </span>`
}

// A staff row's own reason. An unstaffed role has no session to derive from and keeps its own
// "no staff" words; a staffed row names its session or slot condition here.
export function StaffWaitChip({ project, staff }: {
  readonly project: Project
  readonly staff: Staff
}) {
  const reason = staffWaitReason(project, staff)
  const shown = staffWaitWords(project, staff)
  if (shown === null) return null
  return html`<span class=${`chip reason-chip reason-${reason._tag}`} title=${shown.title}>
    ${shown.label}
  </span>`
}
