// One project's card in the folder list: its name, the titles of its open tickets and what
// waits for the owner. Nothing here is stored; every field derives from the project's own
// journal and the shared guidance snapshot.
import { taskMembership, type Name, type Of, type Project, type ProjectName, type StoredEvent, type Timestamp } from '../../schema/project.ts'
import type { History } from '../../state/history.ts'
import { ownerWaits, type OwnerWait } from './owner-waits.ts'
import { rootTasks } from './task-tree.ts'

export type ProjectCard = Readonly<{
  readonly name: ProjectName
  readonly tickets: readonly Of<typeof Name>[]
  readonly waits: readonly OwnerWait[]
}>

// The open ticket titles are the names of the current root tasks that have not ended. Done and
// Dropped are closed; Requested is still open until the drop settles. A replaced part is not a
// root task, and the membership check keeps it out even if its parent is gone. rootTasks keeps
// the journal's task-open order, oldest ticket first, so the list is deterministic.
export const openTickets = (project: Project): readonly Of<typeof Name>[] =>
  rootTasks(project)
    .filter((task) => taskMembership(project, task) === 'Current' &&
      task.phase._tag !== 'Done' && task.phase._tag !== 'Dropped')
    .map(({ name }) => name)

export const projectCard = (
  name: ProjectName,
  project: Project,
  events: readonly StoredEvent[],
  history: History,
  now?: Of<typeof Timestamp>,
): ProjectCard => ({
  name,
  tickets: openTickets(project),
  waits: ownerWaits(project, project.owner, events, now, history),
})
