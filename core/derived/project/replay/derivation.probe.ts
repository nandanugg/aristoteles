// The code side of the derivation conformance. The model's four answers live once in
// `core/model/lines.qnt` (`derivation`); this module never restates them. It checks that the
// code's several derivations of one answer agree on a real journal (the high-risk replays call
// `expectConsistent` after each action), and it exposes the code answer the conformance test
// compares field by field with the model's recorded answer.
import { expect } from 'bun:test'
import { Schema } from 'effect'
import { LiveSession, taskLine } from '../../../schema/project.ts'
import {
  attemptToDrop, attemptToObserve, observationWaits, parentOf, pipelineStaff, senderOf, staffOf,
  taskAdmission, taskDepth, taskDropDisposition, taskMembership, taskReviewStaff, taskRole,
  unsettledAttempt, liveSession, workSession,
  type Of, type Owner, type Party, type Project, type Task,
} from '../../../schema/project.ts'
import { availableSteps } from '../next-step.ts'
import { rootTasks, taskChildren } from '../task-tree.ts'
import { taskDutyOf, waitReason } from '../waits.ts'
import { waitReasonWords } from '../../../../adapters/words/project.ts'

// A destination drop of a started attempt needs its finding; a stop request does not.
// A replaced task is off the line, so neither its phase nor its raw record asks a finding.
export const dropRequiresFinding = (project: Project, task: Task): boolean =>
  taskMembership(project, task) !== 'Current' ? false
    : task.phase._tag === 'Dropped'
      ? unsettledAttempt(task) !== undefined
      : taskDropDisposition(project, task) === 'Immediate' && attemptToDrop(project, task) !== undefined

// The effective duty agrees with the phase row and the Requested/Dropped/Replaced overrides.
const expectedDuty = (project: Project, task: Task): Party => {
  if (taskMembership(project, task) !== 'Current') return 'None'
  const { phase } = task
  if (phase._tag === 'Requested') return 'Staff'
  if (phase._tag === 'Dropped') return unsettledAttempt(task) === undefined ? 'None' : 'Sender'
  return taskLine[phase._tag].owes
}

// The by-duty set the engine line offers for a phase, with the same narrowing the model uses.
const engineParties = (project: Project, task: Task): readonly string[] => {
  if (taskMembership(project, task) !== 'Current') return []
  const { phase } = task
  if (phase._tag === 'Dropped') return unsettledAttempt(task) === undefined ? [] : ['Sender']
  if (phase._tag === 'Requested') return ['Staff', 'Engine']
  const row = taskLine[phase._tag]
  const duties = Object.values(row.moves).flatMap((move) => {
    const owes: string | ReadonlyMap<string, string> = move.owes ?? row.owes
    return typeof owes === 'string' ? [owes] : [...owes.values()]
  })
  return [...new Set(duties.map((duty) => duty === 'None' ? 'NoDuty' : duty))].sort()
}

// The move a phase's engine edge takes; the engine's own follow-up is not in availableSteps.
const engineEdge = (phase: Task['phase']['_tag']): boolean =>
  phase === 'Working' || phase === 'ReadyToReview' || phase === 'Reviewing' || phase === 'Done' ||
  phase === 'Split' || phase === 'Raised' || phase === 'Requested'

const authoritySession = (project: Project, staffKey: string) => {
  const live = [...project.sessions.values()].find((session): session is LiveSession =>
    session._tag === 'Live' && session.staff === staffKey)
  if (live) return live
  // A fabricated live authority whose key is not in the journal: `currentSession` resolves
  // it to undefined, exactly as a paused, ended, starting or missing session does.
  return Schema.decodeUnknownSync(LiveSession)({
    _tag: 'Live', key: 'session:authority', staff: staffKey,
    staffedIn: 1, startedIn: 1, changedIn: 1, address: { _tag: 'Pane', id: '%2' },
  })
}

// Attribute a due step to the party whose move it is. The fixture's staff may serve several
// roles, so the authority alone cannot name the party.
export const stepParties = (project: Project, task: Task, step: { readonly for: string }): readonly string[] => {
  switch (step.for) {
    case 'Report': return ['Assignee']
    case 'Assign': return ['Reviewer']
    case 'Contract': return ['Sender']
    case 'Split': case 'Interference':
      // A root's sender is the human owner: the same move is due for both.
      return senderOf(project, task)?._tag === 'Human' ? ['Sender', 'Owner'] : ['Sender']
    case 'Assess': case 'TryAgain': case 'DraftFix': return ['Pipeline']
    case 'Choose': return ['Owner']
    case 'Stop':
      if (task.phase._tag === 'Requested') return ['Staff']
      return senderOf(project, task)?._tag === 'Human' ? ['Sender', 'Owner'] : ['Sender']
    default: return []
  }
}

// The authorities a task answer is asked for: the owner and the live session of each role
// the task could owe. `nextStep` is compared for exactly this list.
export const codeAuthorities = (project: Project, task: Task): ReadonlyArray<LiveSession | Of<typeof Owner>> => {
  const assignee = staffOf(project, taskRole(task))
  const reviewer = taskReviewStaff(project, task)
  const pipeline = pipelineStaff(project)
  const sender = senderOf(project, task)
  const stopped = task.phase._tag === 'Requested' ? liveSession(project, workSession(task.phase)) : undefined
  return [
    project.owner,
    ...(assignee ? [authoritySession(project, assignee.key)] : []),
    ...(reviewer ? [authoritySession(project, reviewer.key)] : []),
    ...(sender?._tag === 'Staff' ? [authoritySession(project, sender.key)] : []),
    ...(pipeline ? [authoritySession(project, pipeline.key)] : []),
    ...(stopped ? [stopped] : []),
  ]
}

// The authority-specific possible sets, from the due-step list plus the engine's edge.
export const codePossible = (project: Project, task: Task): readonly string[] => {
  const possible = new Set<string>()
  for (const authority of codeAuthorities(project, task))
    for (const step of availableSteps(project, authority))
      if (step.subject._tag === 'Task' && step.subject.task.key === task.key)
        for (const party of stepParties(project, task, step)) possible.add(party)
  if (engineEdge(task.phase._tag) && taskMembership(project, task) === 'Current') possible.add('Engine')
  return [...possible].sort()
}

export const codeParties = engineParties

export const expectConsistent = (project: Project): void => {
  for (const task of project.tasks.values()) {
    const current = taskMembership(project, task)
    const own = unsettledAttempt(task)
    const observe = attemptToObserve(project, task)
    const drop = attemptToDrop(project, task)
    // The effective answers are gated: a replaced task has no observe/drop move, and a
    // dropped task's settle work is its own unsettled attempt. The raw attempt functions
    // keep their phase answer for replaced history and are compared only for current states.
    // The record rule: a report and a drop read the same journal record outside a working
    // attempt and a started result. This is the observe-vs-drop check.
    if (current === 'Current' &&
        (task.phase._tag === 'Sent' || task.phase._tag === 'Raised' || task.phase._tag === 'Split' ||
          task.phase._tag === 'Done' || task.phase._tag === 'Requested'))
      expect(observe).toBe(drop)
    // A drop that asks for a finding asks exactly the attempt the drop names. A working drop
    // is a request first; the finding arrives with the stop.
    if (current === 'Current' &&
        (task.phase._tag === 'Sent' || task.phase._tag === 'Raised' || task.phase._tag === 'Split') &&
        taskDropDisposition(project, task) === 'Immediate')
      expect(dropRequiresFinding(project, task)).toBe(drop !== undefined)
    if (task.phase._tag === 'Dropped') {
      // A replaced task is off the line: its raw record is history, not a settle move.
      const effective = current === 'Current' ? own : undefined
      expect(dropRequiresFinding(project, task)).toBe(effective !== undefined)
      const droppedWait = waitReason(project, task)
      expect(droppedWait._tag === 'Unsettled' ? droppedWait.attempt : undefined).toBe(effective)
    }
    // The effective duty is the row's party with the three overrides.
    expect(taskDutyOf(project, task)).toBe(expectedDuty(project, task))
    // The partition's depth is 1-4 for a current task; a deeper tree is an illegal fixture.
    if (current === 'Current') expect(taskDepth(project, task) === 'Invalid').toBe(false)
    // Admission and the wait reason name the same gate.
    const admission = taskAdmission(project, task)
    const reason = waitReason(project, task)
    expect(reason._tag === 'Replaced').toBe(admission === 'Replaced')
    if (reason._tag === 'Contract') expect(admission).toBe('Contract')
    if (reason._tag === 'Predecessor') expect(['Ready', 'Predecessor']).toContain(admission)
    if (reason._tag === 'Ready' && task.phase._tag === 'Sent') expect(admission).toBe('Ready')
    // A wait words row exists exactly for a non-Ready reason.
    expect(waitReasonWords(project, task) === null).toBe(reason._tag === 'Ready')
    // The start refusal is a separate observation gate.
    if (task.phase._tag === 'Sent' && observationWaits(project, task).length > 0)
      expect(admission).toBe('Ready')
    // The review row serves the same wait; a hosted review runs in the host's session and an
    // owner-reviewed stage waits for the owner.
    if (task.phase._tag === 'Reviewing')
      expect(taskReviewStaff(project, task)).toBeDefined()
  }
  // The partition the page and admission read: every current task appears once.
  const current = [...project.tasks.values()].filter((task) => taskMembership(project, task) === 'Current')
  const roots = rootTasks(project).filter((task) => taskMembership(project, task) === 'Current')
  const children = current.filter((task) => parentOf(project, task.key) !== undefined)
  expect(new Set([...roots, ...children].map(({ key }) => key)).size).toBe(current.length)
  for (const parent of current) {
    if (parent.work._tag !== 'Parent') continue
    expect(taskChildren(project, parent).map(({ key }) => key))
      .toEqual(parent.work.partition.parts.filter(({ task }) => project.tasks.has(task)).map(({ task }) => task))
  }
}

// The reasons a caller can use to make the code-side mutation tests explicit.
export type CodeMutation =
  | 'None' | 'unsettledNone' | 'owesNone' | 'admissionReady' | 'waitReady'
