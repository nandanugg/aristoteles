import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { dirname, join } from 'node:path'
import { create, open, withJournal } from '../../src/store/project.probe.ts'
import { activateTasks } from '../../src/store/task.probe.ts'

test('opening another project in a folder is refused while a project is onboarding, then allowed after activation', () =>
  withJournal((pathA) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const folder = dirname(dirname(pathA))
    const a = yield* open(pathA)
    const openedA = yield* create(a)
    expect(openedA.state.phase._tag).toBe('Onboarding')
    const b = yield* open(join(folder, '.work', 'b'))
    const refused = yield* Effect.result(create(b))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (refused._tag === 'Failure')
      expect(String(refused.failure.why)).toBe(
        `${folder} is onboarding in test; open after it activates.`)
    const activeA = yield* activateTasks(a, openedA.state)
    expect(activeA.phase._tag).not.toBe('Onboarding')
    const openedB = yield* create(b)
    expect(openedB.state.phase._tag).toBe('Active')
  }))),
))
