import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { Deferred, Effect, Fiber, Result, Schema } from 'effect'
import { readOpenProject } from '../../../actions/staff-session.ts'
import {
  OptionIndex, Direction, taskCommandRules, type CommandOutcome, type Project,
} from '../../../schema/project.ts'
import type { CommandRecord, Journal } from '../../../services/project.ts'
import { readCommandCapture } from '../../../services/project.ts'
import { open, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { promptDirection, resultInput, taskKey, toWorking } from '../../../../src/store/task.probe.ts'
import { runTaskCommands } from '../../../effects/project-commands.ts'
import { liveTaskCommands } from '../../../../adapters/live/task-commands.ts'
import { readTrace, registeredChecks } from './driver.ts'
import { replayCommandRecovery } from './command.ts'

const kinds = ['success', 'fault', 'mutant'] as const
const traceOf = (kind: typeof kinds[number]) =>
  readTrace(join(import.meta.dir, 'traces', 'commandRecovery-' + kind + '.itf.json.gz'), 'commandRecovery', kind)
const commandDirection = (first: string, second: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [
      { ...standard.rules[0]!, name: 'A', brief: 'The first command passes.', verification: { _tag: 'Command', text: first } },
      { ...standard.rules[0]!, name: 'B', brief: 'The second command passes.', verification: { _tag: 'Command', text: second } },
    ],
  })),
})
const commandOf = (receipt: CommandRecord) => {
  const verification = receipt.rule.verification
  if (verification._tag !== 'Command') throw new Error('Expected a command rule')
  return verification
}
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
// The same slot the run path derives: equal rules are told apart by occurrence, so two
// distinct command rules both take slot 0 and the rule itself completes the identity.
const occurrences = (rules: ReturnType<typeof taskCommandRules>) => {
  const seen = new Map<string, number>()
  return rules.map((rule) => {
    if (rule.verification._tag !== 'Command') return 0
    const text = JSON.stringify(rule)
    const occurrence = seen.get(text) ?? 0
    seen.set(text, occurrence + 1)
    return occurrence
  })
}
const receiptsFor = (journal: Journal, project: Project) => {
  const task = project.tasks.get(taskKey)
  if (!task) throw new Error('Expected the task')
  const phase = task.phase
  if (phase._tag !== 'ReadyToReview') throw new Error('Expected a result awaiting review')
  const rules = taskCommandRules(project, task)
  const slots = occurrences(rules)
  return rules.flatMap((rule, index): CommandRecord[] => rule.verification._tag !== 'Command' ? [] : [{
    directory: journal.directory, database: journal.database,
    reportedIn: phase.result.reportedIn, slot: OptionIndex.make(slots[index]!), rule,
  }])
}

test('command recovery is registered with its witness fixtures', () => {
  const root = join(import.meta.dir, '../../../..')
  expect(registeredChecks(root)).toContain('commandRecovery')
  expect(new Set(kinds.map((kind) => traceOf(kind).modelRevision)).size).toBe(1)
})

for (const kind of kinds) test('command recovery witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const commands = liveTaskCommands(directory)
    const working = yield* toWorking(journal, commandDirection('cat output', 'cat output'))
    yield* staffInput(journal, resultInput(working.state.read))
    const receipts = receiptsFor(journal, yield* readOpenProject(journal))
    const held = new Map<number, { receipt: CommandRecord; release: Effect.Effect<void> }>()
    const effects: number[] = []
    const run = (rule: number) => {
      const item = held.get(rule)
      if (!item) throw new Error('Expected a live command run')
      return item
    }
    const trace = traceOf(kind)
    yield* Effect.promise(() => replayCommandRecovery(trace, kind, {
      start: async (rule) => {
        const receipt = receipts[rule - 1]!
        const reserved = await Effect.runPromise(Effect.result(commands.reserve(receipt)))
        if (Result.isFailure(reserved)) throw new Error(reserved.failure.why)
        if (reserved.success._tag === 'Exists') return 'Busy'
        held.set(rule, { receipt, release: reserved.success.release })
        effects.push(rule)
        return 'Started'
      },
      capture: async (rule) => {
        const { receipt, release } = run(rule)
        const evidence = await Effect.runPromise(commands.run(commandOf(receipt)))
        const outcome = { _tag: evidence.exit === 0 ? 'Holds' : 'Breaks', evidence: { source: { _tag: 'None' }, observed: evidence }, criterion: receipt.rule } as CommandOutcome
        await Effect.runPromise(commands.save(receipt, outcome))
        await Effect.runPromise(release)
        held.delete(rule)
      },
      loseReply: async (rule) => {
        const { receipt, release } = run(rule)
        await Effect.runPromise(commands.run(commandOf(receipt)))
        await Effect.runPromise(release)
        held.delete(rule)
      },
      startReview: async () => { await Effect.runPromise(runTaskCommands(journal, taskKey, commands)) },
      observe: async () => {
        const project = await Effect.runPromise(readOpenProject(journal))
        const phase = project.tasks.get(taskKey)?.phase._tag === 'Reviewing' ? 'Reviewing' as const : 'ReadyToReview' as const
        const entries = await Promise.all([...new Set(effects)].sort().map(async (rule) => {
          const capture = await Effect.runPromise(commands.read(receipts[rule - 1]!))
          return { rule, captured: capture._tag === 'Captured', running: held.has(rule) }
        }))
        return { phase, receipts: entries, effects: [...effects], overlap: false }
      },
    }))
  })))), 30_000)

// A second scheduler never starts the same command while the first is alive. Both calls
// use the shipped effect and the real journal receipt store; no authority is injected.
test('a second scheduler does not start a command under a live run guard', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, mixedDirection('printf "ran\\n" >> runs'))
    yield* staffInput(journal, resultInput(working.state.read))
    const commands = liveTaskCommands(directory)
    const first = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    let invocations = 0
    const paused = {
      ...commands,
      run: (command: Parameters<typeof commands.run>[0]) => Effect.gen(function* () {
        invocations++
        yield* Deferred.succeed(first, undefined)
        yield* Deferred.await(release)
        return yield* commands.run(command)
      }),
    }
    const a = yield* Effect.forkScoped(Effect.result(runTaskCommands(journal, taskKey, paused)))
    yield* Deferred.await(first)
    const b = yield* Effect.forkScoped(Effect.result(runTaskCommands(journal, taskKey, paused)))
    expect(yield* Fiber.join(b)).toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
    expect(invocations).toBe(1)
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(a)).toMatchObject({ _tag: 'Success' })
    expect(invocations).toBe(1)
    expect(readFileSync(join(directory, 'runs'), 'utf8')).toBe('ran\n')
  })))), 30_000)

// The guard is a lock row naming the runner and, while a command runs, its whole observation
// group. A runner process killed mid-run no longer owns the row, and the issued receipt is
// then run again (B20) once the observation group has ended.
test('a runner death releases the command run guard', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const root = join(import.meta.dir, '../../../..')
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, mixedDirection('printf "ran\\n" >> runs'))
    yield* staffInput(journal, resultInput(working.state.read))
    const [receipt] = receiptsFor(journal, yield* readOpenProject(journal))
    if (!receipt) throw new Error('Expected a command receipt')
    const child = Bun.spawn(['bun', '-e', `
      import { Effect } from 'effect'
      import { reserveCommandCapture } from ${JSON.stringify(join(root, 'src/files/project-commands.ts'))}
      const [dir, raw] = process.argv.slice(1)
      const receipt = JSON.parse(raw)
      receipt.database = new URL(receipt.database)
      receipt.directory = new URL(receipt.directory)
      const result = await Effect.runPromise(reserveCommandCapture(dir, receipt))
      console.log(result._tag === 'Reserved' ? 'HELD' : 'EXISTS')
      await new Promise((resolve) => setTimeout(resolve, 60000))
    `, directory, JSON.stringify(receipt)], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
    try {
      const reader = child.stdout.getReader()
      const decoder = new TextDecoder()
      let seen = ''
      yield* Effect.promise(async () => {
        while (!seen.includes('HELD') && !seen.includes('EXISTS')) {
          const { value, done } = await reader.read()
          if (done) break
          seen += decoder.decode(value)
        }
      })
      expect(seen).toContain('HELD')
      const commands = liveTaskCommands(directory)
      expect(yield* Effect.result(runTaskCommands(journal, taskKey, commands)))
        .toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
      expect(existsSync(join(directory, 'runs'))).toBe(false)
      child.kill('SIGKILL')
      yield* Effect.promise(() => child.exited)
      const committed = yield* runTaskCommands(journal, taskKey, commands)
      expect(committed.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing' })
      expect(yield* readCommandCapture(directory, receipt)).toMatchObject({ _tag: 'Captured' })
      expect(readFileSync(join(directory, 'runs'), 'utf8')).toBe('ran\n')
    } finally {
      child.kill('SIGKILL')
      yield* Effect.promise(() => child.exited)
    }
  })))), 30_000)
