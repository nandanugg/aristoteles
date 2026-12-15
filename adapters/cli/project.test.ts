import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { Effect, Schema } from 'effect'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { runTaskCommands } from '../../core/effects/project-commands.ts'
import { Direction } from '../../core/schema/project.ts'
import { open, staffInput, withJournal } from '../../src/store/project.probe.ts'
import { promptDirection, resultInput, taskKey, toWorking } from '../../src/store/task.probe.ts'
import { liveTaskCommands } from '../live/task-commands.ts'
import { runProjectCli } from './project.ts'

const mixedDirection = (commandText: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [
      standard.rules[0]!,
      { ...standard.rules[0]!, name: 'Command check', brief: 'The command passes.', verification: { _tag: 'Command', text: commandText } },
    ],
  })),
})

test('work wait invokes ready-task command resumption to commit a captured command to Reviewing without re-running it', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, mixedDirection("printf 'once\\n' >> wait-count"))
    const reported = (yield* staffInput(journal, resultInput(working.state.read))).state
    const commands = liveTaskCommands(directory)
    const db = new Database(join(path, 'journal.db'))
    try {
      db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON project_event BEGIN SELECT RAISE(ABORT, 'lost write'); END")
      expect(yield* Effect.result(runTaskCommands(journal, taskKey, commands)))
        .toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
      db.exec('DROP TRIGGER interrupted')
      expect(yield* journal.eventsAfter(reported.read)).toEqual([])
      const printed: string[] = []
      const status = yield* Effect.promise(() => runProjectCli(['wait'], {
        cwd: directory, isTTY: true, env: { ...process.env },
        out: (text) => printed.push(text), err: (text) => printed.push(text),
      }))
      expect(status).toBe(0)
      const after = yield* readOpenProject(journal)
      expect(after.tasks.get(taskKey)?.phase).toMatchObject({
        _tag: 'Reviewing',
        assignment: { _tag: 'Waiting' },
        outcomes: [{ evidence: { observed: { _tag: 'CommandOutput', exit: 0, stdout: '' } } }],
      })
      expect(readFileSync(join(directory, 'wait-count'), 'utf8')).toBe('once\n')
    } finally { db.close() }
  })))), 30_000)
