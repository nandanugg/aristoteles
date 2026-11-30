import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { staffingRows } from './app/model.ts'
import { create, open, withJournal } from '../../src/store/project.probe.ts'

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
