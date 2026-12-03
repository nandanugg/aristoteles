import { Result } from 'effect'
import {
  ActTarget, DirectionVersion, EventNumber, Rationale, parentOf, pendingContract, pendingFix, TASK_DEPTH_CAP, taskCommandRules, taskDepth, taskDropRequest, taskMembership,
  type Of, type Project, type ProposalKey, type StoredEvent, type Task, type TaskKey,
} from '../schema/project.ts'
import type { History } from './history.ts'
import { reviewCohort } from './host-review.ts'
import { collectParts, reuseReturn } from './parent-review.ts'
import { reopenedParent } from './task.ts'
import { affectedDone, artifactOf, latestApplicable, recheckPlan, staleCollection, supersedePlan, supersededRecheck } from './guidance-changes.ts'

type Moves = {
  [Event in StoredEvent as `${Event['line']}:${Event['from']}:${Event['move']}`]:
    Omit<Event, 'number' | 'read' | 'actor' | 'at'>
}
export type MoveInput = Moves[keyof Moves]

const dropFrom = (phase: Of<typeof Task>['phase']['_tag'] | undefined) => {
  switch (phase) {
    case 'Sent': case 'Working': case 'ReadyToReview': case 'Reviewing': case 'Split': case 'Raised':
      return phase
    default: return 'Sent' as const
  }
}
const splitFrom = (phase: Of<typeof Task>['phase']['_tag'] | undefined) => {
  switch (phase) {
    case 'Sent': case 'Raised': case 'Split': return phase
    default: return 'Sent' as const
  }
}

// The exact ordinary move a stored act applies. The target's own guard still decides it.
export const targetMove = (project: Project, target: Of<typeof ActTarget>): MoveInput => {
  switch (target._tag) {
    case 'Answer':
      return { line: 'Question', owner: target.owner, key: target.key, from: 'Open', move: 'answer', input: { answer: target.answer } }
    case 'SendBack':
      return { line: 'Proposal', key: target.proposal, from: 'WaitingForOwner', move: 'sendBack', input: { why: target.why } }
    case 'Back':
      return { line: 'Task', key: target.task, from: 'Raised', move: 'back', input: { goal: target.goal, why: target.why } }
    case 'TakeAsIs':
      return { line: 'Task', key: target.task, from: 'Raised', move: 'takeAsIs', input: { why: target.why } }
    case 'TryAgain':
      return { line: 'Task', key: target.task, from: 'Raised', move: 'tryAgain', input: {} }
    case 'Start':
      return { line: 'Project', from: 'Active', move: 'start', input: {} }
    case 'End':
      return { line: 'Project', from: 'Active', move: 'end', input: {} }
    case 'Drop':
      return { line: 'Task', key: target.task, from: dropFrom(project.tasks.get(target.task)?.phase._tag), move: 'drop', input: { why: target.why, found: target.found } }
    case 'Accept':
      return { line: 'Proposal', key: target.proposal, from: 'WaitingForOwner', move: 'accept', input: {} }
    case 'Split':
      return { line: 'Task', key: target.task, from: splitFrom(project.tasks.get(target.task)?.phase._tag), move: 'split', input: target.partition }
  }
}

// A split parent collects the exact Done results of its current direct parts as soon as the last
// one finishes. A parent with no command rule also enters its review in the same append. A later
// serial part whose predecessor repaired is returned instead while its reviewed change or its
// checked facts no longer hold. A later parent part collects its own parts on the fresh Split.
const collectionOf = (
  project: Project, history: History, parent: Of<typeof Task>, closed: readonly Of<typeof TaskKey>[] = [],
): readonly MoveInput[] => {
  const collection = collectParts(project, parent, project.read, closed)
  if (Result.isFailure(collection)) return []
  if (parent.work._tag === 'Parent') {
    const returns: MoveInput[] = []
    for (const { task: key } of parent.work.partition.parts) {
      const part = project.tasks.get(key)
      if (!part) continue
      const repair = reuseReturn(project, history, parent, part)
      if (!repair) continue
      returns.push({ line: 'Task', key, from: 'Done', move: 'back', input: {
        _tag: 'Reuse', repaired: repair.repaired, doneIn: repair.doneIn,
      } })
      if (part.work._tag === 'Parent') {
        const reopened = reopenedParent(part)
        if (reopened) returns.push(...collectionOf(project, history, reopened))
      }
    }
    if (returns.length) return returns
  }
  const moves: MoveInput[] = [
    { line: 'Task', key: parent.key, from: 'Split', move: 'next', input: { results: collection.success.results } },
  ]
  if (!taskCommandRules(project, parent).some(({ verification }) => verification._tag === 'Command'))
    moves.push({ line: 'Task', key: parent.key, from: 'ReadyToReview', move: 'next', input: { outcomes: [] } })
  return moves
}

const parentCollection = (
  project: Project, history: History, key: Of<typeof TaskKey>, closed: readonly Of<typeof TaskKey>[] = [],
): readonly MoveInput[] => {
  const parent = parentOf(project, key)
  return parent ? collectionOf(project, history, parent, closed) : []
}

// One retirement rule answers question creation, question drop and scheduling: a task takes a
// question only while it and every ancestor stay in the current partition and none was dropped.
// The append that drops a task, or replaces a part, retires its questions with it, and a part
// removed from a partition takes its descendants' questions. `retiring` names the tasks whose
// drop or close lands in this append. The dropped question stays in the journal and in the
// task's history; a new part that needs the answer asks again.
const replacedWhy = Rationale.make('The sender replaced the task that owns this question.')
export const questionRetirement = (
  project: Project, task: Task, retiring: ReadonlyMap<Of<typeof TaskKey>, Of<typeof Rationale>> = new Map(),
): Of<typeof Rationale> | undefined => {
  let node: Task | undefined = task
  for (let level = 0; level <= TASK_DEPTH_CAP && node; level += 1) {
    const why = retiring.get(node.key)
    if (why !== undefined) return why
    if (node.phase._tag === 'Dropped') return node.phase.why
    node = parentOf(project, node.key)
  }
  return taskMembership(project, task) === 'Replaced' ? replacedWhy : undefined
}
const questionDrops = (
  project: Project, retiring: ReadonlyMap<Of<typeof TaskKey>, Of<typeof Rationale>>,
): readonly MoveInput[] => {
  const moves: MoveInput[] = []
  for (const task of project.tasks.values()) {
    if (!task.questions.size) continue
    const why = questionRetirement(project, task, retiring)
    if (why === undefined) continue
    for (const question of task.questions.values())
      if (question.state._tag === 'Open')
        moves.push({ line: 'Question', owner: { _tag: 'Task', key: task.key }, key: question.key,
          from: 'Open', move: 'drop', input: { why } })
  }
  return moves
}
const replacedQuestionDrops = (project: Project, task: Task): readonly MoveInput[] =>
  task.work._tag === 'Parent'
    ? questionDrops(project, new Map(task.work.previous.map((key) => [key, replacedWhy])))
    : []

// A confirmed close removes the task from its parent's current parts. Collect each parent once the
// closes leave every current part Done or Dropped. A parent that is itself closing is not collected.
const withClosedParents = (project: Project, history: History, moves: readonly MoveInput[]): readonly MoveInput[] => {
  const closed: Of<typeof TaskKey>[] = []
  for (const move of moves) {
    if (move.line !== 'Task' || move.move !== 'close') continue
    closed.push(move.key)
  }
  if (!closed.length) return [...moves]
  const ending = new Set(closed)
  const collected = new Set<Of<typeof TaskKey>>()
  const moves_: MoveInput[] = []
  for (const key of closed) {
    const parent = parentOf(project, key)
    if (!parent || ending.has(parent.key) || collected.has(parent.key)) continue
    const collection = collectionOf(project, history, parent, closed)
    if (!collection.length) continue
    collected.add(parent.key)
    moves_.push(...collection)
  }
  return [...moves, ...moves_]
}

// A recheck reopens every current Done task whose own tier gained, lost or rewrote a
// criterion, then waits for its new Done before an ancestor collects the result again.
const recheckFollowing = (
  project: Project, accepted: Of<typeof ProposalKey>, version: Of<typeof DirectionVersion>,
  basisAcceptedIn: Of<typeof EventNumber>,
): readonly MoveInput[] | undefined => {
  const reopened = affectedDone(project, accepted, version, basisAcceptedIn)
  const reopening = new Set(reopened.map(({ key }) => key))
  const depth = (task: Task) => {
    const value = taskDepth(project, task)
    return value === 'Invalid' ? TASK_DEPTH_CAP + 1 : value
  }
  const moves: MoveInput[] = reopened.map((task) => ({
    line: 'Task', key: task.key, from: 'Done', move: 'back', input: { _tag: 'Recheck' },
  }))
  for (const task of reopened) {
    const stale = task.work._tag === 'Parent' && task.work.partition.parts.some(({ task: key }) => {
      const part = project.tasks.get(key)
      return reopening.has(key) || !part || (part.phase._tag !== 'Done' && part.phase._tag !== 'Dropped')
    })
    if (stale) continue
    const directions = { ...task, direction: version }
    if (!taskCommandRules(project, directions).some(({ verification }) => verification._tag === 'Command'))
      moves.push({ line: 'Task', key: task.key, from: 'ReadyToReview', move: 'next', input: { outcomes: [] } })
  }
  const active = [...project.tasks.values()].filter((task) =>
    taskMembership(project, task) === 'Current' &&
    (task.phase._tag === 'ReadyToReview' || task.phase._tag === 'Reviewing'))
    .sort((left, right) => depth(right) - depth(left) || String(left.key).localeCompare(String(right.key)))
  const released = new Set<Of<typeof TaskKey>>()
  for (const task of active) {
    const phase = task.phase
    if (phase._tag !== 'ReadyToReview' && phase._tag !== 'Reviewing') continue
    const stale = task.work._tag === 'Parent' && task.work.partition.parts.some(({ task: key }) => {
      const part = project.tasks.get(key)
      return reopening.has(key) || !part || (part.phase._tag !== 'Done' && part.phase._tag !== 'Dropped')
    })
    if (!stale && !supersededRecheck(project, task) && !latestApplicable(project, task)) continue
    if (phase._tag === 'ReadyToReview') {
      moves.push({ line: 'Task', key: task.key, from: 'ReadyToReview', move: 'back', input: { _tag: 'Recheck' } })
      continue
    }
    if (phase.assignment._tag === 'Waiting') {
      moves.push({ line: 'Task', key: task.key, from: 'Reviewing', move: 'back', input: { _tag: 'Recheck' } })
      continue
    }
    // The acceptance stops the group's one fresh child (the app confirms the process stop)
    // and releases every member here, in this append; only the superseded member rechecks.
    // Other assigned work keeps the executor rule.
    const superseded = phase.basis._tag === 'Recheck' && supersedePlan(project, task, phase.basis)
    const session = project.sessions.get(phase.assignment.actor.key)
    if (!superseded && session?._tag !== 'Ended') continue
    for (const member of reviewCohort(project, task.key)) {
      if (released.has(member.key)) continue
      const assigned = member.phase
      if (assigned._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned') continue
      released.add(member.key)
      moves.push({
        line: 'Task', key: member.key, from: 'Reviewing', move: 'release',
        input: { session: assigned.assignment.actor.key },
      })
    }
    moves.push({ line: 'Task', key: task.key, from: 'Reviewing', move: 'back', input: { _tag: 'Recheck' } })
  }
  return moves
}

// Calculate required companions from the state just after the initiating event.
export const requiredFollowing = (
  event: StoredEvent, project: Project, history: History, head?: Of<typeof TaskKey>,
): readonly MoveInput[] | undefined => {
  if (event.line === 'Act') {
    const act = project.acts.get(event.key)
    if (act?.phase._tag !== 'Applied' || (event.from !== null && event.move !== 'accept')) return undefined
    return [targetMove(project, act.target)]
  }
  if (event.line === 'Session') {
    const input = { session: event.key }
    if (event.move !== 'next' || (event.from !== 'Live' && event.from !== 'Paused') ||
        event.input.observed._tag !== 'Ended') return undefined
    const moves: MoveInput[] = []
    const closing = new Map<Of<typeof TaskKey>, Of<typeof Rationale>>()
    for (const task of project.tasks.values()) {
      const { key, phase } = task
      const pending = taskDropRequest(task)
      if (phase._tag === 'Working' && phase.attempt.actor.key === event.key) {
        moves.push({ line: 'Task', key, from: 'Working', move: pending ? 'close' : 'restart', input })
        if (pending) closing.set(key, pending.why)
      }
      if (phase._tag === 'Reviewing' && phase.assignment._tag === 'Assigned' && phase.assignment.actor.key === event.key) {
        moves.push({ line: 'Task', key, from: 'Reviewing', move: pending ? 'close' : 'release', input })
        if (pending) closing.set(key, pending.why)
        const superseded = phase.basis._tag === 'Recheck' && supersedePlan(project, task, phase.basis)
        if (!pending && (staleCollection(project, task) === 'Stale' || supersededRecheck(project, task) ||
            latestApplicable(project, task) || superseded))
          moves.push({ line: 'Task', key, from: 'Reviewing', move: 'back', input: { _tag: 'Recheck' } })
      }
    }
    for (const { key, phase } of project.proposals.values()) {
      if (phase._tag === 'Reviewing' && phase.assignment._tag === 'Assigned' && phase.assignment.actor.key === event.key)
        moves.push({ line: 'Proposal', key, from: 'Reviewing', move: 'release', input: { _tag: 'SessionEnded', ...input } })
    }
    return withClosedParents(project, history, [...moves, ...questionDrops(project, closing)])
  }
  if (event.line === 'Task' && event.move === 'stopped') {
    const task = project.tasks.get(event.key)
    const phase = task?.phase
    const pending = task && taskDropRequest(task)
    const drops = pending ? questionDrops(project, new Map([[event.key, pending.why]])) : []
    if (phase?._tag === 'Working')
      return withClosedParents(project, history, [
        { line: 'Task', key: event.key, from: 'Working', move: 'close', input: { session: phase.attempt.actor.key } },
        ...drops,
      ])
    if (phase?._tag === 'Reviewing' && phase.assignment._tag === 'Assigned') {
      const cohort = reviewCohort(project, event.key)
      const actor = phase.assignment.actor.key
      // The head holds the group's one review, so its stop ends the group's assignment: the
      // remaining members return to the queue as a group at the group's place (B19), in this
      // append. A later member's stop closes only that member.
      const released = head === event.key ? cohort.filter(({ key }) => key !== event.key).map(({ key }) => ({
        line: 'Task' as const, key, from: 'Reviewing' as const, move: 'release' as const,
        input: { session: actor },
      })) : []
      return withClosedParents(project, history, [
        ...released,
        { line: 'Task', key: event.key, from: 'Reviewing', move: 'close', input: { session: actor } },
        ...drops,
      ])
    }
  }
  if (event.line === 'Task') {
    const task = project.tasks.get(event.key)
    if (task?.phase._tag === 'Done' || task?.phase._tag === 'Dropped') {
      const moves: MoveInput[] = []
      if (task.phase._tag === 'Dropped') moves.push(...questionDrops(project, new Map([[task.key, task.phase.why]])))
      const proposal = pendingFix(project, event.key) ?? pendingContract(project, event.key)
      const from = proposal?.phase._tag
      if (proposal && (from === 'Drafting' || from === 'Reviewing' || from === 'WaitingForOwner'))
        moves.push({
          line: 'Proposal', key: proposal.key, move: 'remove', from,
          input: proposal.subject._tag === 'Contract'
            ? { _tag: 'Contract', parent: proposal.subject.parent } : { _tag: 'Fix', task: event.key },
        })
      moves.push(...parentCollection(project, history, event.key))
      return moves.length ? moves : undefined
    }
    if (event.move === 'open' || event.move === 'split' || event.move === 'joinParts' || event.move === 'redistribute') {
      if (!task || task.work._tag !== 'Parent') return []
      const opens = task.work.partition.parts.filter(({ task: part }) => !project.tasks.has(part)).map(({ task: part }) => ({
        line: 'Task', key: part, from: null, move: 'open', input: { _tag: 'Part' },
      })) as readonly MoveInput[]
      return [...replacedQuestionDrops(project, task), ...(opens.length ? opens : collectionOf(project, history, task))]
    }
  }
  // A contract review's hold is its acceptance. A raised parent applies the
  // accepted contract back to Split in the same batch.
  if (event.line === 'Proposal' && event.from === 'Reviewing' && event.move === 'next') {
    const proposal = project.proposals.get(event.key)
    if (proposal?.phase._tag !== 'Accepted' || proposal.phase.version.value._tag !== 'Contract' ||
        proposal.subject._tag !== 'Contract') return undefined
    if (proposal.subject._tag !== 'Contract') return []
    const parentKey = proposal.subject.parent
    const parent = project.tasks.get(parentKey)
    if (parent?.phase._tag === 'Raised')
      return [{ line: 'Task', key: parentKey, from: 'Raised', move: 'applyFix', input: { proposal: event.key } }]
    const after = proposal.phase.version
    if (after.value._tag !== 'Contract') return []
    // An accepted replacement rechecks every current Done part whose outcomes do not yet name
    // the current contract’s promises. The plan carries the exact to-check list.
    const done = [...project.tasks.values()].flatMap((part) => {
      if (part.phase._tag !== 'Done' || part.phase.result._tag !== 'Attempt') return []
      if (parentOf(project, part.key)?.key !== parentKey) return []
      const artifact = artifactOf(part)
      if (!artifact || !recheckPlan(project, part, artifact)) return []
      return [{ line: 'Task' as const, key: part.key, from: 'Done' as const, move: 'back' as const,
        input: { _tag: 'Recheck' as const } }]
    })
    // One acceptance supersedes every open recheck of this parent instead of leaving its old
    // to-check list in place. The acceptance stops the assigned fresh child (the app confirms
    // the process stop) and releases it here, in this append; its late report is refused.
    // B19: stopping the group's one child sends every member back to the queue at the group's
    // place; only the member whose basis is replaced goes back to a fresh recheck.
    const released = new Set<Of<typeof TaskKey>>()
    const open: MoveInput[] = []
    for (const part of project.tasks.values()) {
      const phase = part.phase
      if (phase._tag !== 'ReadyToReview' && phase._tag !== 'Reviewing') continue
      if (phase.basis._tag !== 'Recheck') continue
      if (parentOf(project, part.key)?.key !== parentKey) continue
      if (taskMembership(project, part) !== 'Current') continue
      if (!supersedePlan(project, part, phase.basis)) continue
      if (phase._tag === 'ReadyToReview') {
        open.push({ line: 'Task', key: part.key, from: 'ReadyToReview', move: 'back', input: { _tag: 'Recheck' } })
        continue
      }
      if (phase.assignment._tag === 'Waiting') {
        open.push({ line: 'Task', key: part.key, from: 'Reviewing', move: 'back', input: { _tag: 'Recheck' } })
        continue
      }
      for (const member of reviewCohort(project, part.key)) {
        if (released.has(member.key)) continue
        const assigned = member.phase
        if (assigned._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned') continue
        released.add(member.key)
        open.push({
          line: 'Task', key: member.key, from: 'Reviewing', move: 'release',
          input: { session: assigned.assignment.actor.key },
        })
      }
      open.push({ line: 'Task', key: part.key, from: 'Reviewing', move: 'back', input: { _tag: 'Recheck' } })
    }
    return [...done, ...open]
  }
  if (event.line === 'Proposal' && event.from === 'WaitingForOwner' && event.move === 'accept') {
    const proposal = project.proposals.get(event.key)
    if (proposal?.phase._tag !== 'Accepted') return undefined
    const { version } = proposal.phase
    const moves: MoveInput[] = []
    const from = project.phase._tag
    if (from !== 'Ended' && version.value._tag !== 'Direction')
      moves.push({ line: 'Project', move: 'apply', input: { proposal: event.key }, from })
    const fixed = proposal.subject._tag === 'Fix' ? project.tasks.get(proposal.subject.task) : undefined
    if (proposal.subject._tag === 'Fix')
      moves.push({ line: 'Task', key: proposal.subject.task, from: 'Raised', move: 'applyFix', input: { proposal: event.key } })
    if (version.value._tag === 'Direction' && proposal.basis._tag === 'Version' &&
        proposal.basis.version.value._tag === 'Direction') {
      const rechecks = recheckFollowing(project, event.key,
        { ...version, value: version.value }, proposal.basis.version.acceptedIn)
      if (rechecks) {
        moves.push(...rechecks)
        // A fix that leaves a reopened descendant makes the retained collection stale.
        const touches = rechecks.some((move) => {
          if (move.line !== 'Task' || move.from !== 'Done' || move.move !== 'back') return false
          let parent = parentOf(project, move.key)
          while (parent) {
            if (parent.key === fixed?.key) return true
            parent = parentOf(project, parent.key)
          }
          return false
        })
        if (fixed?.work._tag === 'Parent' && touches)
          moves.push({ line: 'Task', key: fixed.key, from: 'ReadyToReview', move: 'back', input: { _tag: 'Recheck' } })
        else if (fixed?.work._tag === 'Parent' &&
            !taskCommandRules(project, { ...fixed, direction: { ...version, value: version.value } })
              .some(({ verification }) => verification._tag === 'Command'))
          moves.push({ line: 'Task', key: fixed.key, from: 'ReadyToReview', move: 'next', input: { outcomes: [] } })
      } else if (fixed?.work._tag === 'Parent' && !taskCommandRules(project, {
        ...fixed, direction: { ...version, value: version.value },
      }).some(({ verification }) => verification._tag === 'Command')) {
        moves.push({ line: 'Task', key: fixed.key, from: 'ReadyToReview', move: 'next', input: { outcomes: [] } })
      }
    } else if (fixed?.work._tag === 'Parent' && version.value._tag === 'Direction' &&
        !taskCommandRules(project, { ...fixed, direction: { ...version, value: version.value } })
          .some(({ verification }) => verification._tag === 'Command')) {
      moves.push({ line: 'Task', key: fixed.key, from: 'ReadyToReview', move: 'next', input: { outcomes: [] } })
    }
    return moves.length ? moves : undefined
  }
  return undefined
}

export const companionKind = (event: StoredEvent): 'Required' | 'Independent' => {
  const required = event.line === 'Task'
    ? (event.from === null && event.input._tag === 'Part') || event.move === 'close' ||
      (event.from === 'Split' && event.move === 'next') ||
      (event.from === 'Done' && event.move === 'back') ||
      (event.from === 'ReadyToReview' && event.move === 'back') ||
      (event.from === 'Reviewing' && event.move === 'back' && '_tag' in event.input && event.input._tag === 'Recheck') ||
      (event.from === 'Working' && event.move === 'restart') ||
      (event.from === 'Reviewing' && event.move === 'release')
    : event.line === 'Proposal' && event.from === 'Reviewing' && event.move === 'release' &&
      event.input._tag === 'SessionEnded'
  return required ? 'Required' : 'Independent'
}
