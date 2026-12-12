import { Result, Schema } from 'effect'
import { fixKind, staffForFix } from './raised.ts'
import { nextHostEntry } from './host-review.ts'
import { hostRole,
  ContractSubject, ContractValue, Direction, EventNumber, Name, ProjectProposal, type AcceptedContract, Proposal, ProposalKey, ProposalValue, Rationale, RoleKey, Standard, Version, acceptedContract, raisedReason, actorFor, basisMatches, currentQuestion, partitionBasis, pinnedValue, proposalItem, proposalVersion, quoteIn, RetryCount, VersionNumber, edge, liveSession, proposalLine, refuse, sameActor, settings, settingsOf, aiStaffOf, staffOf, subagentCapacity, taskDepth, taskStandards, versionKey,
  validateStaffing, reviewOutcome, ruleCoverage, proposalReviewRules, roleOf, admittedRole, roleKeyFor, activeWork, latestSession, pendingFix, pipelineStaff, staffOfSession, taskRules, proposalSubjectWithValue, proposalReviewText, type Of, type Task, type Project, type ProposalEvent, type Refusal,
  projectGuidance, projectPicks, withProjectMaps } from '../schema/project.ts'
import type { History } from './history.ts'

const wrongMove = () => Result.fail(refuse('WrongMove', Rationale.make('That move does not apply to the proposal’s phase.')))
const wrongActor = () => Result.fail(refuse('WrongActor', Rationale.make('Use the current proposer, owner or assigned reviewer.')))
const stale = () => Result.fail(refuse('Stale', Rationale.make('The proposal or its basis has changed.')))

// A guidance item named by a value, without its proposal key. Staffing and settings have
// their fixed item names; a Role is named by its proposal key and is handled where one exists.
const itemForValue = (value: ProposalValue): { readonly kind: Version['kind']; readonly name: Of<typeof Name> } | undefined => {
  switch (value._tag) {
    case 'Direction': return { kind: 'Direction', name: value.name }
    case 'Responsibility': return { kind: 'Responsibility', name: Name.make(String(value.role)) }
    case 'Staffing': return { kind: 'Staffing', name: Name.make('staffing') }
    case 'Settings': return { kind: 'Settings', name: Name.make('settings') }
    default: return undefined
  }
}

// The version this project follows for an item, or the one its own acceptance wrote.
const currentVersion = (project: Project, item: { readonly kind: Version['kind']; readonly name: Version['name'] }): Version | undefined =>
  projectPicks(project).get(versionKey(item))

const valueOfVersion = (project: Project, version: Version, fallback?: ProposalValue): ProposalValue | undefined => {
  // The journal's own accepted version is exact; the snapshot only names the latest value.
  for (const proposal of project.proposals.values()) {
    const ref = proposalVersion(proposal)
    if (ref && Schema.toEquivalence(Version)(ref, version)) return proposal.subject.value
  }
  return projectGuidance(project).get(versionKey(version)) ?? fallback
}

const effectiveVersion = (project: Project, value: ProposalValue): Version | undefined => {
  const item = itemForValue(value)
  return item ? currentVersion(project, item) : undefined
}

// A picked item's value comes from the shared snapshot; a proposal accepted in this journal
// still resolves its own value before the store has a row. A basis is current when the
// project follows exactly that item version.
const currentBasis = (project: Project, basis: Version): boolean => {
  const current = currentVersion(project, basis)
  if (current && !Schema.toEquivalence(Version)(current, basis)) return false
  // An accepted direction founded on this version superseded it, even when the next
  // direction carries a new name: that is the onboarding lineage the project records.
  return ![...project.proposals.values()].some((proposal) =>
    proposal.phase._tag === 'Accepted' && proposal.basis._tag === 'Version' &&
    Schema.toEquivalence(Version)(proposal.basis.version, basis))
}

// A Role proposal names its own role key. Refuse a collision at open/submit, not only at
// the owner's final acceptance, so a reviewed proposal cannot wait on an impossible key.
const roleCollision = (project: Project, key: Of<typeof ProposalKey>, value: ProposalValue) =>
  value._tag === 'Role' && project.roles.has(roleKeyFor(key))
    ? Rationale.make('Choose a proposal key whose role key is not already in the project.')
    : undefined

const latestDirectionVersion = (project: Project, previous: Version) => currentBasis(project, previous)

const sameSettings = Schema.toEquivalence(settings)

function validateValue(
  project: Project, value: Of<typeof ProjectProposal>, move: 'open' | 'submit' | 'accept',
): Result.Result<Of<typeof ProjectProposal>, Refusal>
function validateValue(
  project: Project, value: ContractValue, move: 'open' | 'submit' | 'accept',
): Result.Result<ContractValue, Refusal>
function validateValue(
  project: Project, value: ProposalValue, move: 'open' | 'submit' | 'accept',
): Result.Result<ProposalValue, Refusal>
function validateValue(
  project: Project, value: ProposalValue, move: 'open' | 'submit' | 'accept',
): Result.Result<ProposalValue, Refusal> {
  if (value._tag === 'Settings')
    return sameSettings(settingsOf(project), value)
      ? Result.fail(refuse('InvalidInput', Rationale.make('Change at least one setting.')))
      : Result.succeed(value)
  if (value._tag === 'Staffing') return Result.map(validateStaffing(project, value, move), (plan) => ({ ...plan, _tag: 'Staffing' }))
  if (value._tag === 'Responsibility') {
    const role = roleOf(project, value.role)
    return role ? Result.succeed(value) : wrongMove()
  }
  if (value._tag === 'Contract') return Result.succeed(value)
  if (value._tag === 'Role') return Result.succeed(value)
  if (value._tag === 'Pick') {
    const items = value.picked.map(versionKey)
    if (new Set(items).size !== items.length)
      return Result.fail(refuse('InvalidInput', Rationale.make('Pick each guidance item once.')))
    const unknown = value.picked.find((version) => projectGuidance(project).get(versionKey(version)) === undefined)
    return unknown === undefined ? Result.succeed(value)
      : Result.fail(refuse('Stale', Rationale.make(`The guidance item ${unknown.kind}/${unknown.name} is not in the shared store.`)))
  }
  const unknown = value.stages.flatMap(({ role, reviewer }) =>
    [role, reviewer.key])
    .find((key) => admittedRole(project, key) === undefined)
  return unknown === undefined ? Result.succeed(value)
    : Result.fail(refuse('InvalidInput', Rationale.make(`Name a role the project admits: ${unknown}.`)))
}

// The current accepted contract pin a writer bases a contract draft on.
const contractVersion = (project: Project, parent: Of<typeof ContractSubject>['parent']) =>
  acceptedContract(project, parent)

// Pin the partition in the contract draft, or refuse a draft whose intended basis
// no longer matches the parent’s current partition.
const pinContract = (
  project: Project, subject: Of<typeof ContractSubject>, value: ContractValue,
): Result.Result<ContractValue, Refusal> => {
  const parent = project.tasks.get(subject.parent)
  if (!parent || parent.work._tag !== 'Parent') return wrongMove()
  const pinned = pinnedValue(parent, value)
  return pinned ? Result.succeed(pinned) : stale()
}

const pinContractDraft = (
  project: Project, subject: Of<typeof ContractSubject>, previous: ContractValue, value: ContractValue,
): Result.Result<ContractValue, Refusal> => {
  const basis = previous.basis._tag === 'Present' ? previous.basis : undefined
  return pinContract(project, subject, value.basis._tag === 'Present' || !basis ? value : { ...value, basis })
}

const samePromises = (left: ContractValue, right: ContractValue) =>
  JSON.stringify(left.promises) === JSON.stringify(right.promises)

// A contract is written by the staff serving the parent's role, or by the pipeline
// when the parent is raised for ContractWrong.
const writesContract = (project: Project, parent: Task, actor: Of<typeof ProposalEvent>['actor']) => {
  const acting = actorFor(project, actor)
  if (acting?._tag !== 'Staff') return false
  if (pipelineStaff(project)?.key === acting.key && parent.phase._tag === 'Raised') return true
  return staffOf(project, parent.role)?.key === acting.key
}

const directionRef = (task: Task): Version =>
  ({ kind: 'Direction', name: task.direction.value.name, number: task.direction.number })

// The direction the project follows for the task's item, or the task's own pin when no
// newer shared version was picked.
const directionBasis = (project: Project, task: Task): Version => {
  const pinned = directionRef(task)
  return currentVersion(project, pinned) ?? pinned
}

const sameDirection = Schema.toEquivalence(Direction)
const sameStandard = Schema.toEquivalence(Standard)
const oneRule = (task: Task, before: Direction, after: Direction) => {
  if (sameDirection(before, after)) return false
  for (const [index, standard] of after.standards.entries()) {
    const prior = before.standards[index]
    if (!prior || prior.rules.length > standard.rules.length || standard.rules.length > prior.rules.length + 1) continue
    for (const [ruleIndex, rule] of standard.rules.entries()) {
      const rules = [...standard.rules]
      const unchanged = prior.rules.length === rules.length ? prior.rules.slice(ruleIndex, ruleIndex + 1) : []
      rules.splice(ruleIndex, 1, ...unchanged)
      const standards = [...after.standards]
      standards[index] = { ...standard, rules }
      if (sameDirection(before, { ...after, standards }) &&
          taskRules({ ...task, direction: { ...task.direction, value: { ...after, standards: [{ ...standard, rules: [rule] }] } } }).length)
        return true
    }
  }
  return false
}

const appliesToTask = (task: Task, after: Direction, standard: Of<typeof Standard>) =>
  taskStandards({ ...task, direction: { ...task.direction, value: after } })
    .some((candidate) => sameStandard(candidate, standard))

const changedStandards = (before: Direction, after: Direction) => after.standards.flatMap((standard, index) =>
  sameStandard(before.standards[index]!, standard) ? [] : [index])

const sameStandardShell = (before: Of<typeof Standard>, after: Of<typeof Standard>) =>
  before.name === after.name && JSON.stringify(before.scope) === JSON.stringify(after.scope)

// A segment parent changes one standard’s text or rules, keeping its name and scope.
const oneStandard = (task: Task, before: Direction, after: Direction) => {
  if (!sameDirection({ ...before, standards: [] }, { ...after, standards: [] })) return false
  if (after.standards.length !== before.standards.length) return false
  const changed = changedStandards(before, after)
  if (changed.length !== 1) return false
  const index = changed[0]!
  const prior = before.standards[index]!
  const next = after.standards[index]!
  return sameStandardShell(prior, next) && appliesToTask(task, after, next)
}

// The whole rewrites the direction text and may include its affected standard.
const oneDirection = (task: Task, before: Direction, after: Direction) => {
  if (!sameDirection({ ...before, text: after.text, standards: [] }, { ...after, standards: [] })) return false
  if (after.standards.length !== before.standards.length) return false
  const changed = changedStandards(before, after)
  if (changed.length > 1) return false
  if (changed.length === 0) return after.text !== before.text
  const index = changed[0]!
  const prior = before.standards[index]!
  const next = after.standards[index]!
  return sameStandardShell(prior, next) && appliesToTask(task, after, next)
}

const directionChange = (project: Project, task: Task, before: Direction, after: Direction) => {
  if (sameDirection(before, after)) return false
  const depth = taskDepth(project, task)
  if (task.work._tag === 'Leaf' || (depth !== 1 && depth !== 2)) return oneRule(task, before, after)
  return depth === 1 ? oneDirection(task, before, after) : oneStandard(task, before, after)
}

const basisValue = (project: Project, basis: Version, fallback?: ProposalValue): ProposalValue | undefined =>
  valueOfVersion(project, basis, fallback)

const validFix = (
  project: Project, task: Task, value: ProposalValue, basis: Version | AcceptedContract, move: 'submit' | 'accept',
): Result.Result<ProposalValue, Refusal> => {
  if (task.phase._tag !== 'Raised' || fixKind(task) !== value._tag) return wrongMove()
  const reference = 'kind' in basis ? basis : undefined
  if (value._tag === 'Direction') {
    const before = reference && basisValue(project, reference, task.direction.value)
    if (!reference || !before || before._tag !== 'Direction' || !latestDirectionVersion(project, reference)) return stale()
    if (!directionChange(project, task, before, value))
      return Result.fail(refuse('InvalidInput', Rationale.make(
        'A leaf changes one rule; a segment changes one standard’s text or rules; the whole rewrites the direction text and may include its affected standard.')))
  }
  if (value._tag === 'Staffing') {
    const before = reference && basisValue(project, reference)
    if (!reference || !before || before._tag !== 'Staffing' ||
        !Schema.toEquivalence(Version)(effectiveVersion(project, value) ?? reference, reference)) return stale()
    const staff = staffForFix(task, value)
    const prior = staffForFix(task, before)
    if (!staff || !prior || staff.model === prior.model)
      return Result.fail(refuse('InvalidInput', Rationale.make('Propose a stronger model for the role that performed the task.')))
    const session = latestSession(project, staff)
    if (move === 'accept' && session && session._tag !== 'Ended' && staffOfSession(project, session)?.model !== staff.model)
      return Result.fail(refuse('InvalidInput', Rationale.make('End the staff’s previous-model session before accepting the staffing fix.')))
  }
  if (value._tag === 'Contract') {
    if ('kind' in basis) return wrongMove()
    if (task.work._tag !== 'Parent') return wrongMove()
    if (acceptedContract(project, task.key)?.acceptedIn !== basis.acceptedIn) return stale()
    if (task.work.acceptedIn > basis.acceptedIn)
      return Result.fail(refuse('InvalidInput', Rationale.make('Split the parent again before fixing its contract.')))
    if (samePromises(basis.value, value))
      return Result.fail(refuse('InvalidInput', Rationale.make('Change the promises the contract makes.')))
  }
  return validateValue(project, value, move)
}

// An accepted proposal writes its item version into the project's picks. The picked value
// also projects onto the project's roles and staffing; the shared snapshot is the only source
// for a version this project did not itself accept.
const setPick = (picks: ReadonlyMap<Of<typeof Name>, Version>, version: Version): ReadonlyMap<Of<typeof Name>, Version> =>
  new Map(picks).set(versionKey(version), version)

const withMaps = (project: Project, picks: ReadonlyMap<Of<typeof Name>, Version>,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>): Project => withProjectMaps(project, picks, guidance)

const applyPickedValue = (project: Project, version: Version, value: ProposalValue): Project => {
  const picks = setPick(projectPicks(project), version)
  const maps = (next: Project) => withMaps(next, picks, projectGuidance(project))
  if (value._tag === 'Staffing') return maps({ ...project, staffing: value })
  if (value._tag === 'Role') {
    const key = RoleKey.make(String(version.name))
    const existing = project.roles.get(key)
    return maps({ ...project, roles: new Map(project.roles).set(key, {
      key, _tag: existing?._tag ?? 'Work', name: value.name,
      responsibility: { number: version.number, acceptedIn: project.changedIn,
        value: { summary: value.summary, introduction: value.introduction, duties: value.duties } },
    }) })
  }
  if (value._tag === 'Responsibility') {
    const role = project.roles.get(value.role)
    if (!role) return maps(project)
    return maps({ ...project, roles: new Map(project.roles).set(value.role, { ...role,
      responsibility: { number: version.number, acceptedIn: project.changedIn,
        value: { summary: value.summary, introduction: value.introduction, duties: value.duties } } }) })
  }
  return maps(project)
}

// The proposal's acceptance writes only picks. Roles, staffing and settings are projected by
// the following Project.apply, so the work journal records the change on the project line.
const withAcceptedPicks = (project: Project, proposal: Proposal): Project => {
  const ref = proposalVersion(proposal)
  if (ref) return withMaps(project, setPick(projectPicks(project), ref),
    new Map(projectGuidance(project)).set(versionKey(ref), proposal.subject.value))
  if (proposal.subject.value._tag !== 'Pick') return project
  let picks = projectPicks(project)
  for (const version of proposal.subject.value.picked) picks = setPick(picks, version)
  return withMaps(project, picks, projectGuidance(project))
}

export const applyProposalValue = (project: Project, proposal: Proposal): Project => {
  const ref = proposalVersion(proposal)
  if (!ref) return project
  const withValue = withMaps(project, projectPicks(project),
    new Map(projectGuidance(project)).set(versionKey(ref), proposal.subject.value))
  return applyPickedValue(withValue, ref, proposal.subject.value)
}

export const applySharedVersion = (
  project: Project, version: Version, read: Of<typeof EventNumber>,
): Result.Result<Project, Refusal> => {
  const value = projectGuidance(project).get(versionKey(version))
  if (!value) return Result.fail(refuse('Stale', Rationale.make('The shared guidance version is not in the store snapshot.')))
  if (value._tag === 'Contract' || value._tag === 'Pick')
    return Result.fail(refuse('InvalidInput', Rationale.make('Only a guidance item version can be applied.')))
  return Result.succeed({ ...applyPickedValue(project, version, value), changedIn: read })
}

export const applyProposalMove = (
  project: Project, event: ProposalEvent, _history?: History,
): Result.Result<Project, Refusal> => {
  const { key, actor, read, number } = event
  const stage = project.proposals.get(key)
  const session = actor._tag === 'Session' ? liveSession(project, actor.key) : undefined
  const acting = actorFor(project, actor)
  const store = (proposal: Proposal): Result.Result<Project, Refusal> => {
    const stored = { ...project, proposals: new Map(project.proposals).set(key, proposal) }
    return Result.succeed(proposal.phase._tag === 'Accepted' ? withAcceptedPicks(stored, proposal) : stored)
  }
  if (event.from === null) {
    if (stage) return stale()
    if (event.move === 'submit') {
      if (event.input.subject._tag === 'Contract') {
        const { subject, value } = event.input
        if (value._tag !== 'Contract') return wrongMove()
        const parent = project.tasks.get(subject.parent)
        if (!parent || parent.work._tag !== 'Parent') return wrongMove()
        if (!writesContract(project, parent, actor)) return wrongActor()
        if (!activeWork(project) || parent.phase._tag !== 'Raised' || parent.phase.fix._tag !== 'Assessed' ||
            pendingFix(project, parent.key)) return wrongMove()
        if (parent.changedIn > read || (session && session.startedIn > read)) return stale()
        const version = contractVersion(project, subject.parent)
        if (!version || version.acceptedIn > read) return stale()
        return Result.flatMap(validFix(project, parent, value, version, 'submit'), (checked) =>
          Result.flatMap(pinContract(project, subject, checked as ContractValue), (pinned) => {
            const stored = proposalSubjectWithValue(subject, pinned)
            return stored ? store({
              key, subject: stored, basis: { _tag: 'Present', version }, questions: new Map(),
              proposer: actor, retryCount: RetryCount.make(0),
              phase: { _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: number } }, changedIn: number,
            }) : wrongMove()
          }))
      }
      if (event.input.subject._tag !== 'Fix') return wrongMove()
      const { subject, value, risk } = event.input
      if (value._tag === 'Contract') return wrongMove()
      if (risk._tag === 'None')
        return Result.fail(refuse('InvalidInput', Rationale.make('Judge the guidance fix Direct or Risky when you submit it.')))
      if (!session || session.staff !== pipelineStaff(project)?.key) return wrongActor()
      const task = project.tasks.get(subject.task)
      if (!activeWork(project) || task?.phase._tag !== 'Raised' || task.phase.fix._tag !== 'Assessed' ||
          pendingFix(project, task.key)) return wrongMove()
      if (task.changedIn > read || (session && session.startedIn > read)) return stale()
      const version = value._tag === 'Direction' ? directionBasis(project, task) : effectiveVersion(project, value)
      if (!version || (projectPicks(project).get(versionKey(version)) === undefined && value._tag !== 'Direction')) return stale()
      return Result.flatMap(validFix(project, task, value, version, 'submit'), (checked) =>
        store({
          key, subject: { ...subject, value: checked as Of<typeof ProjectProposal>, risk }, basis: { _tag: 'Version', version }, questions: new Map(),
          proposer: actor, retryCount: RetryCount.make(0),
          phase: { _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: number } }, changedIn: number,
        }))
    }
    if (!acting || (event.input.value._tag === 'Responsibility' && actor._tag !== 'Human')) return wrongActor()
    if (event.input.subject._tag === 'Contract') {
      const { subject, value } = event.input
      if (value._tag !== 'Contract') return wrongMove()
      const previous = event.input.previous._tag === 'Present' ? event.input.previous.version : undefined
      const parent = project.tasks.get(subject.parent)
      if (!parent || parent.work._tag !== 'Parent' || parent.phase._tag !== 'Split') return wrongMove()
      if (!writesContract(project, parent, actor)) return wrongActor()
      if (parent.changedIn > read) return stale()
      const current = contractVersion(project, subject.parent)
      if (previous && (previous.value._tag !== 'Contract' || current?.acceptedIn !== previous.acceptedIn)) return stale()
      const collision = roleCollision(project, key, value)
      if (collision) return Result.fail(refuse('InvalidInput', collision))
      return Result.flatMap(validateValue(project, value, event.move), (checked) =>
        Result.flatMap(pinContract(project, subject, checked), (pinned) => {
          const version = previous ?? contractVersion(project, subject.parent)
          if (version && version.acceptedIn > read) return stale()
          const stored = proposalSubjectWithValue(subject, pinned)
          return stored ? store({
            key, subject: stored, basis: version ? { _tag: 'Present', version } : { _tag: 'None' },
            questions: new Map(), proposer: actor, retryCount: RetryCount.make(0),
            phase: { _tag: 'Drafting', feedback: { _tag: 'None' } }, changedIn: number,
          }) : wrongMove()
        }))
    }
    if (event.input.subject._tag !== 'Onboarding') return wrongMove()
    const { subject } = event.input
    const value = event.input.value
    if (value._tag === 'Contract') return wrongMove()
    const previous = event.input.previous._tag === 'Version' ? event.input.previous.version : undefined
    if (previous && (value._tag === 'Pick' ||
        !latestDirectionVersion(project, previous))) return stale()
    const collision = roleCollision(project, key, value)
    if (collision) return Result.fail(refuse('InvalidInput', collision))
    return Result.flatMap(validateValue(project, value, event.move), (checked) => {
      const version = previous ?? effectiveVersion(project, checked)
      if (value._tag === 'Pick' && version !== undefined) return stale()
      if (checked._tag === 'Contract') return wrongMove()
      const stored = proposalSubjectWithValue(subject, checked)
      return stored ? store({
        key, subject: stored, basis: version ? { _tag: 'Version', version } : { _tag: 'None' },
        questions: new Map(), proposer: actor, retryCount: RetryCount.make(0),
        phase: { _tag: 'Drafting', feedback: { _tag: 'None' } }, changedIn: number,
      }) : wrongMove()
    })
  }
  if (!stage) return wrongMove()
  if (stage.changedIn > read) return stale()
  const { phase } = stage
  if (phase._tag !== event.from) return wrongMove()
  const move = (phase: Proposal['phase'], fields: Partial<Pick<Proposal, 'subject' | 'basis' | 'retryCount'>> = {}) => {
    if (edge(proposalLine, event.from, event.move, phase._tag) !== 'Allowed') return wrongMove()
    const next = { ...stage, ...fields, phase, changedIn: number }
    return Schema.is(Proposal)(next) ? store(next) : wrongMove()
  }

  const task = stage.subject._tag === 'Fix' ? project.tasks.get(stage.subject.task) : undefined
  // The task whose work this review serves: the fixed task, or the contract's parent.
  // Only the release below uses it; the fix acceptance keeps its own task resolution.
  const reviewed = stage.subject._tag === 'Fix' ? project.tasks.get(stage.subject.task)
    : stage.subject._tag === 'Contract' ? project.tasks.get(stage.subject.parent) : undefined
  // A reviewed proposal is accepted by its review when the fix is Direct; a Risky fix waits
  // for the owner. Both paths share this acceptance and its apply companions.
  const acceptStage = (): Result.Result<Project, Refusal> => {
    const previous = stage.basis._tag === 'Version' ? stage.basis.version
      : stage.basis._tag === 'Present' ? stage.basis.version : undefined
    const value = stage.subject.value
    const item = value._tag === 'Contract' || value._tag === 'Pick' ? undefined : proposalItem(stage)
    const basisRef = stage.basis._tag === 'Version' ? stage.basis.version : undefined
    const startsItem = item !== undefined && basisRef !== undefined &&
      (basisRef.kind !== item.kind || basisRef.name !== item.name)
    if (value._tag === 'Pick') {
      if (stage.basis._tag !== 'None') return stale()
    } else if (value._tag === 'Contract') {
      if (stage.basis._tag === 'Present' && stage.subject._tag === 'Contract' &&
          acceptedContract(project, stage.subject.parent)?.acceptedIn !== stage.basis.version.acceptedIn) return stale()
    } else {
      if (!item) return wrongMove()
      if (basisRef && !latestDirectionVersion(project, basisRef)) return stale()
      const current = currentVersion(project, item)
      // The action layer appends the new store version before this fold, so the snapshot
      // holds it already; a gap is a proposal with no current pick. A direction founded on
      // another direction starts a new item at version one.
      if (basisRef && !startsItem ? (!current || !Schema.toEquivalence(Version)(current, basisRef))
        : current !== undefined) return stale()
    }
    const versionNumber = startsItem ? 1 : (previous?.number ?? 0) + 1
    if (!Schema.is(VersionNumber)(versionNumber)) return wrongMove()
    if (task && (task.phase._tag !== 'Raised' || task.phase.fix._tag !== 'Assessed' || pendingFix(project, task.key)?.key !== key))
      return wrongMove()
    if (task && task.changedIn > read) return stale()
    if (value._tag === 'Contract') {
      const basis = stage.basis._tag === 'Present' ? stage.basis.version : undefined
      const accepted = task && basis ? validFix(project, task, value, basis, 'accept')
        : validateValue(project, value, 'accept')
      return Result.flatMap(accepted, () =>
        move({ _tag: 'Accepted', number: versionNumber, acceptedIn: number }))
    }
    const basis = stage.basis._tag === 'Version' ? stage.basis.version : undefined
    const accepted = task && basis ? validFix(project, task, value, basis, 'accept')
      : validateValue(project, value, 'accept')
    return Result.flatMap(accepted, () =>
      move({ _tag: 'Accepted', number: versionNumber, acceptedIn: number }))
  }
  if (event.move === 'remove') {
    if (stage.subject._tag === 'Fix' || stage.subject._tag === 'Contract') {
      const linked = project.tasks.get(stage.subject._tag === 'Fix' ? stage.subject.task : stage.subject.parent)
      const terminal = linked !== undefined && (linked.phase._tag === 'Dropped' ||
        (linked.phase._tag === 'Done' && (stage.subject._tag === 'Contract' || linked.phase.accepted._tag === 'Owner')))
      // A fix whose task left Raised/Assessed is obsolete and may be removed at any read.
      const obsolete = stage.subject._tag === 'Fix' && linked !== undefined &&
        (linked.phase._tag !== 'Raised' || linked.phase.fix._tag !== 'Assessed')
      if (actor._tag !== 'Human' || !linked || (!terminal && !obsolete && linked.changedIn !== Number(read)))
        return wrongActor()
      if (terminal || obsolete ||
          (linked.phase._tag === 'Raised' && linked.phase.fix._tag === 'Assessed' && phase._tag === 'Drafting'))
        return move({ _tag: 'Removed' })
      return wrongMove()
    }
    return (event.from === 'Drafting' || event.from === 'WaitingForOwner') &&
      actor._tag === 'Human' && stage.subject._tag === 'Onboarding'
      ? move({ _tag: 'Removed' }) : wrongMove()
  }
  if (event.from === 'Drafting') {
    const proposer = actorFor(project, stage.proposer)
    if (stage.subject._tag === 'Fix') {
      if (!session || session.staff !== pipelineStaff(project)?.key || session.startedIn > read) return wrongActor()
      if (task?.phase._tag !== 'Raised' || task.phase.fix._tag !== 'Assessed' || pendingFix(project, task.key)?.key !== key) return wrongMove()
      if (task.changedIn > read || (phase._tag === 'Drafting' && phase.feedback._tag === 'Owner' && task.changedIn <= stage.changedIn))
        return stale()
    } else if (!acting || !proposer || !sameActor(proposer, acting)) return wrongActor()
    for (const question of stage.questions.values()) {
      if (currentQuestion(stage, question) &&
          (question.state._tag !== 'Answered' || question.changedIn > read)) return stale()
    }
    if (stage.subject._tag === 'Contract') {
      const { value } = event.input
      if (value._tag !== 'Contract') return wrongMove()
      const subject = stage.subject
      const parent = project.tasks.get(subject.parent)
      if (!parent || parent.work._tag !== 'Parent') return wrongMove()
      if (!writesContract(project, parent, actor)) return wrongActor()
      if (parent.changedIn > read) return stale()
      const version = contractVersion(project, subject.parent)
      const basis = stage.basis._tag === 'Present' ? stage.basis.version : undefined
      if ((basis?.acceptedIn) !== version?.acceptedIn || (version && version.acceptedIn > read) ||
          parent.work.acceptedIn > stage.changedIn) return stale()
      return Result.flatMap(pinContractDraft(project, subject, subject.value, value), (pinned) => {
        if (parent.phase._tag === 'Raised') {
          if (!version || parent.phase._tag !== 'Raised' || raisedReason(parent.phase) !== 'ContractWrong' || pendingFix(project, parent.key)?.key !== key)
            return wrongMove()
          return Result.flatMap(validFix(project, parent, pinned, version, 'submit'), (checked) =>
            move({ _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: number } },
              { subject: { ...subject, value: checked as ContractValue }, basis: { _tag: 'Present', version } }))
        }
        if (parent.phase._tag !== 'Split') return wrongMove()
        return move({ _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: number } },
          version ? { subject: { ...subject, value: pinned }, basis: { _tag: 'Present', version } }
            : { subject: { ...subject, value: pinned } })
      })
    }
    const value = event.input.value
    const subject = stage.subject
    if (value._tag === 'Contract' || subject.value._tag !== value._tag ||
        (subject.value._tag === 'Responsibility' &&
          (value._tag !== 'Responsibility' || subject.value.role !== value.role))) return wrongMove()
    const risk = event.input.risk
    if (subject._tag === 'Fix') {
      if (!task) return wrongMove()
      if (risk._tag === 'None')
        return Result.fail(refuse('InvalidInput', Rationale.make('Judge the guidance fix Direct or Risky when you submit it.')))
      // The risk may only go up: a Risky fix, or one the owner returned, stays Risky.
      if (risk._tag === 'Direct' &&
          (subject.risk._tag === 'Risky' || (phase._tag === 'Drafting' && phase.feedback._tag === 'Owner')))
        return Result.fail(refuse('InvalidInput', Rationale.make(
          'This fix was Risky or the owner sent it back; resubmit it as Risky.')))
      const version = value._tag === 'Direction' ? directionBasis(project, task) : effectiveVersion(project, value)
      if (!version || (projectPicks(project).get(versionKey(version)) === undefined && value._tag !== 'Direction')) return stale()
      return Result.flatMap(validFix(project, task, value, version, 'submit'), (checked) =>
        move({ _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: number } }, {
          subject: { ...subject, value: checked as Of<typeof ProjectProposal>, risk }, basis: { _tag: 'Version', version },
        }))
    }
    if (risk._tag !== 'None') return wrongMove()
    const collision = roleCollision(project, key, value)
    if (collision) return Result.fail(refuse('InvalidInput', collision))
    // A Settings draft carries a complete value. Submitting it again re-bases it on the current
    // accepted settings, so an edited draft still applies after another version was accepted; an
    // equal value is still refused below. Other drafts keep the basis they were opened with.
    const settingsBasis = value._tag === 'Settings' ? effectiveVersion(project, value) : undefined
    // Onboarding drafts go straight to the owner: the host and the owner settle the whole set
    // at activation, so no fresh reviewer serves them. Any other draft keeps its review.
    const submitted = project.phase._tag === 'Onboarding'
      ? { _tag: 'WaitingForOwner' as const, queuedIn: number, review: { _tag: 'None' as const } }
      : { _tag: 'Reviewing' as const, assignment: { _tag: 'Waiting' as const, queuedIn: number } }
    return Result.flatMap(validateValue(project, value, event.move), (checked) => {
      if (checked._tag === 'Contract') return wrongMove()
      return move(submitted,
        value._tag === 'Settings'
          ? { subject: { ...subject, value: checked },
              basis: settingsBasis ? { _tag: 'Version', version: settingsBasis } : { _tag: 'None' } }
          : { subject: { ...subject, value: checked } })
    })
  }
  if (event.from === 'Reviewing' && phase._tag === 'Reviewing') {
    if (event.move === 'release') {
      if (actor._tag !== 'Human') return wrongActor()
      if (phase.assignment._tag !== 'Assigned') return wrongMove()
      if (event.input._tag === 'ReviewStopped') {
        if (!reviewed || phase.assignment.queuedIn !== event.input.queuedIn) return wrongMove()
      } else {
        const ended = project.sessions.get(event.input.session)
        if (phase.assignment.actor.key !== event.input.session || ended?._tag !== 'Ended') return wrongMove()
        if (ended.changedIn > read) return stale()
      }
      return move({ _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: phase.assignment.queuedIn } })
    }
    const reviewer = aiStaffOf(project, hostRole(project).key)
    if (!session || actor._tag !== 'Session' || !reviewer || reviewer.key !== session.staff)
      return Result.fail(refuse('RetiredSession', Rationale.make('Review from the assigned host’s live session.')))
    if (event.move === 'assign') {
      if (phase.assignment._tag !== 'Waiting') return wrongMove()
      if (!subagentCapacity(project, reviewer).freeSubagents)
        return Result.fail(refuse('NoCapacity', Rationale.make('The onboarding host has no free subagent slot.')))
      const head = nextHostEntry(project)
      if (head?._tag !== 'Proposal' || head.proposal.key !== key)
        return Result.fail(refuse('WrongMove', Rationale.make('Wait for review in the host queue. The host opens the review.')))
      return move({ _tag: 'Reviewing', assignment: { _tag: 'Assigned', actor, queuedIn: phase.assignment.queuedIn } })
    }
    const { queuedIn, facts } = event.input
    if (phase.assignment._tag !== 'Assigned' || phase.assignment.actor.key !== session.key || phase.assignment.queuedIn !== queuedIn)
      return Result.fail(refuse('RetiredSession', Rationale.make('Review from the proposal’s fresh child.')))
    const draft = proposalReviewText(stage.subject)
    if (ruleCoverage(proposalReviewRules(stage.subject.value._tag,
      stage.subject._tag === 'Fix' ? stage.subject.risk : undefined), facts.outcomes) !== 'Complete')
      return Result.fail(refuse('InvalidEvidence', Rationale.make('Supply one outcome per built-in rule for this proposal kind.')))
    if ([...facts.outcomes, ...facts.findings].some(({ evidence }) =>
        evidence.file !== 'proposal.json' || quoteIn(evidence, draft) !== 'Found'))
      return Result.fail(refuse('InvalidEvidence', Rationale.make('Cite the submitted draft in proposal.json for each outcome and finding.')))
    if (reviewOutcome(facts) === 'Holds') {
      if (event.move !== 'next') return wrongMove()
      if (stage.subject.value._tag === 'Contract') {
        if (stage.subject._tag !== 'Contract') return wrongMove()
        const parent = project.tasks.get(stage.subject.parent)
        if (!parent || parent.work._tag !== 'Parent') return wrongMove()
        if (parent.changedIn > read) return stale()
        if (parent.phase._tag !== 'Split' &&
            !(parent.phase._tag === 'Raised' && raisedReason(parent.phase) === 'ContractWrong')) return wrongMove()
        const previous = acceptedContract(project, parent.key)
        const basis = stage.basis._tag === 'Present' ? stage.basis.version : undefined
        if ((basis?.acceptedIn) !== previous?.acceptedIn || (previous && previous.acceptedIn > read)) return stale()
        if (parent.work.acceptedIn > stage.changedIn) return stale()
        const current = partitionBasis(parent)
        if (stage.subject.value.basis._tag !== 'Present' || current._tag !== 'Present' ||
            basisMatches(stage.subject.value.basis, current) !== 'Same') return stale()
        const versionNumber = (previous?.number ?? 0) + 1
        if (!Schema.is(VersionNumber)(versionNumber)) return wrongMove()
        return move({ _tag: 'Accepted', number: versionNumber, acceptedIn: number })
      }
      if (stage.subject._tag === 'Fix' && stage.subject.risk._tag === 'Direct') {
        const accepted = acceptStage()
        if (Result.isSuccess(accepted)) return accepted
        // A Direct fix whose acceptance is refused still needs an exit: the owner decides,
        // with the refusal's own reason on the proposal.
        return move({ _tag: 'WaitingForOwner', queuedIn,
          review: { _tag: 'Refused', why: Rationale.make('The Direct fix could not be accepted: ' + accepted.failure.why) } })
      }
      return move({ _tag: 'WaitingForOwner', queuedIn, review: { _tag: 'Reviewed', facts } })
    }
    if (event.move !== 'sendBack') return wrongMove()
    const retries = stage.retryCount + 1
    if (!Schema.is(RetryCount)(retries)) return wrongMove()
    return move({ _tag: 'Drafting', feedback: { _tag: 'Review', facts } }, { retryCount: retries })
  }
  if (event.from !== 'WaitingForOwner' || actor._tag !== 'Human') return wrongActor()
  if (event.move === 'sendBack') return move({ _tag: 'Drafting', feedback: { _tag: 'Owner', why: event.input.why } })
  if (event.move !== 'accept') return wrongMove()
  return acceptStage()
}
