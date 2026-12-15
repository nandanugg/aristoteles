import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'
import { observeSession, readOpenProject } from '../../../core/actions/staff-session.ts'
import { AttemptNumber, Rationale, unsettledAttempt } from '../../../core/schema/project.ts'
import { open, ownerInput, session, withJournal } from '../../../src/store/project.probe.ts'
import { settingsValue } from '../../../src/store/proposal.probe.ts'
import { artifactQuote, promptDirection, taskKey, toWorking } from '../../../src/store/task.probe.ts'
import { runProjectCli } from '../project.ts'

test('the CLI drop command with --file settles an unsettled dropped task and exits 0', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal, promptDirection, settingsValue(0))).state
    const requested = (yield* ownerInput(journal, {
      read: working.read, line: 'Task', key: taskKey, move: 'drop',
      input: { why: Rationale.make('The task is no longer needed.') },
    })).state
    const dropped = (yield* observeSession(journal, requested, session.key, 'Ended')).state
    const before = dropped.tasks.get(taskKey)
    if (before?.phase._tag !== 'Dropped' || unsettledAttempt(before) !== AttemptNumber.make(1))
      throw new Error('Expected an unsettled dropped task')

    const foundFile = join(dirname(dirname(path)), 'found.yaml')
    writeFileSync(foundFile, Bun.YAML.stringify({ _tag: 'Finished', evidence: [artifactQuote] }))
    const out: string[] = []
    const err: string[] = []
    const status = yield* Effect.promise(() => runProjectCli(
      ['drop', taskKey, '--on=' + dropped.read, '--file=' + foundFile, '--noguide'],
      {
        cwd: dirname(dirname(path)), env: {}, isTTY: true,
        out: (line) => out.push(line), err: (line) => err.push(line),
      },
    ))
    expect(status).toBe(0)
    expect(err).toEqual([])
    const after = yield* readOpenProject(journal)
    const settled = after.tasks.get(taskKey)!
    expect(settled.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'Finished' } })
    expect(unsettledAttempt(settled)).toBeUndefined()
  }))),
))
