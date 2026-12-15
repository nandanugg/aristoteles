// Where the current tasks sit on the live workflow drawing. The drawing itself is an adapter;
// this module derives only the placement: which task is active on a role card, which waiting
// tasks queue along a relation, and which stack on a role card with no line.
//
// Only current tasks are placed. Replaced tasks are off the line, Done tasks belong to Finished
// tasks (P14), and Dropped tasks are gone. A split parent is hidden while its phase is Split:
// its parts carry the work, and the parent reappears only once it enters ReadyToReview or
// Reviewing (P21). A raised split parent is phase Raised, not Split, so it stays on the drawing
// as raised (W11); a rechecked parent returns through its parts in Split until they finish.
//
// Active cards sit on a role card's fanned active list (P11): Working at its worker role,
// Reviewing with an Assigned review at its reviewer role, Raised at its worker role (P20), and
// Requested stop at the role of the work it is stopping (its attempt's worker or its review's
// reviewer). Waiting tasks never enter the active list: Sent waits at its worker role, and
// ReadyToReview and Reviewing Waiting wait at the reviewer role.
//
// W2 line derivation uses only stored stages and the task's pinned direction value:
// - A Sent part takes the parent task's stage as the sender stage and its own stage as the
//   target stage, and matches relations from sender stage to target stage. A root task's
//   sender is Human and stores no stage, so a root task has no line and stacks on its role
//   card (P22).
// - A waiting review takes its own stage as the worker stage and every stage of its reviewer
//   role in the pinned direction as target stages, and matches relations from the worker
//   stage to a target stage. Self-review (reviewer role equal to worker role) never has a
//   line (P10).
// In both cases exactly one matching relation gives the line; zero or several matches give no
// line, so the task stacks on its role card. The line identity carries the pinned direction
// name and both stage roles so a canvas drawing several accepted directions matches the
// relation in the task's own direction. The pinned direction is authoritative even after a
// later accepted version; the optional guidance snapshot is accepted for callers that pass
// history.guidance but never rewrites a task's line.
//
// Waiting order is oldest waiting first (P25): a Reviewing Waiting task uses its review
// assignment's queuedIn, and every other waiting task uses changedIn; equal times break by
// task key. Along a line the oldest is nearest the role, and any overflow stack at the start
// holds the tail (newest) of the order. A role-card stack uses the same oldest-first order.
// Active tasks are ordered deterministically oldest changedIn first, then task key.
//
// Every project role appears once, in rolesOf order, even when idle. The canvas finds a task's
// ticket root and name through runRoot(project, task); raisedPhase and recheckingLabel expose the
// two card facts the drawing marks, without storing either.
import {
  Name, Rationale, RoleKey, directionArtifactDiff, type EventNumber, type Of, type Project, type ProposalValue,
  type RaisedPhase, type Relation, type ReviewCriterion, type Role, type Task,
  parentOf, rolesOf, taskMembership, taskReviewer, taskRole,
} from '../../schema/project.ts'
import { recheckPhaseOf } from '../../state/guidance-changes.ts'

// A relation line on the drawing, named by the task's pinned direction and enough stage and
// role data for the canvas to match the drawn relation even when several directions are drawn.
export type WorkLine = Readonly<{
  readonly direction: Of<typeof Name>
  readonly relation: Of<typeof Name>
  readonly kind: Relation['kind']
  readonly from: Of<typeof Name>
  readonly to: Of<typeof Name>
  readonly fromRole: Of<typeof RoleKey>
  readonly toRole: Of<typeof RoleKey>
}>

export type RolePlacement = Readonly<{
  readonly role: Role
  readonly active: readonly Task[]
  readonly stacked: readonly Task[]
}>

export type LineQueue = Readonly<{
  readonly line: WorkLine
  readonly tasks: readonly Task[]
}>

export type WorkPlacement = Readonly<{
  readonly roles: readonly RolePlacement[]
  readonly lineQueues: readonly LineQueue[]
}>

// The stable identity of a drawn relation line; a canvas can map this to its own relation key.
const workLineKey = (line: WorkLine): string =>
  [line.direction, line.from, line.to, line.relation, line.kind, line.fromRole, line.toRole]
    .map(String).join('\u0000')

// The raised phase when the task is raised, else undefined; a canvas checks presence, never
// a bare boolean flag.
export const raisedPhase = (task: Task): RaisedPhase | undefined =>
  task.phase._tag === 'Raised' ? task.phase : undefined

const criterionName = (criterion: ReviewCriterion): string =>
  criterion._tag === 'Contract' ? String(criterion.text) : String(criterion.name)

// The P29 card label for a rechecking task: the criteria the recheck must judge or lost.
export const recheckingLabel = (task: Task): Of<typeof Rationale> | undefined => {
  const basis = recheckPhaseOf(task)
  if (basis === undefined) return undefined
  const changes = [...new Set([...basis.changed, ...basis.removed].map(criterionName))]
  if (changes.length > 0) return Rationale.make(`Rechecking · ${changes.join(', ')}`)
  const removed = directionArtifactDiff(
    task.direction.value.artifacts, basis.direction.value.artifacts,
  ).removed
  if (removed.length > 0)
    return Rationale.make(`Rechecking · artifact ${removed.map(({ name }) => String(name)).join(', ')}`)
  return Rationale.make(`Rechecking · direction version ${basis.direction.number}`)
}

type RoleBucket = {
  readonly role: Role
  readonly active: Task[]
  readonly stacked: Task[]
}

type LineBucket = {
  readonly line: WorkLine
  readonly tasks: Task[]
}

const compareText = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0

const compareKeys = (left: Task, right: Task): number =>
  compareText(String(left.key), String(right.key))

const waitTime = (task: Task): Of<typeof EventNumber> =>
  task.phase._tag === 'Reviewing' && task.phase.assignment._tag === 'Waiting'
    ? task.phase.assignment.queuedIn
    : task.changedIn

const compareWaiting = (left: Task, right: Task): number =>
  Number(waitTime(left)) - Number(waitTime(right)) || compareKeys(left, right)

const compareActive = (left: Task, right: Task): number =>
  Number(left.changedIn) - Number(right.changedIn) || compareKeys(left, right)

const isPlaced = (project: Project, task: Task): boolean =>
  taskMembership(project, task) === 'Current' &&
  task.phase._tag !== 'Done' &&
  task.phase._tag !== 'Dropped' &&
  task.phase._tag !== 'Split'

const placementRole = (task: Task): Readonly<{ role: Of<typeof RoleKey>; waiting: boolean }> | undefined => {
  switch (task.phase._tag) {
    case 'Working':
    case 'Raised':
      return { role: taskRole(task), waiting: false }
    case 'Requested':
      return {
        role: task.phase.work._tag === 'Attempt' ? taskRole(task) : taskReviewer(task),
        waiting: false,
      }
    case 'Sent':
      return { role: taskRole(task), waiting: true }
    case 'ReadyToReview':
      return { role: taskReviewer(task), waiting: true }
    case 'Reviewing':
      return { role: taskReviewer(task), waiting: task.phase.assignment._tag === 'Waiting' }
    case 'Split':
    case 'Done':
    case 'Dropped':
      return undefined
  }
}

const stageRole = (task: Task, stage: Of<typeof Name>): Of<typeof RoleKey> | undefined =>
  task.direction.value.stages.find((candidate) => candidate.name === stage)?.role

const lineOfWaiting = (project: Project, task: Task): WorkLine | undefined => {
  const { phase } = task
  const { relations, stages } = task.direction.value
  let matches: readonly Relation[]
  if (phase._tag === 'Sent') {
    const parent = parentOf(project, task.key)
    // A root task's sender is Human, who stores no stage; it never derives a line.
    if (parent === undefined) return undefined
    matches = relations.filter((relation) =>
      relation.from === parent.stage && relation.to === task.stage)
  } else if (phase._tag === 'ReadyToReview' ||
      (phase._tag === 'Reviewing' && phase.assignment._tag === 'Waiting')) {
    const reviewer = taskReviewer(task)
    if (reviewer === taskRole(task)) return undefined
    const targets = new Set(stages.filter(({ role }) => role === reviewer).map(({ name }) => name))
    matches = relations.filter((relation) =>
      relation.from === task.stage && targets.has(relation.to))
  } else return undefined
  if (matches.length !== 1) return undefined
  const relation = matches[0]!
  const fromRole = stageRole(task, relation.from)
  const toRole = stageRole(task, relation.to)
  if (fromRole === undefined || toRole === undefined) return undefined
  return {
    direction: task.direction.value.name,
    relation: relation.name,
    kind: relation.kind,
    from: relation.from,
    to: relation.to,
    fromRole,
    toRole,
  }
}

export const workPlacement = (
  project: Project,
  guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): WorkPlacement => {
  // The pinned direction decides every line; the snapshot never replaces it.
  void guidance
  const roleBuckets = new Map<string, RoleBucket>()
  const roleOrder: RoleBucket[] = []
  for (const role of rolesOf(project)) {
    const bucket: RoleBucket = { role, active: [], stacked: [] }
    roleBuckets.set(String(role.key), bucket)
    roleOrder.push(bucket)
  }
  const lineBuckets = new Map<string, LineBucket>()
  for (const task of project.tasks.values()) {
    if (!isPlaced(project, task)) continue
    const placement = placementRole(task)
    if (placement === undefined) continue
    const bucket = roleBuckets.get(String(placement.role))
    if (bucket === undefined)
      throw new Error(`A current task names a role the project does not have: ${task.key}`)
    if (!placement.waiting) {
      bucket.active.push(task)
      continue
    }
    const line = lineOfWaiting(project, task)
    if (line === undefined) {
      bucket.stacked.push(task)
      continue
    }
    const key = workLineKey(line)
    const existing = lineBuckets.get(key)
    if (existing) existing.tasks.push(task)
    else lineBuckets.set(key, { line, tasks: [task] })
  }
  const lineQueues = [...lineBuckets.values()]
    .map(({ line, tasks }): LineQueue => ({ line, tasks: [...tasks].sort(compareWaiting) }))
    .sort((left, right) => compareText(workLineKey(left.line), workLineKey(right.line)))
  return {
    roles: roleOrder.map(({ role, active, stacked }): RolePlacement => ({
      role,
      active: [...active].sort(compareActive),
      stacked: [...stacked].sort(compareWaiting),
    })),
    lineQueues,
  }
}
