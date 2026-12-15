import { companionKind, questionRetirement, requiredFollowing, relayedMoves, type MoveInput } from './required-following.ts'
import { adoptedIn, historyWithSnapshot, initialVersions, meterEvent, noGuidance, noHistory, withAppliedVersion, type Completed, type History } from './history.ts'
import { returnedParts } from './parent-review.ts'
import { acceptedDirection, changedPartition, childDraft, validatePartition } from './task-tree.ts'
import { lineChange } from './line-change.ts'
import { applyTaskMove } from './task.ts'
import { applyProjectPhase } from './project-activation.ts'
import { acceptedGuidanceValue, applyProposalMove } from './proposal.ts'
import { approvedArtifacts, guidanceValue, latestGuidanceItems, proposalItem } from '../schema/project.ts'
import { hostTaskGroups, nextHostReview, reviewCohort } from './host-review.ts'
import { applyActMove } from './act.ts'
import { Result, Schema } from 'effect'
import { appliedInOfProject, guidanceOfProject, hostRole, rememberProjectGuidance, RoleKey,
  EventNumber, Name, ReadPosition, Rationale, RetryCount, VersionNumber, Part, partOf, partitionOf, labelArtifactProblem, activeWork, actorFor, boundHostSession, liveSession, parentOf, responsibilityOf, roleOf, taskLine, taskMembership, taskBasisRun, taskReviewer, StoredEvent, answerFor, currentQuestion, edge, questionLine, refuse, sessionLine, sessionMayStart, sameActor, staffByKey, staffOf,
  type LiveSession, type Of, type PartitionDraft, type Project, type Role, type ProjectEvent, type ProposalValue, type QuestionEvent, type SessionEvent, type Task, type TaskEvent, type TaskKey, type Projection, type Question, type Refusal,
} from '../schema/project.ts'

export const readPosition = (state: Projection): typeof ReadPosition.Type =>
  state?.read ?? ReadPosition.make(0)

// A batch continues a read when it starts at the next event and runs on without a hole.
// A batch that starts after the read is stale, overlapping events add nothing, and a
// skipped or repeated event is refused before any caller advances past it.
export const continuingBatch = (
  after: Of<typeof ReadPosition>, events: readonly StoredEvent[],
): Result.Result<readonly StoredEvent[], Refusal> => {
  const fresh = events.filter((event) => event.number > after)
  const first = fresh[0]
  if (!first) return Result.succeed([])
  if (first.number > after + 1)
    return Result.fail(refuse('Stale', Rationale.make('The batch starts after the read position.')))
  for (const [index, event] of fresh.entries()) {
    if (event.number !== first.number + index)
      return Result.fail(refuse('InvalidInput', Rationale.make('The batch has a hole or an event out of order.')))
  }
  return Result.succeed(fresh)
}

// The project's roles are projected from the shared guidance snapshot (the Role value carries
// name and icon); the guidance snapshot itself is the only home of role responsibilities and
// staffing. The fold keeps every projection in step with the store.
export const projectWithGuidance = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  appliedIn?: ReadonlyMap<Of<typeof Name>, Of<typeof EventNumber>>,
): Project => {
  const active = new Map<string, Role>()
  const removedIn = new Set<string>()
  for (const item of latestGuidanceItems(guidance, 'Role')) {
    const key = String(item.name)
    if (item.value._tag !== 'Role') continue
    const { change } = item.value
    switch (change._tag) {
      case 'Added':
        active.set(key, { key: RoleKey.make(key), name: change.name, icon: change.icon })
        break
      case 'Removed':
        removedIn.add(key)
        break
      case 'Edited': {
        const existing = roleOf(project.roles, change.role)
        if (existing) active.set(key, { key: RoleKey.make(key), name: existing.name, icon: change.icon })
        break
      }
      default: {
        const _never: never = change
        void _never
      }
    }
  }
  const host = active.get(String(project.roles.host.key)) ?? project.roles.host
  const pipeline = active.get(String(project.roles.pipeline.key)) ?? project.roles.pipeline
  const work = new Map<Of<typeof RoleKey>, Role>(
    [...project.roles.work.values()].map((role) => [role.key, active.get(String(role.key)) ?? role]))
  const removed = new Map<Of<typeof RoleKey>, Role>(project.roles.removed)
  for (const raw of removedIn) {
    const key = RoleKey.make(raw)
    if (key === host.key || key === pipeline.key) continue
    const role = work.get(key) ?? removed.get(key)
    if (!role) continue
    work.delete(key)
    removed.set(key, role)
  }
  for (const role of active.values()) {
    if (role.key === host.key || role.key === pipeline.key) continue
    if (removedIn.has(String(role.key))) continue
    removed.delete(role.key)
    work.set(role.key, role)
  }
  const artifacts = approvedArtifacts(guidance)
  const phase = project.phase._tag === 'Onboarding' || project.phase._tag === 'RollingBack'
    ? project.phase
    : { ...project.phase, artifacts }
  return rememberProjectGuidance(
    { ...project, roles: { host, pipeline, work, removed }, phase }, guidance, appliedIn,
  )
}

// The opening configuration records whether this folder already holds a workflow, so a
// later project opens straight Started on the store's latest versions.
export const openingConfiguration = <const Input extends object>(
  input: Input, phase: 'Onboarding' | 'Started',
) => ({ ...input, phase })

const wrongMove = () => Result.fail(refuse('WrongMove', Rationale.make('That move does not follow the current phase.')))
const wrongActor = () => Result.fail(refuse('WrongActor', Rationale.make('The event has the wrong actor for the addressed work.')))
const retired = () => Result.fail(refuse('RetiredSession', Rationale.make('Use the current live staff session. Run work wait to see what is due.')))
const stale = () => Result.fail(refuse('Stale', Rationale.make('The addressed record changed after it was read.')))

const applyProjectMove = (project: Projection, event: ProjectEvent, history: History): Result.Result<Project, Refusal> => {
  const { actor, number, read } = event
  if (event.from === null) {
    if (actor._tag !== 'Human') return wrongActor()
    if (project) return wrongMove()
    if (read !== 0) return stale()
    const { input } = event
    const { owner, roles, staff, subscription } = input
    const roleKeys = new Set([roles.host.key, roles.pipeline.key, ...roles.work.keys()])
    if (!staff.roles.includes(roles.host.key) ||
        new Set(staff.roles).size !== staff.roles.length ||
        staff.roles.some((role) => !roleKeys.has(role))) {
      return Result.fail(refuse('InvalidInput', Rationale.make('The project needs distinct roles and an assigned host.')))
    }
    if (staff.subscription !== subscription.key)
      return Result.fail(refuse('InvalidInput', Rationale.make('Use the listed subscription for the initial staff.')))
    const subagents = staff.subagents
    const nonWork = staff.roles.filter((key) => key === roles.host.key || key === roles.pipeline.key)
    if (nonWork.length > 0 && (subagents._tag !== 'Present' ||
        nonWork.some((key) => !subagents.roles.includes(key))))
      return Result.fail(refuse('StaffingMinimum', Rationale.make('Host and pipeline each need access to a subagent.')))
    const phase = input.phase === 'Started'
      ? { _tag: 'Started' as const, approvedIn: number, startedIn: number, files: [], artifacts: [] }
      : { _tag: 'Onboarding' as const }
    const recordRole = (
      role: { readonly key: Role['key']; readonly name: Role['name']; readonly icon: Role['icon'] },
    ): Role => ({ key: role.key, name: role.name, icon: role.icon })
    return Result.succeed({
      owner,
      roles: {
        host: recordRole(roles.host), pipeline: recordRole(roles.pipeline),
        work: new Map([...roles.work.values()].map((role) => [role.key, recordRole(role)])),
        removed: new Map(),
      },
      openedIn: number,
      proposals: new Map(), sessions: new Map(), tasks: new Map(), questions: new Map(), acts: new Map(),
      phase, changedIn: number,
      read: ReadPosition.make(number),
    })
  }
  return project ? applyProjectPhase(project, event, history) : wrongMove()
}

const openTask = (project: Project, event: Extract<TaskEvent, { from: null }>, history: History): Result.Result<Project, Refusal> => {
  const { key, actor, number, read } = event
  const activation = activeWork(project)
  if (!activation) return wrongMove()
  if (activation.startedIn > read || project.tasks.has(key)) return stale()
  const save = (
    draft: Pick<Task, 'name' | 'summary' | 'brief' | 'stage' | 'reviewer' | 'direction' | 'labels' | 'artifact' | 'run'>,
    work: Task['work'] | { readonly _tag: 'Parent'; readonly partition: PartitionDraft; readonly previous: readonly Of<typeof TaskKey>[]; readonly acceptedIn: Of<typeof EventNumber> },
    phase: Task['phase'], partition?: PartitionDraft,
  ): Result.Result<Project, Refusal> => {
    const problem = labelArtifactProblem(draft.direction.value, draft)
    if (problem) return Result.fail(refuse('InvalidInput', problem))
    if (parentOf(project, key) !== undefined && draft.run._tag !== 'None')
      return Result.fail(refuse('InvalidInput', Rationale.make('Only a root task carries run settings.')))
    const stage = draft.direction.value.stages.find(({ name }) => name === draft.stage)
    if (!stage)
      return Result.fail(refuse('InvalidInput', Rationale.make('Name a stage of the task’s direction.')))
    const roleKey = stage.role
    if (project.roles.removed.has(roleKey))
      return Result.fail(refuse('InvalidInput', Rationale.make('A removed role takes no new task.')))
    const role = roleOf(project.roles, roleKey)
    if (!role) return wrongActor()
    const responsibility = responsibilityOf(project, role.key, history.guidance)
    if (!responsibility) return wrongActor()
    if (!staffOf(project, roleKey, history.guidance))
      return Result.fail(refuse('InvalidInput', Rationale.make('A staffing plan must cover the task’s roles before work is sent.')))
    if ((adoptedIn(history, 'Role', Name.make(String(role.key))) ?? 0) > read) return stale()
    const reviewerKey = draft.reviewer
    if (project.roles.removed.has(reviewerKey))
      return Result.fail(refuse('InvalidInput', Rationale.make('A removed role takes no new task as reviewer.')))
    const reviewer = roleOf(project.roles, reviewerKey)
    const reviewerResponsibility = reviewer && responsibilityOf(project, reviewer.key, history.guidance)
    if (!reviewer || !reviewerResponsibility) return wrongActor()
    if (!staffOf(project, reviewerKey, history.guidance))
      return Result.fail(refuse('InvalidInput', Rationale.make('A staffing plan must cover the task’s roles before work is sent.')))
    if ((adoptedIn(history, 'Role', Name.make(String(reviewer.key))) ?? 0) > read) return stale()
    if (edge(taskLine, 'null', event.move, phase._tag) !== 'Allowed') return wrongMove()
    const task = {
      ...draft, work, phase, key, responsibility, reviewerResponsibility,
      questions: new Map(), retryCount: RetryCount.make(0), automaticRetry: { _tag: 'Available' as const }, changedIn: number,
    } as Task
    // A root run names its previous run in its run basis; a part has no run and no basis.
    // The basis must already be a current Done run when this task is opened.
    const basis = taskBasisRun(project, task)
    if (basis._tag === 'Unavailable')
      return Result.fail(refuse('InvalidInput', Rationale.make(
        basis.why + ' Send this run against a current Done basis run.')))
    const checked = partition ? validatePartition(project, task, partition, read, 'open', history.guidance,
      (key) => adoptedIn(history, 'Role', Name.make(String(key)))) : Result.succeed(undefined)
    return Result.map(checked, (result) => {
      const stored = (partition && work._tag === 'Parent'
        ? { ...task, work: {
          ...work, partition: partitionOf(changedPartition(result!)),
          previous: [...(result?.carried ?? []), ...work.previous.filter((key) =>
            !(result?.carried ?? []).includes(key))],
        } }
        : task) as Task
      return { ...project, tasks: new Map(project.tasks).set(key, stored) }
    })
  }
  const sent = { _tag: 'Leaf' } as const
  const sentPhase = { _tag: 'Sent', feedback: { _tag: 'None' }, previous: { _tag: 'None' },
    lastAttempt: { _tag: 'None' } } as const
  if (event.input._tag === 'Part') {
    if (actor._tag !== 'Human') return wrongActor()
    const parent = parentOf(project, key)
    if (parent?.phase._tag !== 'Split' || parent.work._tag !== 'Parent' || parent.changedIn > read || taskMembership(project, parent) !== 'Current') return wrongMove()
    const part = parent.work.partition.parts.find(({ task }) => task === key)
    if (!part || !Schema.toEquivalence(Part)(part, partOf(event.input))) return wrongMove()
    return save(childDraft(parent, event.input), sent, sentPhase)
  }
  const resolve = (draft: Omit<typeof event.input, '_tag'>): Result.Result<Pick<Task, 'name' | 'summary' | 'brief' | 'stage' | 'reviewer' | 'direction' | 'labels' | 'artifact' | 'run'>, Refusal> => {
    const pinned = draft.direction
    const value = guidanceValue(history.guidance, pinned)
    if (!value || value._tag !== 'Direction') return Result.fail(refuse('Stale', Rationale.make(
      'That direction version is not in the shared guidance store.')))
    const direction = { number: pinned.number, value }
    if (!acceptedDirection(project, direction, history.guidance)) return Result.fail(refuse('Stale', Rationale.make(
      'That direction version is not the project’s current pick.')))
    return Result.succeed({ ...draft, direction })
  }
  if (event.input._tag === 'Partition') {
    if (actor._tag !== 'Human') return wrongActor()
    const { _tag, partition, ...draft } = event.input
    return Result.flatMap(resolve(draft), (checked) => save(checked,
      { _tag: 'Parent', partition, previous: [], acceptedIn: number },
      { _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' } }, partition))
  }
  if (actor._tag !== 'Session' || actor.key !== boundHostSession(project, history.guidance)?.key) return retired()
  const { _tag, ...draft } = event.input
  return Result.flatMap(resolve(draft), (checked) => save(checked, sent, sentPhase))
}

const applySessionMove = (project: Project, event: SessionEvent, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>): Result.Result<Project, Refusal> => {
  const { key, number, read, actor } = event
  if (actor._tag !== 'Human') return wrongActor()
  const sessions = new Map(project.sessions)
  if (event.from === null) {
    const { staff, staffedIn } = event.input
    if (read < staffedIn || sessions.has(key)) return stale()
    return Result.map(sessionMayStart(project, staff, staffedIn, guidance), () => {
      sessions.set(key, { _tag: 'Starting', key, staff, staffedIn, startedIn: number, changedIn: number })
      return { ...project, sessions }
    })
  }
  const previous = sessions.get(key)
  if (!previous) return retired()
  if (read < previous.changedIn) return stale()
  if (previous._tag !== event.from) return wrongMove()
  if (event.from === 'Starting') {
    if (previous._tag !== 'Starting') return wrongMove()
    const { key, staff, staffedIn, startedIn } = previous
    if (event.move === 'cancel') {
      sessions.set(key, { _tag: 'Ended', key, staff, staffedIn, startedIn, changedIn: number, usage: { _tag: 'NotReported' } })
      return Result.succeed({ ...project, sessions })
    }
    const activation = project.phase
    const host = staffOf(project, hostRole(project).key, guidance)
    if (activation._tag === 'RollingBack' && host?.key === staff) return wrongMove()
    const live: LiveSession = { _tag: 'Live', key, staff, staffedIn, startedIn: number, changedIn: number, address: event.input.address }
    sessions.set(key, live)
    if (activation._tag === 'Started' && host?.key === staff &&
        startedIn < activation.startedIn) return wrongMove()
    return Result.succeed({ ...project, sessions })
  }
  if (event.move === 'check') {
    if (edge(sessionLine, previous._tag, 'check', previous._tag) !== 'Allowed') return wrongMove()
    // A check is a fact derived from the session's events; it never moves the session.
    sessions.set(key, { ...previous, changedIn: number })
    return Result.succeed({ ...project, sessions })
  }
  if (event.move === 'report') {
    if (previous._tag !== 'Paused' && previous._tag !== 'Ended') return wrongMove()
    if (edge(sessionLine, previous._tag, 'report', previous._tag) !== 'Allowed') return wrongMove()
    sessions.set(key, { ...previous, changedIn: number, usage: event.input.usage })
    return Result.succeed({ ...project, sessions })
  }
  const observation = event.input.observed
  if (edge(sessionLine, previous._tag, event.move, observation._tag) !== 'Allowed' ||
      (previous._tag !== 'Live' && previous._tag !== 'Paused')) return wrongMove()
  const { staff, staffedIn, startedIn } = previous
  const address = previous.address
  if (observation._tag === 'Live')
    sessions.set(key, { _tag: 'Live', key, staff, staffedIn, startedIn, changedIn: number, address })
  else if (observation._tag === 'Paused')
    sessions.set(key, { _tag: 'Paused', key, staff, staffedIn, startedIn, changedIn: number, address, usage: observation.usage })
  else
    sessions.set(key, { _tag: 'Ended', key, staff, staffedIn, startedIn, changedIn: number, usage: observation.usage })
  return Result.succeed({ ...project, sessions })
}

const applyQuestionMove = (
  project: Project, event: QuestionEvent, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Result.Result<Project, Refusal> => {
  const { owner, key, number, read } = event
  const actor = actorFor(project, event.actor)
  if (!actor) return retired()
  const move = (questions: Project['questions'], gone: boolean) => {
    const existing = questions.get(key)
    const store = (question: Question) => Result.succeed(new Map(questions).set(key, question))
    if (event.from === null) {
      if (existing) return stale()
      const { to: recipient, text, expects } = event.input
      if (recipient._tag === 'Staff' && !staffByKey(project, recipient.key, guidance)) return wrongActor()
      const question = { key, from: actor, to: recipient, text, state: { _tag: 'Open' }, changedIn: number } as const
      switch (expects._tag) {
        case 'ShortAnswer': return store({ ...question, expects })
        case 'Markdown': return store({ ...question, expects })
        case 'OneChoice': return store({ ...question, expects })
        case 'ManyChoices': return store({ ...question, expects })
        case 'Matrix': return store({ ...question, expects })
      }
    }
    if (!existing) return wrongMove()
    if (event.move === 'drop') {
      // The engine appends the drop with its task's replacement or drop; a live question stays open.
      if (!gone) return wrongMove()
      if (existing.changedIn > read) return stale()
      if (edge(questionLine, existing.state._tag, 'drop', 'Dropped') !== 'Allowed') return wrongMove()
      return store({ ...existing, state: { _tag: 'Dropped', why: event.input.why }, changedIn: number })
    }
    if (!sameActor(existing.to, actor)) return wrongActor()
    if (existing.changedIn > read) return stale()
    if (edge(questionLine, existing.state._tag, event.move, 'Answered') !== 'Allowed') return wrongMove()
    const { answer } = event.input
    const { expects } = existing
    if (!answerFor(expects, answer))
      return Result.fail(refuse('InvalidInput', Rationale.make('The answer does not match what the question expects.')))
    const question = { ...existing, changedIn: number }
    const state = { _tag: 'Answered', by: actor } as const
    switch (expects._tag) {
      case 'ShortAnswer':
        if (answer._tag === 'ShortAnswer') return store({ ...question, expects, state: { ...state, answer: { text: answer.text } } })
        break
      case 'Markdown':
        if (answer._tag === 'Markdown') return store({ ...question, expects, state: { ...state, answer: { text: answer.text } } })
        break
      case 'OneChoice':
        if (answer._tag === 'OneChoice') return store({ ...question, expects, state: { ...state, answer: { picked: answer.picked } } })
        break
      case 'ManyChoices':
        if (answer._tag === 'ManyChoices') return store({ ...question, expects, state: { ...state, answer: { picked: answer.picked } } })
        break
      case 'Matrix':
        if (answer._tag === 'Matrix') return store({ ...question, expects, state: { ...state, answer: { cells: answer.cells } } })
        break
    }
    return Result.fail(refuse('InvalidInput', Rationale.make('The answer kind does not match.')))
  }
  switch (owner._tag) {
    case 'Project':
      return Result.map(move(project.questions, false), (questions) => ({ ...project, questions }))
    case 'Task': {
      const task = project.tasks.get(owner.key)
      if (!task) return wrongMove()
      const retirement = questionRetirement(project, task)
      if (event.from === null) {
        if (retirement) return wrongMove()
        if (task.changedIn > read) return stale()
      }
      return Result.map(move(task.questions, retirement !== undefined), (questions) => ({
        ...project, tasks: new Map(project.tasks).set(owner.key, { ...task, questions }),
      }))
    }
    case 'Proposal': {
      const proposal = project.proposals.get(owner.key)
      if (!proposal || proposal.subject.value._tag !== 'Staffing') return wrongMove()
      if (event.from === null) {
        if (actor._tag !== 'Staff' || actor.key !== staffOf(project, hostRole(project).key, guidance)?.key || event.input.to._tag !== 'Human')
          return wrongActor()
        if (proposal.phase._tag !== 'Drafting' || proposal.changedIn > read ||
            [...proposal.questions.values()].some((question) => currentQuestion(proposal, question))) return stale()
      } else {
        const existing = proposal.questions.get(key)
        if (existing && !currentQuestion(proposal, existing)) return stale()
      }
      return Result.map(move(proposal.questions, false), (questions) => ({
        ...project, proposals: new Map(project.proposals).set(owner.key, { ...proposal, questions }),
      }))
    }
  }
}

// The relay runs the move's own guard against the acting read before it commits. The
// following move event checks it again as defense in depth.
const precheckActMove = (
  project: Project, event: StoredEvent, history: History,
): Result.Result<Project, Refusal> => {
  if (event.line !== 'Act') return Result.succeed(project)
  const act = project.acts.get(event.key)
  if (!act) return Result.succeed(project)
  // Every relayed move is applied at once, so its guard runs against the host's read.
  if (act.phase._tag !== 'Applied') return Result.succeed(project)
  // The move and every companion it opens in this batch are checked in order; a Settings
  // act opens its draft and accepts it as two events.
  let current: Project = { ...project, read: ReadPosition.make(event.number) }
  let read = event.read
  let stepHistory = history
  for (const move of relayedMoves(current, act.move)) {
    const number = EventNumber.make(Number(readPosition(current)) + 1)
    const entry: StoredEvent = { ...move, number, actor: { _tag: 'Human' }, read, at: event.at }
    stepHistory = historyBeforeEvent(stepHistory, entry)
    const applied = applyStoredEvent(current, entry, stepHistory)
    if (Result.isFailure(applied)) return Result.fail(applied.failure)
    current = applied.success
    stepHistory = historyAfterEvent(stepHistory, entry, current)
    read = current.read
  }
  return Result.succeed(project)
}

const applyStoredEvent = (
  state: Projection, event: StoredEvent, history: History, dispatch?: Of<typeof EventNumber>,
): Result.Result<Project, Refusal> => {
  if (!Schema.is(StoredEvent)(event) || event.number !== readPosition(state) + 1) {
    return Result.fail(refuse('InvalidInput', Rationale.make('Apply stored events once and in journal order.')))
  }
  if (event.actor._tag === 'Session') {
    const session = state && liveSession(state, event.actor.key)
    if (!session) return retired()
    if (session.changedIn > event.read)
      return Result.fail(refuse('Stale', Rationale.make('The session changed. Run work wait before trying again.')))
  }
  if (state) rememberProjectGuidance(state,
    history.guidance.size > 0 ? history.guidance : guidanceOfProject(state),
    history.appliedIn.size > 0 ? history.appliedIn : appliedInOfProject(state))
  const updated = event.line === 'Project' ? applyProjectMove(state, event, history) : ((): Result.Result<Project, Refusal> => {
    if (!state) return wrongMove()
    if (event.line === 'Session') return applySessionMove(state, event, history.guidance)
    if (event.line === 'Act') return applyActMove(state, event, history.guidance)
    if (event.line === 'Proposal') return applyProposalMove(state, event, history)
    if (event.line === 'Question') return applyQuestionMove(state, event, history.guidance)
    if (event.from === null) return openTask(state, event, history)
    const task = state.tasks.get(event.key)
    if (!task) return wrongMove()
    return Result.map(applyTaskMove(state, task, event, history, dispatch), (changed) => {
      const tasks = new Map(state.tasks)
      tasks.set(changed.key, changed)
      return { ...state, tasks }
    })
  })()
  return Result.flatMap(updated, (project) => {
    const prechecked = precheckActMove(project, event, history)
    if (Result.isFailure(prechecked)) return prechecked
    if (lineChange(state, project, event) !== 'Allowed')
      return Result.fail(refuse('WrongMove', Rationale.make('An event must change only its line along a declared edge.')))
    const next = { ...project, read: ReadPosition.make(event.number) }
    const prior = state ?? project
    const guidance = history.guidance.size > 0 ? history.guidance : guidanceOfProject(prior)
    const appliedIn = history.appliedIn.size > 0 ? history.appliedIn : appliedInOfProject(prior)
    return Result.succeed(event.line === 'Project'
      ? projectWithGuidance(next, guidance, appliedIn)
      : rememberProjectGuidance(next, guidance, appliedIn))
  })
}

export const applyEvent = (
  state: Projection, event: StoredEvent, history: History = noHistory,
  dispatch?: Of<typeof EventNumber>,
): Result.Result<Project, Refusal> => applyStoredEvent(state, event, history, dispatch)

// A Done result is a record held by value. The history hands out frozen copies so a
// reader cannot change the same suffix by mutating a result it was given.
const immutable = <T>(value: T): T => {
  if (Array.isArray(value)) return Object.freeze(value.map(immutable)) as T
  if (value !== null && typeof value === 'object') {
    const copy: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) copy[key] = immutable(child)
    return Object.freeze(copy) as T
  }
  return value
}

const completedIn = (
  project: Project, event: StoredEvent,
): ReadonlyMap<Of<typeof EventNumber>, Completed> | undefined => {
  if (event.line !== 'Task') return undefined
  const task = project.tasks.get(event.key)
  if (task?.phase._tag !== 'Done') return undefined
  const { result, outcomes, accepted } = task.phase
  return new Map([[event.number, immutable<Completed>({
    task: task.key, result: { result, outcomes, accepted },
  })]])
}

// A batch fold after its initiating event keeps the Done that event may have recorded and
// the run meter the same event moved. The meter rides the journal's own event order, so a
// reopened page derives the same baseline and added budget as the live fold.
export const withCompletion = (history: History, project: Project, event: StoredEvent): History => {
  const completed = completedIn(project, event)
  const meter = meterEvent(project, history, event)
  if (!completed && meter === undefined) return history
  return {
    completed: completed ? new Map([...history.completed, ...completed]) : history.completed,
    meter: meter ?? history.meter,
    guidance: history.guidance,
    versions: history.versions,
    appliedIn: history.appliedIn,
    snapshot: history.snapshot,
  }
}

const sameStoredEvent = Schema.toEquivalence(StoredEvent)

const taskKeyOf = (event: StoredEvent): Of<typeof TaskKey> | undefined =>
  event.line === 'Task' ? event.key : undefined

// A report carries each member's findings. A recheck return is a different act on the same edge.
const isReport = (event: StoredEvent): boolean =>
  event.line === 'Task' && event.from === 'Reviewing' && 'findings' in event.input

export type Folded = Readonly<{ state: Projection; history: History }>

// The fold is the only producer of the history it resolves against. A reopened page
// extends the result of its own journal fold, so no caller can hand a suffix a map of
// Done results that the fold did not derive from the events it has seen.
const foldedFrom = new WeakMap<Folded, History>()
// A continuation also keeps the group heads the fold derived from the journal it saw.
const headsFrom = new WeakMap<Folded, ReadonlyMap<string, Of<typeof TaskKey>>>()

const sealed = (state: Projection, history: History, heads: ReadonlyMap<string, Of<typeof TaskKey>>): Folded => {
  // The published history gets its own completed map, so a reader cannot change the suffix
  // the fold continues from; the meter and guidance entries stay the immutable fold values.
  const folded = { state, history: { ...history, completed: new Map(history.completed) } }
  foldedFrom.set(folded, history)
  headsFrom.set(folded, new Map(heads))
  return folded
}

// A hosted dispatch is one atomic batch: the head opens every waiting member of its
// guidance group in the same append, under one group token. The cohort comes from the
// state before the head's own assign, never from the state the assign leaves behind.
const dispatchCohort = (
  before: Projection, event: StoredEvent, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Readonly<{ token: Of<typeof EventNumber>; members: readonly Of<typeof TaskKey>[] }> | undefined => {
  if (!before || event.line !== 'Task' || event.from !== 'Reviewing' || event.move !== 'assign') return undefined
  const task = before.tasks.get(event.key)
  if (!task || staffOf(before, taskReviewer(task), guidance)?.subagents._tag !== 'None') return undefined
  const [group] = hostTaskGroups(before)
  if (!group || group.head.key !== event.key || group.members.length < 2 ||
      nextHostReview(before)?.key !== event.key) return undefined
  return { token: group.position, members: group.members.map(({ key }) => key) }
}

// The head of each running review group is the first member its dispatch assigned, kept
// as the journal's own fact so a stop can tell the head from a later member without a
// stored per-member entry.

export const historyBeforeEvent = (history: History, event: StoredEvent): History => {
  if (event.line !== 'Project') return history
  if (event.from === null && event.move === 'open') {
    if (event.input.phase === 'Started') return history
    let next = history
    for (const role of [event.input.roles.host, event.input.roles.pipeline, ...event.input.roles.work.values()]) {
      const name = Name.make(String(role.key))
      next = withAppliedVersion(next, { kind: 'Role', name, number: VersionNumber.make(1) })
    }
    return withAppliedVersion(next, { kind: 'Staffing', name: Name.make('staffing'), number: VersionNumber.make(1) })
  }
  if (event.move === 'apply' && event.input._tag === 'Version') {
    const version = event.input.version
    return 'kind' in version ? withAppliedVersion(history, version) : history
  }
  return history
}

export const historyAfterEvent = (history: History, event: StoredEvent, project: Project): History => {
  if (event.line === 'Project' && event.from === null && event.move === 'open') {
    if (event.input.phase === 'Started') return history
    let next = history
    for (const role of [event.input.roles.host, event.input.roles.pipeline, ...event.input.roles.work.values()])
      next = withAppliedVersion(next, { kind: 'Role', name: Name.make(String(role.key)), number: VersionNumber.make(1) }, undefined, event.number)
    return withAppliedVersion(next, { kind: 'Staffing', name: Name.make('staffing'), number: VersionNumber.make(1) }, undefined, event.number)
  }
  if (event.line === 'Project' && event.move === 'apply' && event.input._tag === 'Version') {
    const version = event.input.version
    if (!('kind' in version)) return history
    return withAppliedVersion(history, version, undefined, event.number)
  }
  if (event.line !== 'Proposal') return history
  const proposal = project.proposals.get(event.key)
  if (proposal?.phase._tag !== 'Accepted' || proposal.phase.acceptedIn !== event.number) return history
  const item = proposalItem(proposal)
  const value = acceptedGuidanceValue(project, proposal)
  if (!item || !value) return history
  return withAppliedVersion(history, { ...item, number: proposal.phase.number }, value, event.number)
}

const foldJournal = (
  events: readonly StoredEvent[], before: Projection, prior: History, priorHeads: ReadonlyMap<string, Of<typeof TaskKey>>,
): Result.Result<Folded, Refusal> => {
  let state = before
  let history = prior
  let index = 0
  const heads = new Map(priorHeads)
  const groupKey = (actor: string, queuedIn: Of<typeof EventNumber>) => actor + '#' + queuedIn
  // A grouped report is one act. The cohort and its order come from the state before its
  // head's report; the remaining members' reports must follow in the same append, so a
  // journal cut inside a grouped report is refused.
  let reportQueue: readonly Of<typeof TaskKey>[] = []
  let reportActor: StoredEvent['actor'] | undefined
  let reportRead: Of<typeof ReadPosition> | undefined
  const expectReport = (event: StoredEvent): Result.Result<undefined, Refusal> => {
    const [next] = reportQueue
    if (next === undefined) return Result.succeed(undefined)
    if (!isReport(event) || event.line !== 'Task' || event.key !== next ||
        JSON.stringify(event.actor) !== JSON.stringify(reportActor) || event.read !== reportRead)
      return wrongMove()
    return Result.succeed(undefined)
  }
  const record = (event: StoredEvent) => {
    if (!state) return
    history = withCompletion(history, state, event)
    if (event.line !== 'Task' || event.from !== 'Reviewing' || event.move !== 'assign') return
    const phase = state.tasks.get(event.key)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') return
    const { actor, queuedIn } = phase.assignment
    const running = [...state.tasks.values()].filter((task) => {
      const other = task.phase
      return other._tag === 'Reviewing' && other.assignment._tag === 'Assigned' &&
        other.assignment.actor.key === actor.key && other.assignment.queuedIn === queuedIn
    })
    // The first assign of the group's current running is its head.
    if (running.length === 1) heads.set(groupKey(actor.key, queuedIn), event.key)
  }

  // Resolve the full return against the Done results before the first child moves.
  const returnsAfter = (event: StoredEvent): Result.Result<undefined, Refusal> => {
    if (!state) return wrongMove()
    const returning = returnedParts(state, history, event)
    if (Result.isFailure(returning)) return Result.fail(returning.failure)
    for (const partReturn of returning.success) {
      const following = events[++index]
      if (following?.line !== 'Task' || following.key !== partReturn.key ||
          following.from !== 'Done' || following.move !== 'back' ||
          !Schema.toEquivalence(Schema.Unknown)(following.input, partReturn.reason)) return wrongMove()
      const beforeHistory = historyBeforeEvent(history, following)
      const returned = applyStoredEvent(state, following, beforeHistory)
      if (Result.isFailure(returned)) return Result.fail(returned.failure)
      state = returned.success
      history = historyAfterEvent(beforeHistory, following, state)
      record(following)
    }
    return Result.succeed(undefined)
  }
  while (index < events.length) {
    const event = events[index]!
    const expected = expectReport(event)
    if (Result.isFailure(expected)) return Result.fail(expected.failure)
    if (companionKind(event) === 'Required') return wrongMove()
    // A group's head is applied with its cohort token; the remaining members must follow
    // immediately, so a journal cut inside the dispatch is refused here.
    const cohort = dispatchCohort(state, event, history.guidance)
    const eventKey = taskKeyOf(event)
    let report: readonly Task[] = []
    if (state && isReport(event) && event.line === 'Task') report = reviewCohort(state, event.key)
    if (report.length > 1 && report[0]!.key !== eventKey) return wrongMove()
    const phaseBefore = state && event.line === 'Task' && event.move === 'stopped'
      ? state.tasks.get(event.key)?.phase : undefined
    const beforeHistory = historyBeforeEvent(history, event)
    const moved = applyEvent(state, event, beforeHistory, cohort?.token)
    if (Result.isFailure(moved)) return Result.fail(moved.failure)
    state = moved.success
    history = state ? historyAfterEvent(beforeHistory, event, state) : beforeHistory
    record(event)
    if (report.length > 1) {
      reportQueue = report.slice(1).map(({ key }) => key)
      reportActor = event.actor
      reportRead = event.read
    } else if (reportQueue[0] === eventKey) {
      reportQueue = reportQueue.slice(1)
    }
    if (cohort) {
      for (const key of cohort.members.slice(1)) {
        const following = events[++index]
        if (!following || following.line !== 'Task' || following.key !== key ||
            following.from !== 'Reviewing' || following.move !== 'assign' ||
            JSON.stringify(following.input) !== JSON.stringify(event.input) ||
            JSON.stringify(following.actor) !== JSON.stringify(event.actor) ||
            following.read !== event.read) return wrongMove()
        const beforeHistory = historyBeforeEvent(history, following)
        const applied = applyStoredEvent(state, following, beforeHistory, cohort.token)
        if (Result.isFailure(applied)) return Result.fail(applied.failure)
        state = applied.success
        history = historyAfterEvent(beforeHistory, following, state)
        record(following)
      }
    }
    // Only the group head's stop ends the group's assignment; a later member stops alone.
    // The stop drops the head, so its identity is read from the requested work before the
    // event and from the dispatch heads the journal recorded.
    const beforeStop = phaseBefore
    const requestedHead = beforeStop?._tag === 'Requested' && beforeStop.work._tag === 'Review'
      ? heads.get(groupKey(beforeStop.work.assignment.actor.key, beforeStop.work.assignment.queuedIn))
      : undefined
    const stopped = state && event.line === 'Task' && event.move === 'stopped'
      ? state.tasks.get(event.key)?.phase : undefined
    const head = stopped?._tag === 'Reviewing' && stopped.assignment._tag === 'Assigned'
      ? heads.get(groupKey(stopped.assignment.actor.key, stopped.assignment.queuedIn)) : requestedHead
    // A required companion is checked in order. An act's move carries its own
    // consequences in the same batch, so the act maps the whole move chain.
    const consume = (move: MoveInput): Result.Result<StoredEvent, Refusal> => {
      if (!state) return wrongMove()
      const following = events[++index]
      if (!following || !Schema.is(StoredEvent)(following) || !sameStoredEvent(following, {
        ...move, number: following.number, at: following.at, actor: { _tag: 'Human' }, read: state.read,
      })) return wrongMove()
      const beforeHistory = historyBeforeEvent(history, following)
      const applied = applyEvent(state, following, beforeHistory)
      if (Result.isFailure(applied)) return Result.fail(applied.failure)
      state = applied.success
      history = historyAfterEvent(beforeHistory, following, state)
      record(following)
      // A companion can itself return parts, as a contract application does.
      const companionReturns = returnsAfter(following)
      return Result.isFailure(companionReturns) ? Result.fail(companionReturns.failure) : Result.succeed(following)
    }
    for (const move of requiredFollowing(event, state, history, head) ?? []) {
      const consumed = consume(move)
      if (Result.isFailure(consumed)) return Result.fail(consumed.failure)
      if (event.line !== 'Act') continue
      for (const moveCompanion of requiredFollowing(consumed.success, state, history) ?? []) {
        const inner = consume(moveCompanion)
        if (Result.isFailure(inner)) return Result.fail(inner.failure)
      }
    }
    const returning = returnsAfter(event)
    if (Result.isFailure(returning)) return Result.fail(returning.failure)
    index += 1
  }
  if (reportQueue.length) return wrongMove()
  return Result.succeed(sealed(state ? projectWithGuidance(state, history.guidance, history.appliedIn) : null, history, heads))
}

// One pass over the journal keeps its Done results as history.
export const foldWithHistory = (
  events: readonly StoredEvent[], before: Projection = null,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue> = noGuidance,
): Result.Result<Folded, Refusal> => {
  const snapshot = guidance.size === 0 && before ? guidanceOfProject(before) : guidance
  const appliedIn = before ? appliedInOfProject(before) : noHistory.appliedIn
  const base: History = { ...noHistory, versions: initialVersions(before), appliedIn, snapshot }
  return foldJournal(events, before, historyWithSnapshot(base, snapshot), new Map())
}

// Extend a fold with later journal events. Only a fold's own result carries the Done
// history the suffix resolves against; a supplied history map is refused.
export const continueFolded = (
  events: readonly StoredEvent[], before: Folded,
): Result.Result<Folded, Refusal> => {
  const history = foldedFrom.get(before)
  const heads = headsFrom.get(before)
  return history === undefined || heads === undefined
    ? Result.fail(refuse('InvalidInput', Rationale.make('Continue the fold from the journal result it built.')))
    : foldJournal(events, before.state, history, heads)
}

// Continue a fold with a newer shared-store snapshot. The page receives events and the
// store's current values together; the events alone cannot resolve a shared apply.
export const continueFoldedWithGuidance = (
  events: readonly StoredEvent[], before: Folded, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Result.Result<Folded, Refusal> => {
  const history = foldedFrom.get(before)
  const heads = headsFrom.get(before)
  if (history === undefined || heads === undefined)
    return Result.fail(refuse('InvalidInput', Rationale.make('Continue the fold from the journal result it built.')))
  const seeded: History = historyWithSnapshot(history, guidance)
  return foldJournal(events, before.state, seeded, heads)
}

export const fold = (
  events: readonly StoredEvent[], before: Projection = null,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue> = noGuidance,
): Result.Result<Projection, Refusal> =>
  Result.map(foldWithHistory(events, before, guidance), ({ state }) => state)

// History comes from the same journal the fold reads, so a replay or reload can keep
// every past Done result after the task has moved on.
export const historyOf = (events: readonly StoredEvent[], guidance: ReadonlyMap<Of<typeof Name>, ProposalValue> = noGuidance): Result.Result<History, Refusal> =>
  Result.map(foldWithHistory(events, null, guidance), ({ history }) => history)
