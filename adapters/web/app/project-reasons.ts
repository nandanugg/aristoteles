import { html } from 'htm/preact'
import { waitReason } from '../../../core/derived/project/waits.ts'
import type { Task } from '../../../core/schema/project.ts'
import { taskWaitWords } from './model.ts'

// Why a task row waits: the engine's own admission, capacity, session and queue facts. W8
// owns this card; every staff and board row shows it rather than inventing a reason.
export function WaitReasonChip({ project, task }: {
  readonly project: Parameters<typeof taskWaitWords>[0]
  readonly task: Task
}) {
  const reason = waitReason(project, task)
  const words = taskWaitWords(project, task)
  if (reason._tag === 'Ready' && words.length === 0) return null
  return html`<span class=${`chip reason-${reason._tag}`} title=${words.join(' · ')}>
    ${words.join(' · ') || reason._tag}
  </span>`
}
