// Fixture helpers for the started work page smoke test.
import { Effect, Schema } from 'effect'
import { Authority } from '../core/actions/project.ts'
import { sendTask } from '../core/actions/task.ts'
import {
  ApprovedFiles, Direction, Name, OpeningRole, Staff, StaffSessionKey, hostRole, projectStaffing, staffOf, staffedIn,
} from '../core/schema/project.ts'
import { journalGuidance, sameGuidanceValue } from '../core/services/project.ts'
import {
  open, openingStaff, owner, ownerInput, staff, staffInput, startSession, subscription, withJournal,
} from '../src/store/project.probe.ts'
import { acceptDirection } from '../src/store/task.probe.ts'

export { Effect, Schema, open, withJournal }

const openingRole = (key, name, responsibility) =>
  Schema.decodeUnknownSync(OpeningRole)({
    key, name, icon: `https://example.test/roles/${key.slice('role:'.length)}.svg`,
    responsibility: { number: 1, acceptedIn: 1, value: responsibility },
  })

export const roles = {
  host: openingRole('role:host', 'Host', {
    summary: { lead: 'Turns the owner’s words into work.', points: ['The host opens every task.'] },
    introduction: 'The host opens tasks.', duties: ['Open tasks.'],
  }),
  pipeline: openingRole('role:pipeline', 'Pipeline', {
    summary: { lead: 'Judges raised problems.', points: ['The pipeline sends fixes.'] },
    introduction: 'The pipeline reviews work.', duties: ['Review work.'],
  }),
  maker: openingRole('role:maker', 'Maker', {
    summary: { lead: 'Makes the result.', points: ['The maker completes work.'] },
    introduction: 'The maker does the work.', duties: ['Do the work.'],
  }),
}

const worker = Schema.decodeUnknownSync(Staff)({
  ...staff,
  key: 'staff:worker',
  name: 'Worker',
  model: 'test-model',
  roles: [roles.host.key, roles.pipeline.key, roles.maker.key],
  subagents: { _tag: 'Present', count: 2, model: 'test-model', roles: [roles.host.key, roles.pipeline.key] },
  brief: { _tag: 'None' },
})

export const deliveryDirection = () => Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction', name: 'Delivery', source: { _tag: 'Local' },
  summary: { lead: 'Show the evidence for every result.', points: ['Every result names its change.'] },
  brief: 'Deliver the work.',
  labels: [], artifacts: [],
  stages: [
    { name: 'Write', role: roles.host.key, brief: 'Write the work.', where: { _tag: 'Project' } },
    { name: 'Make', role: roles.maker.key, brief: 'Make the work.', where: { _tag: 'Project' } },
    { name: 'Check', role: roles.pipeline.key, brief: 'Check the work.', where: { _tag: 'Project' } },
  ],
  relations: [{
    name: 'Make review', from: 'Make', to: 'Check', kind: 'Completion',
    summary: { lead: 'Review the made work.', points: ['Check the result.'] },
    handsOver: 'Hand the result to review.', expectsBack: 'Report whether it holds.',
  }],
  standards: [],
})

const approvedFiles = Schema.decodeUnknownSync(ApprovedFiles)([
  { path: 'AGENTS.md', hash: 'a'.repeat(64), before: 'Unmarked' },
])

// A non-hex fixture session key keeps the fixture session Live: the page server's runner
// observation only probes real panes, so a non-hex key reports unavailable, not gone.
export const fixtureSessionKey = StaffSessionKey.make('session:fixture')

export const openStarted = (journal, directionValue) => Effect.gen(function* () {
  const created = yield* ownerInput(journal, {
    read: 0, line: 'Project', move: 'open',
    input: {
      owner,
      roles: { host: roles.host, pipeline: roles.pipeline, work: [roles.maker] },
      staff: openingStaff(worker),
      subscription,
    },
  })
  const storedStaffing = journalGuidance(journal).latest('Staffing', Name.make('staffing'))
  const current = projectStaffing(created.state)
  if (!storedStaffing || !current || !sameGuidanceValue(storedStaffing.value, current))
    throw new Error('Fixture staffing guidance did not match the opening')
  const ready = yield* acceptDirection(journal, created.state, directionValue)
  const authorized = yield* ownerInput(journal, {
    read: ready.read, line: 'Project', move: 'next', input: { files: approvedFiles },
  })
  const assigned = staffOf(authorized.state, hostRole(authorized.state).key)
  if (!assigned) throw new Error('Missing host staff')
  const session = yield* startSession(journal, authorized.state, {
    key: fixtureSessionKey, staff: assigned.key,
    address: { _tag: 'Pane', id: '%2' }, staffedIn: staffedIn(authorized.state),
  })
  const live = [...session.state.sessions.values()].find((held) =>
    held.key === fixtureSessionKey && held._tag === 'Live')
  if (!live) throw new Error('Missing live fixture session')
  return { state: session.state, live }
})

export const sendWorkingTask = (journal, project, live, key, name) => Effect.gen(function* () {
  const accepted = [...project.proposals.values()].findLast(({ phase, subject }) =>
    phase._tag === 'Accepted' && subject.value._tag === 'Direction')
  if (accepted?.phase._tag !== 'Accepted' || accepted.subject.value._tag !== 'Direction')
    throw new Error('Missing accepted direction')
  const sent = yield* sendTask(journal, key, project.read, {
    name,
    summary: { lead: `${name} lead.`, points: ['It leaves a clear result.'] },
    brief: 'Make the result.',
    stage: 'Make',
    reviewer: roles.pipeline.key,
    direction: { kind: 'Direction', name: accepted.subject.value.name, number: accepted.phase.number },
    labels: [], artifact: { _tag: 'None' }, run: { _tag: 'None' },
  }).pipe(Effect.provideService(Authority, {
    actor: Effect.succeed({ _tag: 'Host', session: live }),
  }))
  const begun = yield* staffInput(journal, {
    read: sent.state.read, line: 'Task', key, move: 'next', input: {},
  }, live)
  return begun.state
})
