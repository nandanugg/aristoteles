import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { journalGuidance } from '../../core/services/project.ts'
import { create, open, withJournal } from '../../src/store/project.probe.ts'
import { activateTasks } from '../../src/store/task.probe.ts'
import { approvedVersions } from './app/project-activation.ts'

// A picked Direction or Staffing value that the shared store no longer holds is not an empty
// approved set: the activation card names it as missing instead of drawing nothing.
test('missing guidance reads as missing, not an empty approved set', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state)
    expect(approvedVersions(active, journalGuidance(journal).snapshot(), active.phase)).not.toBeNull()
    expect(approvedVersions(active, new Map(), active.phase)).toBeNull()
  }))),
))
