import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { Effect, Result, Schema } from 'effect'
import { readOpenProject } from '../../../actions/staff-session.ts'
import {
  OptionIndex, Direction, taskCommandRules, type CommandOutcome, type CommandOutput, type Of, type Project,
} from '../../../schema/project.ts'
import type { CommandRecord, Journal } from '../../../services/project.ts'
import { open, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { promptDirection, resultInput, taskKey, toWorking } from '../../../../src/store/task.probe.ts'
import { runTaskCommands } from '../../../effects/project-commands.ts'
import { liveTaskCommands } from '../../../../adapters/live/task-commands.ts'
import { integer, readTrace } from './driver.ts'
import { picked, type Plain } from './itf.probe.ts'

const kinds = ['success', 'fault', 'mutant'] as const
type Kind = typeof kinds[number]
const traceOf = (check: string, kind: Kind) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
// Two command rules in a fixed order. Each writes one line, so the review can tell a
// reused capture from a re-run command.
const commandDirection = (first: string, second: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [
      { ...standard.rules[0]!, name: 'A', text: 'The first command passes.', verification: { _tag: 'Command', text: first } },
      { ...standard.rules[0]!, name: 'B', text: 'The second command passes.', verification: { _tag: 'Command', text: second } },
    ],
  })),
})
const twoCommands = () => commandDirection('printf "one\\n" >> runs', 'printf "two\\n" >> runs')
const commandOf = (receipt: CommandRecord) => {
  const verification = receipt.rule.verification
  if (verification._tag !== 'Command') throw new Error('Expected a command rule')
  return verification
}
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
const count = (items: readonly number[], rule: number) => items.filter((entry) => entry === rule).length
const runOutcome = (receipt: CommandRecord, evidence: Of<typeof CommandOutput>) =>
  ({ _tag: evidence.exit === 0 ? 'Holds' : 'Breaks', evidence: { ...evidence, source: { _tag: 'None' }, target: { _tag: 'None' } }, criterion: receipt.rule }) as CommandOutcome
const lines = (directory: string) => {
  try { return readFileSync(join(directory, 'runs'), 'utf8').trim().split('\n').filter(Boolean).length }
  catch { return 0 }
}

// The capture traces separate the command's run from its durable save. The replay uses
// the shipped receipt store: execute reserves and runs (the outcome is held), save writes
// it, and a process death releases the guard. A restart re-reads the journal: a saved
// capture is reused, an unsaved run is gone. The mutant restarts as if its captures were
// gone, saves rule 2 a second time and counts two captures; the runtime reuses the one
// durable capture instead.
type Capture = { phase: string; captures: number[]; appends: number[]; crashed: boolean; interrupted: boolean }
const captureModel = (state: Readonly<Record<string, Plain>>): Capture => {
  if (!Array.isArray(state.captures) || !Array.isArray(state.appends))
    throw new Error('The capture trace is missing its lists')
  const phase = state.phase
  if (phase !== 'ReadyToReview' && phase !== 'Reviewing') throw new Error('Unexpected capture phase')
  return {
    phase, captures: state.captures.map(integer), appends: state.appends.map(integer),
    crashed: state.crashed === true, interrupted: state.interrupted === true,
  }
}
for (const kind of kinds) test('command capture witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const check = 'commandCapture'
    const trace = traceOf(check, kind)
    const directory = dirname(path)
    writeFileSync(join(directory, 'artifact'), '7')
    const journal = yield* open(path)
    const commands = liveTaskCommands(directory)
    const working = yield* toWorking(journal, twoCommands())
    yield* staffInput(journal, resultInput(working.state.read))
    const receipts = receiptsFor(journal, yield* readOpenProject(journal))
    const receipt = (rule: number) => {
      const found = receipts[rule - 1]
      if (!found) throw new Error('Unknown command rule ' + rule)
      return found
    }
    const held = new Map<number, { receipt: CommandRecord; outcome: CommandOutcome; release: Effect.Effect<void> }>()
    const runs: number[] = []
    const reused: number[] = []
    const appends: number[] = []
    let previous = captureModel(trace.states[0]!.state)
    expect(previous).toMatchObject({ phase: 'ReadyToReview', captures: [], appends: [] })
    for (const step of trace.states.slice(1)) {
      const expected = captureModel(step.state)
      switch (step.action) {
        case '': break
        case 'execute': {
          const rule = integer(picked(step.picks.rule))
          const current = yield* commands.read(receipt(rule))
          if (current._tag === 'Captured') {
            if (kind !== 'mutant') throw new Error('Production ignored a live capture')
            reused.push(rule)
            break
          }
          const reserved = yield* Effect.result(commands.reserve(receipt(rule)))
          if (Result.isFailure(reserved)) throw new Error(reserved.failure.why)
          if (reserved.success._tag === 'Exists') {
            const settled = yield* commands.read(receipt(rule))
            if (settled._tag === 'Captured') { reused.push(rule); break }
            throw new Error('Another runner is executing the command')
          }
          const evidence = yield* commands.run(commandOf(receipt(rule)))
          held.set(rule, { receipt: receipt(rule), outcome: runOutcome(receipt(rule), evidence), release: reserved.success.release })
          runs.push(rule)
          break
        }
        case 'save': {
          const rule = integer(picked(step.picks.rule))
          const item = held.get(rule)
          if (!item) {
            // A restarted runner that believes an unsaved run is gone. The journal still
            // holds the capture, so the save is an idempotent no-op, not a second capture.
            if (kind !== 'mutant') throw new Error('Production lost a permitted run')
            const capture = yield* commands.read(receipt(rule))
            if (capture._tag !== 'Captured') throw new Error('Expected a saved capture to reuse')
            yield* commands.save(receipt(rule), capture.outcome)
            reused.push(rule)
            break
          }
          yield* commands.save(item.receipt, item.outcome)
          yield* item.release
          held.delete(rule)
          break
        }
        case 'crash': {
          // The runner dies: its guards are released and its unsaved replies are lost.
          for (const item of held.values()) yield* item.release
          held.clear()
          break
        }
        case 'restart': break
        case 'appendReview': {
          const rule = integer(picked(step.picks.rule))
          const capture = yield* commands.read(receipt(rule))
          if (capture._tag !== 'Captured') throw new Error('The review read a command with no capture')
          appends.push(rule)
          break
        }
        case 'startReview': {
          if (kind === 'mutant') throw new Error('The mutant trace does not open its review')
          const before = runs.length
          const committed = yield* runTaskCommands(journal, taskKey, commands)
          const phase = committed.state.tasks.get(taskKey)?.phase
          if (phase?._tag !== 'Reviewing') throw new Error('Expected the task to reach Reviewing')
          expect(runs.length).toBe(before)
          expect(phase.outcomes.map((outcome) => String(outcome.criterion.name))).toEqual(['A', 'B'])
          break
        }
        default: throw new Error('Unknown command capture action: ' + step.action)
      }
      if (step.action === 'save') {
        const rule = integer(picked(step.picks.rule))
        const capture = yield* commands.read(receipt(rule))
        const actual = capture._tag === 'Captured' ? 1 : 0
        const expectedForRule = count(expected.captures, rule)
        if (kind === 'mutant' && expectedForRule > 1) {
          // The model counts a second capture for rule 2; the journal keeps one.
          expect(expectedForRule).toBe(2)
          expect(actual).toBe(1)
          expect(reused).toContain(rule)
          expect(runs.filter((entry) => entry === rule).length).toBe(2)
          return
        }
        expect(capture._tag).toBe('Captured')
        expect(actual).toBe(1)
      }
      if (expected.crashed === false && previous.crashed === true) {
        // A restart re-reads the journal; every saved capture is still there.
        for (const rule of previous.captures) expect((yield* commands.read(receipt(rule)))._tag).toBe('Captured')
      }
      previous = expected
    }
    if (kind === 'mutant') throw new Error('The capture mutant never saved a second capture')
    expect(previous.phase).toBe('Reviewing')
    expect(previous.captures.sort()).toEqual([1, 2])
    expect(appends.sort()).toEqual([1, 2])
    expect([...new Set(runs)].sort()).toEqual([1, 2])
    expect(runs.length).toBe(trace.states.filter((step) => step.action === 'execute').length)
    expect(lines(directory)).toBe(runs.length)
  })))),
  30_000,
)

// The ordering traces record the durable receipt before the run. The replay's record step
// is the shipped reservation; execute is the shipped run and save; a process death leaves
// a recorded receipt for the restart, which runs it. The mutant runs a fresh receipt with
// no record first: production cannot save an effect without its reservation, so the
// model's effect-without-record state is unreachable.
type Ordering = { phase: string; records: number[]; effects: number[]; crashed: boolean; interrupted: boolean }
const orderingModel = (state: Readonly<Record<string, Plain>>): Ordering => {
  if (!Array.isArray(state.records) || !Array.isArray(state.effects))
    throw new Error('The ordering trace is missing its lists')
  const phase = state.phase
  if (phase !== 'ReadyToReview' && phase !== 'Reviewing') throw new Error('Unexpected ordering phase')
  return {
    phase, records: state.records.map(integer), effects: state.effects.map(integer),
    crashed: state.crashed === true, interrupted: state.interrupted === true,
  }
}
for (const kind of kinds) test('command ordering witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const check = 'commandOrdering'
    const trace = traceOf(check, kind)
    const directory = dirname(path)
    writeFileSync(join(directory, 'artifact'), '7')
    const journal = yield* open(path)
    const commands = liveTaskCommands(directory)
    const working = yield* toWorking(journal, twoCommands())
    yield* staffInput(journal, resultInput(working.state.read))
    const receipts = receiptsFor(journal, yield* readOpenProject(journal))
    const receipt = (rule: number) => {
      const found = receipts[rule - 1]
      if (!found) throw new Error('Unknown command rule ' + rule)
      return found
    }
    const held = new Map<number, { receipt: CommandRecord; release: Effect.Effect<void> }>()
    const runs: number[] = []
    let previous = orderingModel(trace.states[0]!.state)
    expect(previous).toMatchObject({ phase: 'ReadyToReview', records: [], effects: [] })
    for (const step of trace.states.slice(1)) {
      const expected = orderingModel(step.state)
      switch (step.action) {
        case '': break
        case 'record': {
          const rule = integer(picked(step.picks.rule))
          const reserved = yield* Effect.result(commands.reserve(receipt(rule)))
          if (Result.isFailure(reserved)) throw new Error(reserved.failure.why)
          if (reserved.success._tag !== 'Reserved') throw new Error('A fresh receipt was already recorded')
          held.set(rule, { receipt: receipt(rule), release: reserved.success.release })
          break
        }
        case 'execute': {
          const rule = integer(picked(step.picks.rule))
          const item = held.get(rule)
          if (!item && kind !== 'mutant') {
            // The process died after the record and before the run. The restart re-reads
            // the recorded receipt and runs it; the record still precedes the effect.
            if (!previous.records.includes(rule)) throw new Error('Production forgot a recorded command')
            const reserved = yield* Effect.result(commands.reserve(receipt(rule)))
            if (Result.isFailure(reserved)) throw new Error(reserved.failure.why)
            if (reserved.success._tag !== 'Reserved') throw new Error('Expected an unstarted receipt')
            const evidence = yield* commands.run(commandOf(receipt(rule)))
            yield* commands.save(receipt(rule), runOutcome(receipt(rule), evidence))
            yield* reserved.success.release
            runs.push(rule)
            break
          }
          if (!item) {
            // The model would run a fresh receipt and land an effect with no record. The
            // shipped save refuses without the durable reservation the run path writes.
            const evidence = yield* commands.run(commandOf(receipt(rule)))
            const saved = yield* Effect.result(commands.save(receipt(rule), runOutcome(receipt(rule), evidence)))
            expect(saved).toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
            const before = yield* commands.read(receipt(rule))
            expect(before).toEqual({ _tag: 'NotStarted' })
            // The real path reserves the receipt row first, then runs and saves.
            const reserved = yield* Effect.result(commands.reserve(receipt(rule)))
            if (Result.isFailure(reserved)) throw new Error(reserved.failure.why)
            if (reserved.success._tag !== 'Reserved') throw new Error('Expected an unstarted receipt')
            const external = yield* commands.run(commandOf(receipt(rule)))
            yield* commands.save(receipt(rule), runOutcome(receipt(rule), external))
            yield* reserved.success.release
            expect((yield* commands.read(receipt(rule)))._tag).toBe('Captured')
            expect(expected.records).toEqual([])
            expect(expected.effects).toEqual([rule])
            return
          }
          const evidence = yield* commands.run(commandOf(receipt(rule)))
          yield* commands.save(item.receipt, runOutcome(item.receipt, evidence))
          yield* item.release
          held.delete(rule)
          runs.push(rule)
          break
        }
        case 'crash': {
          for (const item of held.values()) yield* item.release
          held.clear()
          break
        }
        case 'restart': break
        case 'startReview': {
          if (kind === 'mutant') throw new Error('The mutant trace does not open its review')
          const before = runs.length
          const committed = yield* runTaskCommands(journal, taskKey, commands)
          const phase = committed.state.tasks.get(taskKey)?.phase
          if (phase?._tag !== 'Reviewing') throw new Error('Expected the task to reach Reviewing')
          expect(runs.length).toBe(before)
          expect(phase.outcomes.map((outcome) => String(outcome.criterion.name))).toEqual(['A', 'B'])
          break
        }
        default: throw new Error('Unknown command ordering action: ' + step.action)
      }
      if (expected.crashed === false && previous.crashed === true) {
        for (const rule of previous.effects) expect((yield* commands.read(receipt(rule)))._tag).toBe('Captured')
      }
      previous = expected
    }
    if (kind === 'mutant') throw new Error('The ordering mutant never ran a fresh receipt')
    expect(previous.phase).toBe('Reviewing')
    expect(previous.records.length).toBe(2)
    expect(previous.effects.sort()).toEqual([1, 2])
    expect(runs.sort()).toEqual([1, 2])
    expect(lines(directory)).toBe(2)
  })))),
  30_000,
)
