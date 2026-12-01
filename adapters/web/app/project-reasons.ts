import { html } from 'htm/preact'
import {
  staffWaitReason, waitReason, type StaffWaitReason, type WaitReason,
} from '../../../core/derived/project/waits.ts'
import {
  Name, Summary, type Of, type Project, type Staff, type Task,
} from '../../../core/schema/project.ts'

// Why a task row waits: the engine's own admission, queue, capacity, session and attempt
// facts. W8 owns this card; every staff and board row shows it rather than inventing a reason.
// The chip's words are the domain's refined word brands, not bare strings. A staff row has its
// own reason; Ready shows nothing, as a Ready task does.
type Words = Readonly<{ readonly label: Of<typeof Name>; readonly title: Of<typeof Summary> }>

const words = (label: Of<typeof Name>, title: Of<typeof Summary>): Words => ({ label, title })

const taskWords = (project: Project, reason: WaitReason): Words | null => {
  switch (reason._tag) {
    case 'Ready': return null
    case 'Replaced': return words(Name.make('Replaced'), Summary.make('A later partition replaced this task.'))
    case 'Predecessor': {
      const prior = project.tasks.get(reason.task)
      // The chip carries the blocking part's own key, so the row names what it waits on.
      return words(Name.make(`Predecessor · ${reason.task}`), Summary.make(prior === undefined
        ? `Wait for ${reason.task} to finish and be observed.`
        : `Wait for ${prior.name} (${reason.task}) to finish and be observed.`))
    }
    case 'Contract': return words(Name.make('Contract'), Summary.make('Wait for the parent’s accepted contract.'))
    case 'ReviewQueue': return words(Name.make('Review queue'),
      Summary.make('Wait for the earlier ready review in the host queue.'))
    case 'Capacity': return words(Name.make('Capacity'), Summary.make('The staff has no free subagent slot.'))
    case 'Paused': return words(Name.make('Session paused'),
      Summary.make('The staff session is paused and holds its work.'))
    case 'NoSession': return words(Name.make('No live session'),
      Summary.make('The engine refuses with RetiredSession: use the current live task session.'))
    case 'Unsettled': return words(Name.make(`Attempt ${reason.attempt} unsettled`),
      Summary.make(`Observe what attempt ${reason.attempt} left before reporting.`))
  }
}

const staffWords = (reason: StaffWaitReason): Words | null => {
  switch (reason._tag) {
    case 'Ready': return null
    case 'NoSession': return words(Name.make('No session'), Summary.make('The staff has no live session.'))
    case 'Paused': return words(Name.make('Session paused'),
      Summary.make('The staff session is paused and holds its work.'))
    case 'Capacity': return words(Name.make('Capacity'), Summary.make('The staff has no free subagent slot.'))
  }
}

export function WaitReasonChip({ project, task }: {
  readonly project: Project
  readonly task: Task
}) {
  const reason = waitReason(project, task)
  const shown = taskWords(project, reason)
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
  const shown = staffWords(reason)
  if (shown === null) return null
  return html`<span class=${`chip reason-chip reason-${reason._tag}`} title=${shown.title}>
    ${shown.label}
  </span>`
}
