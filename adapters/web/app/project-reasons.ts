import { html } from 'htm/preact'
import {
  staffWaitReason, waitReason, type StaffWaitReason, type WaitReason,
} from '../../../core/derived/project/waits.ts'
import { Rationale, type Of, type Project, type Staff, type Task } from '../../../core/schema/project.ts'

// Why a task row waits: the engine's own admission, queue, capacity, session and attempt
// facts. W8 owns this card; every staff and board row shows it rather than inventing a reason.
type Words = Readonly<{ readonly label: Of<typeof Rationale>; readonly title: Of<typeof Rationale> }>

const taskWords = (project: Project, reason: WaitReason): Words | null => {
  switch (reason._tag) {
    case 'Ready': return null
    case 'Replaced': return {
      label: Rationale.make('Replaced'),
      title: Rationale.make('A later partition replaced this task.'),
    }
    case 'Predecessor': {
      const prior = reason.task === null ? undefined : project.tasks.get(reason.task)
      return {
        label: Rationale.make('Predecessor'),
        title: prior === undefined
          ? Rationale.make('Wait for the preceding part to finish.')
          : Rationale.make(`Wait for ${prior.name} to finish and be observed.`),
      }
    }
    case 'Contract': return {
      label: Rationale.make('Contract'),
      title: Rationale.make('Wait for the parent’s accepted contract.'),
    }
    case 'ReviewQueue': return {
      label: Rationale.make(`Review queue · ${reason.position}`),
      title: Rationale.make('Wait for the earlier ready review in the host queue.'),
    }
    case 'Capacity': return {
      label: Rationale.make('Capacity'),
      title: Rationale.make('The staff has no free subagent slot.'),
    }
    case 'Paused': return {
      label: Rationale.make('Session paused'),
      title: Rationale.make('The staff session is paused and holds its work.'),
    }
    case 'Unsettled': return {
      label: Rationale.make(`Attempt ${reason.attempt} unsettled`),
      title: Rationale.make(`Observe what attempt ${reason.attempt} left before reporting.`),
    }
  }
}

const staffWords = (reason: StaffWaitReason): Words | null => {
  switch (reason._tag) {
    case 'Ready': return null
    case 'NoSession': return { label: Rationale.make('No session'), title: Rationale.make('The staff has no live session.') }
    case 'Paused': return { label: Rationale.make('Session paused'), title: Rationale.make('The staff session is paused and holds its work.') }
    case 'Capacity': return { label: Rationale.make('Capacity'), title: Rationale.make('The staff has no free subagent slot.') }
  }
}

export function WaitReasonChip({ project, task }: {
  readonly project: Project
  readonly task: Task
}) {
  const reason = waitReason(project, task)
  const words = taskWords(project, reason)
  if (words === null) return null
  return html`<span class=${`chip reason-chip reason-${reason._tag}`} title=${words.title}>
    ${words.label}
  </span>`
}

// A staff row's own reason. An unstaffed role has no session to derive from and keeps its
// own "no staff" words; a staffed row names its session or slot condition here.
export function StaffWaitChip({ project, staff }: {
  readonly project: Project
  readonly staff: Staff
}) {
  const reason = staffWaitReason(project, staff)
  const words = staffWords(reason)
  if (words === null) return null
  return html`<span class=${`chip reason-chip reason-${reason._tag}`} title=${words.title}>
    ${words.label}
  </span>`
}
