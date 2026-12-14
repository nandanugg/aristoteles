import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Schema } from 'effect'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { acceptDirection, activateTasks, send } from '../../../../src/store/task.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { acceptStaffing, cliProposal, direction, evidence, proposeStaffing, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import {
  create, host, open, pipeline, session, staff, startFixtureSession, subscription, withJournal,
} from '../../../../src/store/project.probe.ts'
import {
  Direction, ProposalKey, ProposalValue, projectStaff, roleOf, rolesOf, RoleKey, StaffingPlan, TaskKey,
  type Of, type Project,
  Staff } from '../../../schema/project.ts'
import { readTrace } from './driver.ts'

const check = 'roleAddition'
const kinds = ['success', 'fault', 'mutant'] as const
const roleKey = RoleKey.make('role:writer')
const newRole = Schema.decodeUnknownSync(ProposalValue)({
  _tag: 'Role', name: 'Writer', icon: 'https://example.test/roles/writer.svg', summary: { lead: 'Write results', points: ['Write results'] }, introduction: 'Read the brief and the direction.',
  duties: ['Write the assigned result.'],
})
const traceOf = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
const coverAll = (project: Project): Of<typeof StaffingPlan> => {
  const roles = rolesOf(project).map(({ key }) => key)
  const assigned = Schema.decodeUnknownSync(Staff)({ ...staff, roles,
    subagents: { _tag: 'Present', count: 2, model: staff.model, roles: roles.filter((key) => key === 'role:host' || key === 'role:pipeline') } })
  return { staff: new Map([[staff.key, assigned]]), subscriptions: new Map([[subscription.key, subscription]]) }
}
const roleFor = (modeled: unknown) => {
  const name = String(modeled)
  const key = name === 'NewRole' ? roleKey : RoleKey.make(name === 'Host' ? 'role:host' : 'role:pipeline')
  return key
}

for (const kind of kinds) test('role addition witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    const active = yield* startWork(journal, yield* activateTasks(journal, created.state))
    const live = yield* startFixtureSession(journal, active.state)
    let state = live.state
    let added = false
    let sentNew = false
    let refusedSend = false
    let refusedRemove = false
    let refusedAdd = false
    let tasks = 0
    let plans = 0
    const trace = traceOf(kind)
    for (const step of trace.states.slice(1)) {
      if (!step.action) continue
      switch (step.action) {
        case 'acceptRole': {
          const key = ProposalKey.make('proposal:writer')
          const line = { line: 'Proposal', key } as const
          const opened = yield* cliProposal(journal, state, { ...line, move: 'open', input: {
            subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: newRole,
          } })
          const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value: newRole, risk: { _tag: 'None' } } })
          const proposal = submitted.state.proposals.get(key)
          if (!proposal) throw new Error('Missing role proposal')
          const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
          const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
            input: { facts: evidence('Holds', 'Role') } },
            { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })
          const accepted = yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })
          expect(roleOf(accepted.state.roles, roleKey)).toMatchObject({ name: 'Writer' })
          const prior = [...accepted.state.proposals.values()].findLast(({ phase, subject }) =>
            phase._tag === 'Accepted' && subject.value._tag === 'Direction')
          const current = prior?.phase._tag === 'Accepted' && prior.subject.value._tag === 'Direction'
            ? { kind: 'Direction' as const, name: prior.subject.value.name, number: prior.phase.number }
            : undefined
          const selected = Schema.decodeUnknownSync(Direction)({
            ...direction,
            ...stagesAndRelations(direction, [
              { name: 'host', role: host.key },
              { name: 'pipeline', role: pipeline.key },
              { name: 'writer', role: roleKey },
            ]),
          })
          state = yield* acceptDirection(journal, accepted.state, selected, current)
          added = true
          break
        }
        case 'addWithoutAccept': {
          const key = ProposalKey.make('proposal:unreviewed')
          const line = { line: 'Proposal', key } as const
          const opened = yield* cliProposal(journal, state, { ...line, move: 'open', input: {
            subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: newRole,
          } })
          const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value: newRole, risk: { _tag: 'None' } } })
          const unreviewed = yield* Effect.result(cliProposal(journal, submitted.state, { ...line, move: 'accept', input: {} }))
          expect(unreviewed).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
          expect(roleOf(opened.state.roles, roleKey)).toBeUndefined()
          refusedAdd = true
          break
        }
        case 'staff': {
          const covered = yield* acceptStaffing(journal, state, coverAll(state))
          expect(rolesOf(covered).map(({ key }) => key)).toEqual(expect.arrayContaining([roleKey]))
          state = covered
          break
        }
        case 'send': {
          const key = roleFor(step.state.lastRole)
          const role = roleOf(state.roles, key)
          const task = TaskKey.make('task:witness-' + ++tasks)
          if (!role) {
            refusedSend = true
            break
          }
          if (staffOfKey(state, key)) {
            const sent = yield* send(journal, state.read, task, role)
            state = sent.state
            if (key === roleKey) sentNew = true
          } else {
            const refused = yield* Effect.result(send(journal, state.read, task, role))
            expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
            refusedSend = true
          }
          break
        }
        case 'remove': {
          const key = roleFor(step.state.lastRole)
          const remaining = rolesOf(state).map(({ key: item }) => item).filter((item) => item !== key)
          if (roleOf(state.roles, key) === undefined || remaining.length === 0) break
          const assigned = Schema.decodeUnknownSync(Staff)({ ...staff, roles: remaining,
            subagents: { _tag: 'Present', count: 2, model: staff.model, roles: remaining.filter((key) => key === 'role:host' || key === 'role:pipeline') } })
          const refused = yield* Effect.result(proposeStaffing(journal, state, {
            staff: new Map([[staff.key, assigned]]), subscriptions: new Map([[subscription.key, subscription]]),
          }, ProposalKey.make('proposal:omit-' + ++plans)))
          expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
          refusedRemove = true
          break
        }
        default: throw new Error('Unexpected witness action: ' + step.action)
      }
    }
    // No role ever leaves the map, however the attempt arrived.
    expect(rolesOf(state).map(({ key }) => String(key))).toEqual(expect.arrayContaining(['role:host', 'role:pipeline']))
    if (added) expect(roleOf(state.roles, roleKey)).toBeDefined()
    if (kind === 'success' || kind === 'fault') {
      expect(added && sentNew && refusedSend && refusedRemove).toBe(true)
    }
    if (kind === 'mutant') {
      // This mutant is the add-without-acceptance guard only; the real guards refuse it.
      expect(refusedAdd).toBe(true)
      expect(added).toBe(false)
      expect(sentNew).toBe(false)
      expect(roleOf(state.roles, roleKey)).toBeUndefined()
    }
    expect(state.tasks.size).toBeGreaterThan(0)
  }))),
), 30_000)

const staffOfKey = (project: Project, key: Of<typeof RoleKey>) =>
  projectStaff(project).some((member) => member.roles.includes(key))
