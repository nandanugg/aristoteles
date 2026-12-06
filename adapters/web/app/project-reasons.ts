import { html } from 'htm/preact'
import { staffWaitReason, waitReason } from '../../../core/derived/project/waits.ts'
import { staffWaitWords, waitReasonWords } from '../../words/project.ts'
import type { Project, Staff, StoredEvent, Task } from '../../../core/schema/project.ts'

// Why a task row waits: the engine's own admission, queue, capacity, session and attempt
// facts, in the same words `work wait` prints. The words name who ends the wait and why, so no
// journal-derived wait is silent. The silent states left are a staff that is not moving (its own
// staff chip) and a held command guard, which the effects layer refuses rather than waits on.
function WaitReasonChip({ project, task, events }: {
  readonly project: Project
  readonly task: Task
  readonly events: readonly StoredEvent[]
}) {
  const reason = waitReason(project, task, events)
  const shown = waitReasonWords(project, task, events)
  if (shown === null) return null
  return html`<span class=${`chip reason-chip reason-${reason._tag}`} title=${shown.title}>
    ${shown.label}
  </span>`
}
export const waitReasonChip = (props: Parameters<typeof WaitReasonChip>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${WaitReasonChip} ...${props} key=${key} />`

// A staff row's own reason. An unstaffed role has no session to derive from and keeps its own
// "no staff" words; a staffed row names its session or slot condition here.
function StaffWaitChip({ project, staff }: {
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
export const staffWaitChip = (props: Parameters<typeof StaffWaitChip>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${StaffWaitChip} ...${props} key=${key} />`
