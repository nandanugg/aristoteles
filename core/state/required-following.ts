import { copyProjectGuidance } from '../schema/project.ts'
import { Result } from 'effect'
import {
  ActMove, DirectionVersion, EventNumber, Name, ProposalKey, ProposalValue, Rationale, ReadPosition, acceptedVersion, budgetSpent, guidanceKey, newApprovedArtifacts, parentOf, pendingContract, pendingFix, runLimit, TASK_DEPTH_CAP, taskCommandRules, taskDepth, taskMembership, workSession,
  type Of, type Project, type Proposal, type StoredEvent, type Task, type TaskKey, type Timestamp, type Version,
} from '../schema/project.ts'
import { addedBudget, meterEvent, runOpenedAt, runSpentTokens, type History } from './history.ts'
import { reviewCohort, reviewCohortOf } from './host-review.ts'
import { collectParts, reuseReturn } from './parent-review.ts'
import { applyTaskMove, reopenedParent } from './task.ts'
import { affectedDone, completedResultOf, latestApplicable, recheckPlan, staleCollection, supersedePlan, supersededRecheck } from './guidance-changes.ts'

type Moves = {
  [Event in StoredEvent as `${Event['line']}:${Event['from']}:${Event['move']}`]:
    Omit<Event, 'number' | 'read' | 'actor' | 'at'>
}
export type MoveInput = Moves[keyof Moves]

const dropFrom = (phase: Of<typeof Task>['phase']['_tag'] | undefined) => {
  switch (phase) {
    case 'Sent': case 'Working': case 'ReadyToReview': case 'Reviewing': case 'Split': case 'Raised':
    case 'Dropped':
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

// A Settings act is the owner's acceptance of a fresh Settings draft. The draft is named by
// the Act event number the caller is folding: the state after that event reads at that number.
const settingsProposalKey = (project: Project) =>
  ProposalKey.make('proposal:relay-' + String(project.read))

const settingsOpenMove = (project: Project, move: Extract<ActMove, { _tag: 'Settings' }>): MoveInput => ({
  line: 'Proposal', key: settingsProposalKey(project), from: null, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' },
    value: { _tag: 'Settings', retryLimit: move.retryLimit, hostWait: move.hostWait },
  },
})

const settingsAcceptMove = (key: Of<typeof ProposalKey>): MoveInput =>
  ({ line: 'Proposal', key, from: 'Drafting', move: 'accept', input: {} })

export const onboardingAcceptMoves = (project: Project): readonly MoveInput[] =>
  [...project.proposals.values()]
    .filter((proposal) => proposal.subject._tag === 'Onboarding' && proposal.phase._tag === 'WaitingForOwner')
    .sort((left, right) => Number(left.changedIn) - Number(right.changedIn) || String(left.key).localeCompare(String(right.key)))
    .map((proposal) => ({
      line: 'Proposal' as const, key: proposal.key, from: 'WaitingForOwner' as const, move: 'accept' as const, input: {},
    }))

// The exact ordinary move a stored act applies.
export const ordinaryMove = (
  project: Project, move: Exclude<Of<typeof ActMove>, { _tag: 'Settings' | 'Start' | 'Activation' }>,
): MoveInput => {
  switch (move._tag) {
    case 'Answer':
      return { line: 'Question', owner: move.owner, key: move.key, from: 'Open', move: 'answer', input: { answer: move.answer } }
    case 'SendBack':
      return { line: 'Proposal', key: move.proposal, from: 'WaitingForOwner', move: 'sendBack', input: { why: move.why } }
    case 'Remove': {
      const phase = project.proposals.get(move.proposal)?.phase._tag
      return { line: 'Proposal', key: move.proposal,
        from: phase === 'Drafting' ? 'Drafting' : 'WaitingForOwner', move: 'remove', input: {} }
    }
    case 'Back':
      return { line: 'Task', key: move.task, from: 'Raised', move: 'back',
        input: { summary: move.summary, brief: move.brief, why: move.why } }
    case 'TakeAsIs':
      return { line: 'Task', key: move.task, from: 'Raised', move: 'takeAsIs', input: { why: move.why } }
    case 'TryAgain':
      return { line: 'Task', key: move.task, from: 'Raised', move: 'tryAgain', input: {} }
    case 'Drop': {
      const phase = project.tasks.get(move.task)?.phase
      if (phase?._tag === 'Working')
        return { line: 'Task', key: move.task, from: 'Working', move: 'stop', input: { _tag: 'Drop', why: move.why } }
      return { line: 'Task', key: move.task, from: dropFrom(phase?._tag), move: 'drop',
        input: { why: move.why, found: move.found } } as MoveInput
    }
    case 'Accept':
      return { line: 'Proposal', key: move.proposal, from: 'WaitingForOwner', move: 'accept', input: {} }
    case 'AddBudget': {
      const phase = project.tasks.get(move.task)?.phase
      return { line: 'Task', key: move.task, from: phase?._tag === 'Working' ? 'Working'
        : phase?._tag === 'Split' ? 'Split' : phase?._tag === 'Raised' ? 'Raised' : 'Sent',
        move: 'addBudget', input: { value: move.value } } as MoveInput
    }
    case 'Split':
      return { line: 'Task', key: move.task, from: splitFrom(project.tasks.get(move.task)?.phase._tag), move: 'split', input: move.partition }
    case 'Usage': {
      const session = project.sessions.get(move.session)
      const usage = { _tag: 'Reported' as const, tokens: move.tokens }
      if (session?._tag === 'Paused')
        return { line: 'Session', key: move.session, from: 'Paused', move: 'report', input: { usage } }
      if (session?._tag === 'Ended')
        return { line: 'Session', key: move.session, from: 'Ended', move: 'report', input: { usage } }
      throw new Error('Missing Paused or Ended session for relayed Usage')
    }
    default: {
      const _: never = move
      return _
    }
  }
}

// Every ordinary move an act applies. A Settings act opens its Settings draft and accepts
// it in the same batch; the acceptance is the existing draft-accept path. A Start act accepts
// every waiting onboarding draft and moves Onboarding.next in the same batch. An Activation act
// records the audited relay with no following move; the CLI runs activation recovery after commit.
export const relayedMoves = (project: Project, move: Of<typeof ActMove>): readonly MoveInput[] => {
  switch (move._tag) {
    case 'Settings': {
      const open = settingsOpenMove(project, move)
      return [open, settingsAcceptMove(settingsProposalKey(project))]
    }
    case 'Start':
      return [...onboardingAcceptMoves(project), { line: 'Project', from: 'Onboarding', move: 'next', input: { files: [] } }]
    case 'Activation':
      return []
    default:
      return [ordinaryMove(project, move)]
  }
}

// A split parent collects the exact Done results of its current direct parts as soon as the last
// one finishes. A parent with no command rule also enters its review in the same append. A later
// serial part whose predecessor repaired is returned instead while its reviewed change or its
// checked facts no longer hold. A later parent part collects its own parts on the fresh Split.
const collectionOf = (
  project: Project, history: History, parent: Of<typeof Task>, closed: readonly Of<typeof TaskKey>[] = [],
): readonly MoveInput[] => {
  const collection = collectParts(project, parent, project.read, closed, history.guidance)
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
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  accepted: Of<typeof ProposalKey> | undefined, version: Of<typeof DirectionVersion>,
  basis: Version,
): readonly MoveInput[] | undefined => {
  const reopened = affectedDone(project, accepted, version, basis)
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
    if (!stale && !supersededRecheck(project, guidance, task) && !latestApplicable(project, guidance, task)) continue
    if (phase._tag === 'ReadyToReview') {
      moves.push({ line: 'Task', key: task.key, from: 'ReadyToReview', move: 'recheck', input: { _tag: 'Recheck' } })
      continue
    }
    if (phase.assignment._tag === 'Waiting') {
      moves.push({ line: 'Task', key: task.key, from: 'Reviewing', move: 'recheck', input: { _tag: 'Recheck' } })
      continue
    }
    // The acceptance stops the group's one fresh child (the app confirms the process stop)
    // and releases every member here, in this append; only the superseded member rechecks.
    // Other assigned work keeps the executor rule.
    const superseded = phase.basis._tag === 'Recheck' && supersedePlan(project, guidance, task, phase.basis)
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
    moves.push({ line: 'Task', key: task.key, from: 'Reviewing', move: 'recheck', input: { _tag: 'Recheck' } })
  }
  return moves
}

// A direction's added artifacts join the approved set in the same transaction, before any
// new work under that version. One source for both requiredFollowing and actions/project.
export const directionApplyMove = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>, proposal: Proposal,
): MoveInput | undefined => {
  const { phase } = project
  if (phase._tag !== 'Started') return undefined
  return newApprovedArtifacts(project, guidance, proposal).length > 0
    ? { line: 'Project', move: 'apply', input: { _tag: 'Proposal' as const, proposal: proposal.key }, from: phase._tag }
    : undefined
}

// Calculate required companions from the state just after the initiating event.
const followingMovesFor = (
  event: StoredEvent, project: Project, history: History, head?: Of<typeof TaskKey>,
): readonly MoveInput[] | undefined => {
  // Applying a shared Direction is the same change as accepting one locally: only Direction
  // changes recheck; Role, Staffing and Settings apply without reopening work.
  if (event.line === 'Project' && event.move === 'apply' && event.input._tag === 'Version') {
    const version = event.input.version
    if (version.kind !== 'Direction') return undefined
    const value = history.guidance.get(guidanceKey(version))
    if (value?._tag !== 'Direction') return undefined
    return recheckFollowing(project, history.guidance, undefined, { number: version.number, value }, version)
  }
  if (event.line === 'Act') {
    const act = project.acts.get(event.key)
    if (act?.phase._tag !== 'Applied') return undefined
    return relayedMoves(project, act.move)
  }
  if (event.line === 'Session') {
    const input = { session: event.key }
    if (event.move !== 'next' || (event.from !== 'Live' && event.from !== 'Paused') ||
        event.input.observed._tag !== 'Ended') return undefined
    const moves: MoveInput[] = []
    const closing = new Map<Of<typeof TaskKey>, Of<typeof Rationale>>()
    for (const task of project.tasks.values()) {
      const { key, phase } = task
      if (phase._tag === 'Working' && phase.attempt.actor.key === event.key)
        moves.push({ line: 'Task', key, from: 'Working', move: 'restart', input })
      if (phase._tag === 'Requested' && workSession(phase) === event.key) {
        // A Budget stop raises for the owner once its session has ended; every other stop
        // is closed as a drop.
        if (phase.reason._tag === 'Budget')
          moves.push({ line: 'Task', key, from: 'Requested', move: 'raise',
            input: { _tag: 'Budget', why: phase.why } })
        else {
          moves.push({ line: 'Task', key, from: 'Requested', move: 'close', input })
          closing.set(key, phase.why)
        }
      }
      if (phase._tag === 'Reviewing' && phase.assignment._tag === 'Assigned' && phase.assignment.actor.key === event.key) {
        moves.push({ line: 'Task', key, from: 'Reviewing', move: 'release', input })
        const superseded = phase.basis._tag === 'Recheck' && supersedePlan(project, history.guidance, task, phase.basis)
        if (staleCollection(project, task) === 'Stale' || supersededRecheck(project, history.guidance, task) ||
            latestApplicable(project, history.guidance, task) || superseded)
          moves.push({ line: 'Task', key, from: 'Reviewing', move: 'recheck', input: { _tag: 'Recheck' } })
      }
    }
    for (const { key, phase } of project.proposals.values()) {
      if (phase._tag === 'Reviewing' && phase.assignment._tag === 'Assigned' && phase.assignment.actor.key === event.key)
        moves.push({ line: 'Proposal', key, from: 'Reviewing', move: 'release', input: { _tag: 'SessionEnded', ...input } })
    }
    return withClosedParents(project, history, [...moves, ...questionDrops(project, closing)])
  }
  if (event.line === 'Task') {
    const task = project.tasks.get(event.key)
    if (task?.phase._tag === 'Done' || task?.phase._tag === 'Dropped') {
      const moves: MoveInput[] = []
      if (task.phase._tag === 'Dropped') {
        moves.push(...questionDrops(project, new Map([[task.key, task.phase.why]])))
        // The group head's confirmed stop ends the group's one assignment: the remaining
        // members return to the queue at the group's place (B19). A later member's stop
        // releases nothing.
        if (event.move === 'stopped' && event.input._tag === 'Review' && event.actor._tag === 'Session') {
          const queuedIn = event.input.queuedIn
          if (head === event.key)
            moves.push(...reviewCohortOf(project, event.actor.key, queuedIn).map(({ key }) => ({
              line: 'Task' as const, key, from: 'Reviewing' as const, move: 'release' as const,
              input: { session: event.actor._tag === 'Session' ? event.actor.key : undefined! },
            })))
        }
      }
      const proposal = pendingFix(project, event.key) ?? pendingContract(project, event.key)
      const from = proposal?.phase._tag
      if (proposal && (from === 'Drafting' || from === 'Reviewing' || from === 'WaitingForOwner'))
        moves.push({ line: 'Proposal', key: proposal.key, move: 'remove', from, input: {} })
      moves.push(...parentCollection(project, history, event.key))
      return moves.length ? moves : undefined
    }
    if (event.move === 'open' || event.move === 'split' || event.move === 'joinParts' || event.move === 'redistribute') {
      if (!task || task.work._tag !== 'Parent') return []
      const drafts = event.move === 'open'
        ? event.input._tag === 'Partition' ? event.input.partition.parts : []
        : event.input.parts
      const opens = drafts.filter(({ task: part }) => !project.tasks.has(part)).map((draft) => ({
        line: 'Task', key: draft.task, from: null, move: 'open', input: { _tag: 'Part', ...draft },
      })) as readonly MoveInput[]
      return [...replacedQuestionDrops(project, task), ...(opens.length ? opens : collectionOf(project, history, task))]
    }
  }
  // A contract review's hold is its acceptance. A raised parent applies the
  // accepted contract back to Split in the same batch.
  if (event.line === 'Proposal' && event.from === 'Reviewing' && event.move === 'next') {
    const proposal = project.proposals.get(event.key)
    if (proposal?.phase._tag !== 'Accepted') return undefined
    if (proposal.subject._tag === 'Contract') {
      const parentKey = proposal.subject.parent
      const parent = project.tasks.get(parentKey)
      if (parent?.phase._tag === 'Raised')
        return [{ line: 'Task', key: parentKey, from: 'Raised', move: 'applyFix', input: { proposal: event.key } }]
      // An accepted replacement rechecks every current Done part whose outcomes do not yet name
      // the current contract’s promises. The plan carries the exact to-check list.
      const done = [...project.tasks.values()].flatMap((part) => {
        if (part.phase._tag !== 'Done' || part.phase.result._tag !== 'Attempt') return []
        if (parentOf(project, part.key)?.key !== parentKey) return []
        const completed = completedResultOf(part)
        if (!completed || !recheckPlan(project, history.guidance, part, completed)) return []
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
        if (!supersedePlan(project, history.guidance, part, phase.basis)) continue
        if (phase._tag === 'ReadyToReview') {
          open.push({ line: 'Task', key: part.key, from: 'ReadyToReview', move: 'recheck', input: { _tag: 'Recheck' } })
          continue
        }
        if (phase.assignment._tag === 'Waiting') {
          open.push({ line: 'Task', key: part.key, from: 'Reviewing', move: 'recheck', input: { _tag: 'Recheck' } })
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
        open.push({ line: 'Task', key: part.key, from: 'Reviewing', move: 'recheck', input: { _tag: 'Recheck' } })
      }
      return [...done, ...open]
    }
  }
  // A Minor proposal is accepted by its review hold on the Reviewing next edge; an owner
  // acceptance takes the WaitingForOwner edge. Both carry the same apply companions.
  if (event.line === 'Proposal' &&
      (event.move === 'accept' || (event.from === 'Reviewing' && event.move === 'next'))) {
    const proposal = project.proposals.get(event.key)
    if (proposal?.phase._tag !== 'Accepted') return undefined
    const version = acceptedVersion(proposal)
    if (!version) return undefined
    const moves: MoveInput[] = []
    const from = project.phase._tag
    if (version.value._tag !== 'Direction')
      moves.push({ line: 'Project', move: 'apply', input: { _tag: 'Proposal' as const, proposal: event.key }, from })
    const applyDirection = directionApplyMove(project, history.guidance, proposal)
    if (applyDirection) moves.push(applyDirection)
    const fixed = proposal.subject._tag === 'Fix' ? project.tasks.get(proposal.subject.task) : undefined
    if (proposal.subject._tag === 'Fix')
      moves.push({ line: 'Task', key: proposal.subject.task, from: 'Raised', move: 'applyFix', input: { proposal: event.key } })
    if (version.value._tag === 'Direction' && proposal.basis._tag === 'Version') {
      const direction = { number: version.number, value: version.value }
      const rechecks = recheckFollowing(project, history.guidance, event.key, direction, proposal.basis.version)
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
          moves.push({ line: 'Task', key: fixed.key, from: 'ReadyToReview', move: 'recheck', input: { _tag: 'Recheck' } })
        else if (fixed?.work._tag === 'Parent' &&
            !taskCommandRules(project, { ...fixed, direction })
              .some(({ verification }) => verification._tag === 'Command'))
          moves.push({ line: 'Task', key: fixed.key, from: 'ReadyToReview', move: 'next', input: { outcomes: [] } })
      } else if (fixed?.work._tag === 'Parent' && !taskCommandRules(project, {
        ...fixed, direction,
      }).some(({ verification }) => verification._tag === 'Command')) {
        moves.push({ line: 'Task', key: fixed.key, from: 'ReadyToReview', move: 'next', input: { outcomes: [] } })
      }
    } else if (fixed?.work._tag === 'Parent' && version.value._tag === 'Direction' &&
        !taskCommandRules(project, { ...fixed, direction: { number: version.number, value: version.value } })
          .some(({ verification }) => verification._tag === 'Command')) {
      moves.push({ line: 'Task', key: fixed.key, from: 'ReadyToReview', move: 'next', input: { outcomes: [] } })
    }
    return moves.length ? moves : undefined
  }
  return undefined
}

// The state a planned batch leaves behind: each task move is applied exactly as the batch
// will apply it, so the Budget raise sees the phase the earlier companions produce.
const afterPlanned = (
  project: Project, history: History, moves: readonly MoveInput[],
  at: Of<typeof Timestamp>, number: Of<typeof EventNumber>,
): Readonly<{ project: Project; history: History }> => {
  let state = project
  let stepHistory = history
  let offset = 0
  for (const move of moves) {
    offset += 1
    if (move.line !== 'Task') continue
    const task = state.tasks.get(move.key)
    if (!task) continue
    const eventNumber = EventNumber.make(Math.min(Number(number) + offset, Number.MAX_SAFE_INTEGER))
    const entry: StoredEvent = {
      ...move, number: eventNumber, actor: { _tag: 'Human' },
      read: ReadPosition.make(eventNumber - 1), at,
    }
    if (entry.line !== 'Task' || entry.from === null) continue
    const applied = applyTaskMove(state, task, entry, stepHistory)
    if (Result.isSuccess(applied)) {
      state = copyProjectGuidance(state, { ...state, tasks: new Map(state.tasks).set(move.key, applied.success) })
      const meter = meterEvent(state, stepHistory, entry)
      if (meter !== undefined) stepHistory = { ...stepHistory, meter }
    }
  }
  return { project: state, history: stepHistory }
}

const budgetWhy = () => Rationale.make(
  'The run spent its budget. The owner raises it, adds to it, takes the result as is, or drops the run.')

export const budgetRaise = (root: Task): MoveInput | undefined => {
  switch (root.phase._tag) {
    case 'Sent': return { line: 'Task', key: root.key, from: 'Sent', move: 'raise',
      input: { _tag: 'Budget', why: budgetWhy() } }
    case 'Working': return { line: 'Task', key: root.key, from: 'Working', move: 'stop',
      input: { _tag: 'Budget', why: budgetWhy() } }
    case 'Split': return { line: 'Task', key: root.key, from: 'Split', move: 'raise',
      input: { _tag: 'Budget', why: budgetWhy() } }
    default: return undefined
  }
}

// Every unraised root run whose budget is spent at this instant leaves its phase for the
// owner in the same transaction — whether the triggering event touched that run or another
// run (so a spent minutes budget never stalls while another run writes events).
const budgetRaises = (
  event: StoredEvent, project: Project, history: History, planned: readonly MoveInput[],
): readonly MoveInput[] => {
  const after = afterPlanned(project, history, planned, event.at, event.number)
  const simulated = after.project
  const stepHistory = after.history
  const roots = [...simulated.tasks.values()]
    .filter((task) => parentOf(simulated, task.key) === undefined &&
      (task.phase._tag === 'Sent' || task.phase._tag === 'Working' || task.phase._tag === 'Split'))
    .map((task) => task.key)
    .sort()
  const moves: MoveInput[] = []
  for (const key of roots) {
    const root = simulated.tasks.get(key)
    if (!root) continue
    const limit = runLimit(root, addedBudget(stepHistory, key))
    if (limit === undefined) continue
    const opened = runOpenedAt(stepHistory, key)
    const elapsedMs = opened === undefined ? 0 : Math.max(0, event.at.epochMilliseconds - opened.epochMilliseconds)
    if (budgetSpent(limit, runSpentTokens(stepHistory, key), elapsedMs)._tag !== 'Used') continue
    const move = budgetRaise(root)
    if (move) moves.push(move)
  }
  return moves
}

// The ordinary companions plus the engine's Budget raise on a spent run root.
export const requiredFollowing = (
  event: StoredEvent, project: Project, history: History, head?: Of<typeof TaskKey>,
): readonly MoveInput[] | undefined => {
  const moves = followingMovesFor(event, project, history, head)
  const budget = budgetRaises(event, project, history, moves ?? [])
  if (moves === undefined) return budget.length ? budget : undefined
  return [...moves, ...budget]
}

export const companionKind = (event: StoredEvent): 'Required' | 'Independent' => {
  const required = event.line === 'Task'
    ? (event.from === null && event.input._tag === 'Part') || event.move === 'close' ||
      (event.from === 'Working' && event.move === 'stop' && event.input._tag === 'Budget') ||
      (event.from === 'Requested' && event.move === 'raise') ||
      (event.from === 'Split' && event.move === 'next') ||
      (event.from === 'Done' && event.move === 'back') ||
      (event.from === 'ReadyToReview' && event.move === 'recheck') ||
      (event.from === 'Reviewing' && event.move === 'recheck') ||
      (event.from === 'Working' && event.move === 'restart') ||
      (event.from === 'Reviewing' && event.move === 'release')
    : event.line === 'Proposal' && event.from === 'Reviewing' && event.move === 'release' &&
      event.input._tag === 'SessionEnded'
  return required ? 'Required' : 'Independent'
}
