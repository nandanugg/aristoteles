// Build a real Project/Task from the model's case facts. The fixture never reads the
// model's answers: it reads only the facts (phase, attempts, parent, order, prior, session,
// queue, capacity) and decodes the result through the domain schema. The base project is a
// real opened/activated one; the arbitrary attempt combinations are decoded through Task.
// The encoded journal shape is untyped here on purpose: it is a builder, and the decoded
// Project is asserted against the real schema.
import { expect } from 'bun:test'
import { Schema } from 'effect'
import type { Plain } from './itf.probe.ts'
import {
  Name, Project, Task, TaskKey, appliedInOfProject, guidanceKey, guidanceOfProject, latestGuidance, rememberProjectGuidance, roleProposal, staffing,
  type Of, type Project as ProjectType,
} from '../../../schema/project.ts'

export type Facts = {
  readonly phase: string
  readonly taskWork: string
  readonly membership: string
  readonly parent: string
  readonly attempt: number
  readonly own: Attempt
  readonly previous: Carried
  readonly observed: Carried
  readonly retained: Carried
  readonly found: boolean
  readonly cause: string
  readonly feedbackCarried: boolean
  readonly inherited: Attempt
  readonly outer: number
  readonly order: string
  readonly prior: string
  readonly contract: boolean
  readonly work: string
  readonly reason: string
  readonly fixPending: boolean
  readonly fixDue: boolean
  readonly fixGuidance: boolean
  readonly contractFixDue: boolean
  readonly ownerEligible: boolean
  readonly reviewWaiting: boolean
  readonly collected: boolean
  readonly nested: boolean
  readonly assigneeSession: string
  readonly reviewerSession: string
  readonly capacity: boolean
  readonly queue: boolean
  readonly senderHuman: boolean
  readonly senderLive: boolean
}
export type Attempt = 'NoAttempt' | { readonly tag: 'Attempted'; readonly value: number }
export type Carried = 'NoCarry' | { readonly tag: 'Carried'; readonly value: number }

const record = (value: Plain): Readonly<Record<string, Plain>> => {
  if (typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Map))
    return value as Readonly<Record<string, Plain>>
  throw new Error('Expected a record in the model facts')
}
const text = (value: Plain): string => {
  if (typeof value === 'string') return value
  throw new Error('Expected a tag')
}
const number = (value: Plain): number => {
  if (typeof value === 'number') return value
  throw new Error('Expected a number')
}
const attempt = (value: Plain): Attempt =>
  value === 'NoAttempt' ? 'NoAttempt' : { tag: 'Attempted', value: number(record(value).value!) }
const carried = (value: Plain): Carried =>
  value === 'NoCarry' ? 'NoCarry' : { tag: 'Carried', value: number(record(value).value!) }
const bool = (value: Plain): boolean => {
  if (typeof value === 'boolean') return value
  throw new Error('Expected a boolean')
}

export const decodeFacts = (value: Plain): Facts => {
  const facts = record(value)
  return {
    phase: text(facts.phase!), taskWork: text(facts.taskWork!), membership: text(facts.membership!),
    parent: text(facts.parent!), attempt: number(facts.attempt!), own: attempt(facts.own!),
    previous: carried(facts.previous!), observed: carried(facts.observed!),
    retained: carried(facts.retained!), found: bool(facts.found!), inherited: attempt(facts.inherited!),
    cause: text(facts.cause!),
    feedbackCarried: bool(facts.feedbackCarried!),
    outer: number(facts.outer!), order: text(facts.order!), prior: text(facts.prior!),
    contract: bool(facts.contract!), work: text(facts.work!), reason: text(facts.reason!),
    fixPending: bool(facts.fixPending!), fixDue: bool(facts.fixDue!),
    fixGuidance: bool(facts.fixGuidance!), contractFixDue: bool(facts.contractFixDue!),
    ownerEligible: bool(facts.ownerEligible!),
    reviewWaiting: bool(facts.reviewWaiting!),
    collected: bool(facts.collected!), nested: bool(facts.nested!),
    assigneeSession: text(facts.assigneeSession!), reviewerSession: text(facts.reviewerSession!),
    capacity: bool(facts.capacity!), queue: bool(facts.queue!),
    senderHuman: bool(facts.senderHuman!), senderLive: bool(facts.senderLive!),
  }
}

export const SUBJECT = 'task:subject'
export const PARENT = 'task:parent'
export const OUTER = 'task:outer'
export const BLOCKER = 'task:blocker'
export const AHEAD = 'task:ahead'
const LIVE = 'session:11111111111111111111111111111111'
const artifactQuote = {
  source: { _tag: 'None' }, observed: { _tag: 'Quote', file: 'output', lines: { first: 1, last: 1 }, text: '7' },
} as const

const reasonOf = (reason: string): string => {
  switch (reason) {
    case 'RTries': return 'Tries'
    case 'RMisses': return 'Misses'
    case 'RNoRule': return 'NoRule'
    case 'RTooBig': return 'TooBig'
    case 'RWrongTask': return 'WrongTask'
    case 'RInterference': return 'Interference'
    case 'RContractWrong': return 'ContractWrong'
    default: throw new Error('Unknown raise reason ' + reason)
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Encoded = any

export const fixtureFor = (project: ProjectType) => {
  const encoded = Schema.encodeSync(Project)
  const base: Encoded = encoded(project)
  const baseTask: Encoded = base.tasks.find(({ key }: { key: string }) => key === 'task:sample')
  if (baseTask.phase._tag !== 'Working') throw new Error('The fixture base must be Working')
  const workingAttempt = baseTask.phase.attempt
  // A review return keeps the same attempt and carries the review's feedback.
  const reviewFeedback = {
    _tag: 'Review' as const,
    breaks: [{ _tag: 'Breaks' as const,
      criterion: { _tag: 'Direction' as const, name: baseTask.direction.value.name, brief: baseTask.direction.value.brief },
      evidence: artifactQuote }],
  }

  const result = (n: number) => ({
    _tag: 'Attempt', answer: 'Result', files: [], reportedIn: 5,
    attempt: { ...workingAttempt, number: n }, found: { _tag: 'None' }, state: { _tag: 'None' },
  })
  const collectedResult = () => ({
    _tag: 'CollectedResults', reportedIn: 5,
    results: [{ task: 'task:part', doneIn: 5 }], feedback: { _tag: 'None' },
    retryLimit: workingAttempt.retryLimit,
  })
  const anyResult = (facts: Facts, n: number) => facts.collected ? collectedResult() : result(n)
  const previous = (value: Carried) => value === 'NoCarry'
    ? { _tag: 'None' } : { _tag: 'Present', result: result(value.value) }
  const retained = (facts: Facts, value: Carried) => value === 'NoCarry'
    ? { _tag: 'NoResult' }
    : { _tag: 'Retained', result: anyResult(facts, value.value), outcomes: [],
      // A leaf raised for a broken promise retains the review's BrokenPromise; the parent
      // role's replacement contract is its fix.
      feedback: facts.contractFixDue
        ? { _tag: 'BrokenPromise', promises: [{
          text: 'The parts keep their promise.', evidence: artifactQuote,
        }] }
        : { _tag: 'None' } }
  const lastAttempt = (value: Attempt) => value === 'NoAttempt'
    ? { _tag: 'None' } : { _tag: 'Attempted', number: value.value }
  const found = (value: boolean) => value
    ? { _tag: 'Partly', evidence: [artifactQuote] } : { _tag: 'None' }

  const splitPhase = (value: Attempt) => ({
    _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: lastAttempt(value),
  })
  const parentWork = (parts: readonly unknown[], previousKeys: readonly string[] = []) => ({
    _tag: 'Parent',
    partition: { why: 'Partition the work.', reviewFit: 'Review the parts.', parts },
    previous: previousKeys, acceptedIn: 1,
  })
  const part = (key: string, order: unknown = { _tag: 'Independent' }) => ({
    task: key, order, why: 'One attempt.',
  })
  const orderFor = (facts: Facts, blocker: string) => {
    if (facts.order === 'Independent') return { _tag: 'Independent' }
    if (facts.order === 'Parallel') return { _tag: 'Parallel' }
    return {
      _tag: 'Serial', after: [blocker],
      needs: facts.order === 'SerialResult' ? 'Result' : 'Finished',
    }
  }

  const subjectPhase = (facts: Facts) => {
    switch (facts.phase) {
      case 'DSent':
        return { _tag: 'Sent', feedback: { _tag: 'None' },
          previous: previous(facts.previous), lastAttempt: lastAttempt(facts.own) }
      case 'DWorking':
        return { _tag: 'Working', previous: previous(facts.previous),
          attempt: { ...workingAttempt, number: Math.max(1, facts.attempt),
            feedback: facts.feedbackCarried ? reviewFeedback : workingAttempt.feedback } }
      case 'DReadyToReview':
        return { _tag: 'ReadyToReview', result: anyResult(facts, Math.max(1, facts.attempt)),
          basis: { _tag: 'None' } }
      case 'DReviewing':
        return {
          _tag: 'Reviewing', result: anyResult(facts, Math.max(1, facts.attempt)), outcomes: [],
          basis: { _tag: 'None' },
          assignment: facts.reviewWaiting
            ? { _tag: 'Waiting', queuedIn: facts.queue ? 2 : 1 }
            : { _tag: 'Assigned', actor: { _tag: 'Session', key: LIVE }, queuedIn: 1 },
        }
      case 'DDone':
        return { _tag: 'Done', result: anyResult(facts, Math.max(1, facts.attempt)), outcomes: [],
          accepted: { _tag: 'Reviewed' }, doneIn: 5 }
      case 'DSplit':
        return splitPhase(facts.own)
      case 'DRaised':
        return {
          _tag: 'Raised', attempt: lastAttempt(facts.own),
          cause: facts.cause === 'CBrief'
            ? { _tag: 'Brief', why: 'The brief is too big.' }
            : { _tag: 'Work', reason: reasonOf(facts.reason), evidence: [artifactQuote] },
          fix: facts.fixGuidance
            ? { _tag: 'Assessed', assessment: { missed: 'Guidance', why: 'The guidance was incomplete.' } }
            : { _tag: 'Unassessed' },
          found: found(facts.found), retained: retained(facts, facts.retained),
        }
      case 'DRequested':
        return {
          _tag: 'Requested', why: 'Stop it.', reason: { _tag: 'Drop' },
          work: facts.work === 'WorkAttempt'
            ? { _tag: 'Attempt', attempt: Math.max(1, facts.attempt), session: LIVE, operations: [] }
            : { _tag: 'Review', assignment: {
                _tag: 'Assigned', actor: { _tag: 'Session', key: LIVE }, queuedIn: 1 } },
        }
      case 'DDropped':
        return { _tag: 'Dropped', why: 'Drop it.', observed: previous(facts.observed),
          found: found(facts.found), lastAttempt: lastAttempt(facts.own) }
      default: throw new Error('Unknown phase ' + facts.phase)
    }
  }

  const sessionValue = (state: string) => {
    const live = base.sessions.find(({ key }: { key: string }) => key === LIVE)
    if (!live || live._tag !== 'Live') throw new Error('The fixture base must have its live session')
    switch (state) {
      case 'SessionLive': return [live]
      case 'SessionPaused': return [{ ...live, _tag: 'Paused', usage: { _tag: 'NotReported' } }]
      case 'SessionStarting': return [{ ...live, _tag: 'Starting' }]
      case 'SessionEnded': return [{ ...live, _tag: 'Ended', usage: { _tag: 'NotReported' } }]
      case 'SessionMissing': return []
      default: throw new Error('Unknown session ' + state)
    }
  }

  const reviewRole = {
    key: 'role:review', name: 'Review', icon: 'https://example.test/roles/review.svg',
  }
  const reviewRoleValue = Schema.decodeUnknownSync(roleProposal)({
    _tag: 'Role', change: {
      _tag: 'Added', name: 'Review', icon: reviewRole.icon,
      summary: { lead: 'Review the work.', points: ['Check it against the direction.'] },
      introduction: 'Check it', duties: ['Check output'],
    },
  })
  const reviewStaff = {
    _tag: 'Staff', key: 'staff:review', name: 'Reviewer', model: 'test-model',
    launch: 'agent', brief: { _tag: 'None' }, subagents: { _tag: 'None' }, roles: ['role:review'],
    subscription: 'subscription:local', why: 'Read the evidence',
    checks: [{ _tag: 'Started' }],
  }
  const baseGuidance = new Map(guidanceOfProject(project))
  const addReviewStaff = (value: Encoded, guidance: Map<Of<typeof Name>, any>) => {
    value.roles.work.push(reviewRole)
    for (const { subject } of value.proposals.filter(({ subject }: Encoded) =>
      subject._tag === 'Onboarding' && subject.value._tag === 'Staffing'))
      subject.value.staff.push(reviewStaff)
    guidance.set(Name.make('Role/role:review@1'), reviewRoleValue)
    const latest = latestGuidance(guidance as ReadonlyMap<Of<typeof Name>, any>, 'Staffing', Name.make('staffing'))
    if (latest?.value._tag === 'Staffing') {
      const plan = Schema.decodeUnknownSync(staffing)({
        _tag: 'Staffing',
        staff: [...latest.value.staff.values(), reviewStaff],
        subscriptions: [...latest.value.subscriptions.values()],
      })
      guidance.set(guidanceKey({ kind: 'Staffing', name: Name.make('staffing'), number: latest.number }), plan)
    }
  }
  const addContract = (value: Encoded) => {
    value.proposals.push({
      key: 'proposal:contract', subject: { _tag: 'Contract', parent: PARENT,
        value: { _tag: 'Contract', promises: ['The parts keep their promise.'],
          basis: { _tag: 'Present', partition: 1 } } },
      questions: [], basis: { _tag: 'None' }, proposer: { _tag: 'Human' }, retryCount: 0,
      returnedAfterMajor: { _tag: 'None' },
      phase: { _tag: 'Accepted', number: 1, acceptedIn: 1 }, changedIn: 1,
    })
  }
  const addFix = (value: Encoded) => {
    const direction = base.proposals.find(({ subject }: Encoded) =>
      subject._tag === 'Onboarding' && subject.value._tag === 'Direction')
    if (!direction) throw new Error('No direction for a fix')
    value.proposals.push({
      key: 'proposal:fix', subject: { _tag: 'Fix', task: SUBJECT, value: direction.subject.value },
      questions: [], basis: { _tag: 'None' }, proposer: { _tag: 'Human' }, retryCount: 0,
      returnedAfterMajor: { _tag: 'None' },
      phase: { _tag: 'Drafting', feedback: { _tag: 'Owner', why: 'Address the owner’s note.' } }, changedIn: 20,
    })
  }

  return (facts: Facts): { readonly project: ProjectType; readonly task: Of<typeof Task>; readonly blocker: string } => {
    const value: Encoded = structuredClone(base)
    const guidance = new Map(baseGuidance)
    const taskBase: Encoded = value.tasks.find(({ key }: { key: string }) => key === 'task:sample')
    const task = (key: string, value: Record<string, unknown>): Encoded =>
      ({ ...taskBase, key, questions: [], changedIn: 10,
        ...(facts.queue ? { reviewer: 'role:review' } : {}), ...value })
    const tasks: Encoded[] = []
    const parent = facts.parent !== 'NoParent'
    const nested = facts.nested
    const serial = facts.order !== 'Independent' && facts.order !== 'Parallel'
    const session = facts.phase === 'DReviewing' || (facts.phase === 'DRequested' && facts.work === 'WorkReview')
      ? facts.reviewerSession : facts.assigneeSession
    value.sessions = sessionValue(session)
    if (facts.queue) addReviewStaff(value, guidance)
    if (facts.contract) addContract(value)
    if (facts.fixPending) addFix(value)

    const subjectWork = facts.taskWork === 'DParent' ? parentWork([part('task:part')]) : { _tag: 'Leaf' }
    if (facts.queue) {
      // A queued review names a distinct review stage whose role has no subagents of its
      // own, so the hosted review runs in the host's session.
      const direction = taskBase.direction.value
      const stage = 'Queue review'
      direction.stages.push({ name: stage, role: 'role:review', brief: 'Review the queued work.', where: { _tag: 'Project' } })
      const baseCompletion = direction.relations.find((entry: Encoded) =>
        entry.kind === 'Completion' && entry.from === taskBase.stage)
      direction.relations = direction.relations.map((entry: Encoded) =>
        entry.kind === 'Completion' && entry.from === taskBase.stage
          ? { ...entry, to: stage, name: entry.name + ' queue' } : entry)
      direction.relations.push({ ...baseCompletion, name: baseCompletion.name + ' queue back',
        from: stage, to: taskBase.stage, kind: 'Completion' })
    }
    const subject = task(SUBJECT, {
      work: subjectWork, phase: subjectPhase(facts), stage: taskBase.stage,
    })
    tasks.push(subject)
    // A parent's collected result names a real Done part; the reference has to resolve.
    if (facts.collected && facts.taskWork === 'DParent')
      tasks.push(task('task:part', { changedIn: 5,
        phase: { _tag: 'Done', result: result(1), outcomes: [], accepted: { _tag: 'Reviewed' }, doneIn: 5 } }))

    if (parent) {
      const parts = nested
        ? serial ? [part(BLOCKER), part(SUBJECT, orderFor(facts, BLOCKER))]
          : [part(SUBJECT, orderFor(facts, BLOCKER))]
        : facts.membership === 'ReplacedMember' || facts.parent === 'PreviousParent'
          ? [part('task:other')]
          : serial ? [part(BLOCKER), part(SUBJECT, orderFor(facts, BLOCKER))]
            : [part(SUBJECT, orderFor(facts, BLOCKER))]
      const parentPhase = facts.parent === 'OtherParent'
        ? { _tag: 'Dropped', why: 'The parent ended.', observed: { _tag: 'None' },
            found: { _tag: 'None' }, lastAttempt: { _tag: 'None' } }
        : splitPhase(facts.outer > 0 &&
            (facts.inherited === 'NoAttempt' || facts.inherited.value === facts.outer)
          ? 'NoAttempt' : facts.inherited)
      tasks.push(task(PARENT, {
        work: parentWork(parts, facts.parent === 'PreviousParent' && !nested ? [SUBJECT] : []),
        phase: parentPhase,
        changedIn: facts.parent === 'StaleParent' ? 100 : 20,
      }))
      if (facts.outer > 0 || nested) {
        tasks.push(task(OUTER, {
          work: nested ? parentWork([part('task:other')], [PARENT]) : parentWork([part(PARENT)]),
          phase: splitPhase(facts.outer > 0 ? { tag: 'Attempted', value: facts.outer } : 'NoAttempt'),
          changedIn: 30,
        }))
      }
      if (serial) {
        const blockerPhase = facts.prior === 'PriorDone'
          ? { _tag: 'Done', result: result(1), outcomes: [], accepted: { _tag: 'Reviewed' }, doneIn: 5 }
          : facts.prior === 'PriorDroppedSettled'
            ? { _tag: 'Dropped', why: 'The part ended.', observed: previous({ tag: 'Carried', value: 1 }),
                found: { _tag: 'None' }, lastAttempt: { _tag: 'Attempted', number: 1 } }
            : facts.prior === 'PriorDroppedUnsettled'
              ? { _tag: 'Dropped', why: 'The part ended.', observed: { _tag: 'None' },
                  found: { _tag: 'None' }, lastAttempt: { _tag: 'Attempted', number: 1 } }
              : facts.prior === 'PriorOpenUnsettled'
                ? { _tag: 'Sent', feedback: { _tag: 'None' }, previous: { _tag: 'None' },
                    lastAttempt: { _tag: 'Attempted', number: 1 } }
                : { _tag: 'Sent', feedback: { _tag: 'None' },
                    previous: { _tag: 'None' }, lastAttempt: { _tag: 'None' } }
        if (facts.prior !== 'PriorMissing')
          tasks.push(task(BLOCKER, {
            phase: blockerPhase, changedIn: facts.prior === 'PriorUnread' ? 100 : 15,
          }))
      }
    }
    if (facts.queue) {
      tasks.push(task(AHEAD, {
        stage: taskBase.stage, changedIn: 12,
        phase: { _tag: 'Reviewing', result: result(1), outcomes: [], basis: { _tag: 'None' },
          assignment: { _tag: 'Waiting', queuedIn: 1 } },
      }))
    }
    if (facts.capacity === false && facts.phase === 'DReviewing' && facts.reviewWaiting) {
      for (const key of ['task:used1', 'task:used2'])
        tasks.push(task(key, { phase: { _tag: 'Working', previous: { _tag: 'None' },
          attempt: { ...workingAttempt, number: 1, where: 'Subagent' } } }))
    }
    value.tasks = tasks
    // The fixture's own change instants (10–30) are read by default; only the stale and
    // unread witnesses sit behind a lower read. The real base journal may now be shorter than
    // those instants because onboarding has no review events, so the default read is explicit.
    if (facts.parent === 'StaleParent' || facts.prior === 'PriorUnread') value.read = 50
    else if (facts.contract) value.read = 100
    else value.read = 200
    const built = Schema.decodeUnknownSync(Project)(value)
    expect(Schema.is(Project)(built)).toBe(true)
    rememberProjectGuidance(built, guidance, appliedInOfProject(project))
    return { project: built, task: built.tasks.get(TaskKey.make(SUBJECT))!, blocker: BLOCKER }
  }
}
