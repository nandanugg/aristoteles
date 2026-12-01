import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { startChild } from '../../core/actions/staff-session.ts'
import { staffingRows } from '../../core/derived/project/staff-rows.ts'
import { hostRunningGroups, hostTaskGroups } from '../../core/state/host-review.ts'
import { create, open, session, staffInput, withJournal } from '../../src/store/project.probe.ts'
import { commandOutcomes, promptDirection, resultInput, taskKey, toWorking } from '../../src/store/task.probe.ts'

test('staff screen derives one row for each project role, including roles sharing staff', () =>
  withJournal(async (path) => {
    const committed = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      return yield* create(journal)
    })))
    const project = committed.state
    const rows = staffingRows(project)
    expect(rows.map(({ role }) => role.key)).toEqual([...project.roles.keys()])
    expect(new Set(rows.map(({ role }) => role.key)).size).toBe(project.roles.size)
    expect(rows.filter((row) => row._tag === 'Staffed').length).toBe(2)
  }))

test('a review assigned to staff with its own subagents is not a host group', () =>
  withJournal(async (path) => {
    const committed = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const working = yield* toWorking(journal, promptDirection)
      const reported = yield* staffInput(journal, {
        ...resultInput(working.state.read), read: working.state.read,
      })
      const queued = yield* commandOutcomes(journal, reported.state.read)
      return yield* startChild(journal, queued.state, taskKey, session, 'Review')
    })))
    const project = committed.state
    expect(project.tasks.get(taskKey)?.phase._tag).toBe('Reviewing')
    // The fixture's only staff is the host with two subagents: its review is its own, not a
    // hosted group, so neither half of the host derivation may list it.
    expect(hostRunningGroups(project)).toEqual([])
    expect(hostTaskGroups(project)).toEqual([])
  }))
