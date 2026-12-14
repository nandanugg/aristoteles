import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { projectActivationFiles, projectActivationOperations, resumeProjectActivation } from '../../../../adapters/live/activation.ts'
import { restoreFile } from '../../../../adapters/live/markers.ts'
import { agree, approvedText, newerText, readyActivation } from '../../../../src/store/project-activation.probe.ts'
import { acceptStaffing, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, startSession, subscription, withJournal,
} from '../../../../src/store/project.probe.ts'
import { maker } from '../../../../src/store/staff-session.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { observeSession, readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  Direction, Rationale, ReadPosition, StaffSessionKey, TaskKey, staffedIn,
  taskReviewCriteria, type LiveSession, type Project, type Of,
  Staff } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { nameOfDatabase, projectOriginals } from '../../../services/project.ts'
import { activateTasks, draftFor, promptDirection, send } from '../../../../src/store/task.probe.ts'
import { hostTaskGroups as groups } from '../../../state/host-review.ts'

// Brief 5 M5 / review 1 R3 rows 13 and 14: activation rollback resumes after a crash
// between per-file restores without replaying a landed restore or overwriting the
// person's edit; a grouped report whose serving child dies releases every member at the
// group's place and files nothing, then the replacement files each fact under its member.

const staged = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [1, 2, 3, 4].map((index) => ({ name: 'Stage ' + index, role: host.key, reviewer: maker.key }))),
})
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)

test('rollbackRestart resumes the remaining restores and keeps the person’s edit', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const f = yield* readyActivation(path)
    const directory = f.directory
    writeFileSync(join(directory, 'CLAUDE.md'), approvedText)
    writeFileSync(join(directory, 'CLAUDE.local.md'), approvedText)
    const files = yield* projectActivationFiles(directory)
    yield* agree(f.journal, f.project, files)
    let journal = f.journal
    let operations = f.operations
    const agreed = yield* readOpenProject(journal)
    expect(agreed.phase._tag).toBe('Activating')
    yield* operations.mark
    writeFileSync(join(directory, 'CLAUDE.local.md'), newerText)
    yield* operations.rollback(Rationale.make('The owner canceled activation.'))
    const rolling = yield* readOpenProject(journal)
    if (rolling.phase._tag !== 'RollingBack') throw new Error('Expected the rollback phase')
    const originals = projectOriginals(nameOfDatabase(journal.database), journal.directory, rolling.phase.approvedIn)
    // The crash boundary: the first per-file restore landed, the rest did not.
    const firstFile = rolling.phase.files[0]!
    const restored = restoreFile(directory, originals, firstFile)
    expect(restored._tag).toBe('Written')
    expect(readFileSync(join(directory, firstFile.path), 'utf8')).toBe(approvedText)
    expect(rolling.phase._tag).toBe('RollingBack')
    // The restart builds fresh operations from the journal and resumes the remaining restores.
    journal = yield* open(path)
    operations = projectActivationOperations(directory, journal, f.provider)
    yield* resumeProjectActivation(journal, operations, 'rollback')
    const after = yield* readOpenProject(journal)
    expect(after.phase._tag).toBe('Onboarding')
    expect(readFileSync(join(directory, firstFile.path), 'utf8')).toBe(approvedText)
    expect(readFileSync(join(directory, 'CLAUDE.md'), 'utf8')).toBe(approvedText)
    expect(readFileSync(join(directory, 'CLAUDE.local.md'), 'utf8')).toBe(newerText)
    // A completed rollback is refused, not run twice, and appends no second back.
    const before = after.read
    const again = yield* Effect.result(resumeProjectActivation(journal, operations, 'rollback'))
    expect(again).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    expect((yield* readOpenProject(journal)).read).toBe(before)
    expect((yield* journal.eventsAfter(before)).filter((event) =>
      event.line === 'Project' && event.move === 'back')).toHaveLength(0)
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).filter((event) =>
      event.line === 'Project' && event.move === 'back')).toHaveLength(2)
  })))), 60_000)

const readTask = (project: Project, key: Of<typeof TaskKey>) => {
  const task = project.tasks.get(key)
  if (!task) throw new Error('Missing task ' + key)
  return task
}
const facts = (project: Project, key: Of<typeof TaskKey>) => {
  const task = readTask(project, key)
  const evidence = { source: { _tag: 'None' as const }, observed: { _tag: 'Quote', file: key + '.txt', lines: { first: 1, last: 1 }, text: '7' } } as const
  return {
    outcomes: taskReviewCriteria(project, task).map((criterion) => criterion._tag === 'Rule'
      ? { _tag: 'Holds', criterion, evidence }
      : criterion._tag === 'Standard' ? { _tag: 'Holds', criterion, evidence }
        : { _tag: 'Holds', criterion, evidence }),
    findings: [],
  }
}
const partition = (parts: readonly Of<typeof TaskKey>[], project: Project, parent: Of<typeof TaskKey>) => {
  const { key: ignored, ...draft } = draftFor(project, parent, host, maker)
  return {
    ...draft, _tag: 'Partition' as const,
    partition: { why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
      parts: parts.map((task) => ({ task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: draft.reviewer,
      labels: [], artifact: { _tag: 'None' as const }, stage: 'Stage 1',
        order: { _tag: 'Independent' } as const, why: 'This part fits one attempt.' })) },
  }
}
const queued = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession) =>
  Effect.gen(function* () {
    let state = (yield* staffInput(journal, { read: project.read, ...line(key), move: 'next', input: {} }, live)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {
      attempt: 1, answer: 'Result',
      files: [{ path: key + '.txt', image: { _tag: 'Present' as const, contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } }, live)).state
    return (yield* recordTaskCommands(journal, key, state.read, [])).state
  })
const groupReview = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession,
  members: readonly { task: Of<typeof TaskKey>; facts: unknown }[]) => Effect.gen(function* () {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing group assignment')
  const actor = { _tag: 'Review' as const, session: live, ...line(key), queuedIn: phase.assignment.queuedIn }
  return (yield* submit(journal, {
    read: project.read, ...line(key), move: 'review', input: { members },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))).state
})

test('groupReportRestart releases the whole group when the serving child dies and files each fact after', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const hostStaff = Schema.decodeUnknownSync(Staff)({ ...staff, roles: [host.key], subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] } })
    const queueStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:queue', roles: [maker.key], subagents: { _tag: 'None' } })
    const pipelineStaff = Schema.decodeUnknownSync(Staff)({
      ...staff, key: 'staff:pipeline', roles: [pipeline.key], subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] },
    })
    const created = yield* create(journal, [maker], hostStaff)
    const staffed = yield* acceptStaffing(journal, created.state, {
      staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    })
    const active = yield* activateTasks(journal, staffed, staged)
    const started = yield* startWork(journal, active)
    const live = started.state.sessions.get(session.key)
    if (live?._tag !== 'Live') throw new Error('Missing bound host session')
    const ra1 = TaskKey.make('task:group-ra1')
    const ra2 = TaskKey.make('task:group-ra2')
    const rb = TaskKey.make('task:group-rb')
    const parent = TaskKey.make('task:group-parent')
    let state = (yield* ownerInput(journal, { read: started.state.read, ...line(parent), move: 'open',
      input: partition([ra1, ra2], started.state, parent) })).state
    state = yield* queued(journal, state, ra1, live)
    state = (yield* send(journal, state.read, rb, host, maker)).state
    state = yield* queued(journal, state, rb, live)
    state = yield* queued(journal, state, ra2, live)
    const groupPlace = state.tasks.get(ra1)?.phase
    if (groupPlace?._tag !== 'Reviewing' || groupPlace.assignment._tag !== 'Waiting')
      throw new Error('Missing group head entry')
    const dispatched = yield* startChild(journal, state, ra1, live, 'Review')
    state = dispatched.state
    // The serving child dies before any report: the real observation releases the group
    // at the group's oldest entry, with nothing filed.
    const before = state.read
    const released = (yield* observeSession(journal, state, live.key, 'Ended')).state
    expect(groups(released).map(({ members }) => members.map(({ key }) => key))).toEqual([[ra1, ra2], [rb]])
    expect(groups(released)[0]?.position).toBe(groupPlace.assignment.queuedIn)
    for (const key of [ra1, ra2])
      expect(released.tasks.get(key)?.phase).toMatchObject({
        _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: groupPlace.assignment.queuedIn },
      })
    expect(released.tasks.get(ra1)?.phase._tag).not.toBe('Done')
    expect(released.tasks.get(ra2)?.phase._tag).not.toBe('Done')
    expect((yield* journal.eventsAfter(before)).some((event) =>
      event.line === 'Task' && event.from === 'Reviewing' &&
      (event.move === 'next' || event.move === 'back' || event.move === 'raise'))).toBe(false)
    // A replacement session takes the group; the grouped report files each member's facts.
    const replacementKey = StaffSessionKey.make('session:' + '2'.repeat(32))
    const replacement = yield* startSession(journal, released, {
      key: replacementKey, staff: hostStaff.key, address: session.address, staffedIn: staffedIn(released),
    })
    const live2 = replacement.state.sessions.get(replacementKey)
    if (live2?._tag !== 'Live') throw new Error('Missing replacement session')
    const reassigned = (yield* startChild(journal, replacement.state, ra1, live2, 'Review')).state
    const done = yield* groupReview(journal, reassigned, ra1, live2, [
      { task: ra1, facts: facts(reassigned, ra1) }, { task: ra2, facts: facts(reassigned, ra2) },
    ])
    expect(done.tasks.get(ra1)?.phase._tag).toBe('Done')
    expect(done.tasks.get(ra2)?.phase._tag).toBe('Done')
    // Each filed fact names its own member's file.
    const reports = (yield* journal.eventsAfter(reassigned.read)).filter((event) =>
      event.line === 'Task' && event.from === 'Reviewing' && event.move === 'next')
    expect(reports.map(({ key }) => key).sort()).toEqual([ra1, ra2].sort())
    for (const event of reports)
      expect(JSON.stringify(event.input)).toContain(String(event.key) + '.txt')
  })))), 60_000)
