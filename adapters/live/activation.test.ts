// Unit tests of live project activation recovery.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { projectActivationFiles, projectActivationOperations, resumeProjectActivation } from './activation.ts'
import { agree, approvedText, readyActivation } from '../../src/store/project-activation.probe.ts'
import { open, withJournal } from '../../src/store/project.probe.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { Rationale, ReadPosition } from '../../core/schema/project.ts'

test('resumeProjectActivation rollback after returning to Onboarding is refused with WrongMove without appending another Project.back', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const f = yield* readyActivation(path)
    writeFileSync(join(f.directory, 'CLAUDE.md'), approvedText)
    const files = yield* projectActivationFiles(f.directory)
    yield* agree(f.journal, f.project, files)
    yield* f.operations.mark
    yield* f.operations.rollback(Rationale.make('The owner canceled activation.'))
    const journal = yield* open(path)
    const operations = projectActivationOperations(f.directory, journal, f.provider)
    yield* resumeProjectActivation(journal, operations, 'rollback')
    const after = yield* readOpenProject(journal)
    expect(after.phase._tag).toBe('Onboarding')
    const before = after.read
    const again = yield* Effect.result(resumeProjectActivation(journal, operations, 'rollback'))
    expect(again).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    expect((yield* readOpenProject(journal)).read).toBe(before)
    expect((yield* journal.eventsAfter(before)).filter((event) =>
      event.line === 'Project' && event.move === 'back')).toHaveLength(0)
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).filter((event) =>
      event.line === 'Project' && event.move === 'back')).toHaveLength(2)
  })))), 60_000)
