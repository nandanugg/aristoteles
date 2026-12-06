import { applicableContract, carriedResults, parentOf, taskMembership, type Project, type Task } from '../../schema/project.ts'

// The tasks no other task owns, newest journal order; their parts come from the partition.
export const rootTasks = (project: Project): readonly Task[] =>
  [...project.tasks.values()].filter((task) => parentOf(project, task.key) === undefined)

export const taskChildren = (project: Project, task: Task): readonly Task[] =>
  task.work._tag === 'Parent' ? task.work.partition.parts.flatMap(({ task }) => {
    const child = project.tasks.get(task)
    return child ? [child] : []
  }) : []

// The unchanged items a run carries from its basis run: their Done results are the parent's
// own collected results and the page shows them beside the generated parts.
export const taskCarriedResults = (project: Project, task: Task): readonly Task[] =>
  carriedResults(project, task)

// The accepted contracts that still bind: a replaced parent's contract, and one whose
// partition basis was replaced by a re-split, are history.
export const acceptedTaskContracts = (project: Project) =>
  [...project.tasks.values()].flatMap((parent) => {
    if (taskMembership(project, parent) !== 'Current') return []
    const contract = applicableContract(project, parent, project.read)
    return contract ? [{ parent, contract }] : []
  })
