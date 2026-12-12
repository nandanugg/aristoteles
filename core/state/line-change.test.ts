import { expect, test } from 'bun:test'
import { journalGuidance } from '../services/project.ts'
import { Effect, Result, Schema } from 'effect'
import { open, staffInput, withJournal } from '../../src/store/project.probe.ts'
import { resultInput, taskKey, toWorking } from '../../src/store/task.probe.ts'
import {
  ActEvent, ProjectEvent, ProposalEvent, QuestionEvent, ReadPosition, SessionEvent, StoredEvent, TaskEvent,
  actLine, edge, line, projectLine, proposalLine, questionLine, sessionLine, taskLine, type Task,
} from '../schema/project.ts'
import { lineChange } from './line-change.ts'
import { applyEvent, fold } from './project.ts'

test('each stored event belongs to one edge and every declared move has a codec', () => {
  const lines = [
    ['Project', projectLine, ProjectEvent], ['Task', taskLine, TaskEvent], ['Session', sessionLine, SessionEvent],
    ['Proposal', proposalLine, ProposalEvent], ['Question', questionLine, QuestionEvent],
    ['Act', actLine, ActEvent],
  ] as const
  expect(StoredEvent.members).toHaveLength(lines.length)
  expect(new Set(StoredEvent.members)).toEqual(new Set(lines.map(([, , schema]) => schema)))
  for (const [line, table, schema] of lines) {
    const declared: string[] = []
    for (const [from, state] of Object.entries(table)) {
      for (const [move, edge] of Object.entries<{ readonly to: readonly string[] | ReadonlyMap<string, readonly string[]> }>(state.moves)) {
        declared.push(from + '.' + move)
        const groups = edge.to instanceof Map ? [...edge.to.values()] : [edge.to]
        expect(groups.length).toBeGreaterThan(0)
        for (const destinations of groups) {
          expect(destinations.length).toBeGreaterThan(0)
          expect(new Set(destinations).size).toBe(destinations.length)
          for (const to of destinations) expect(Object.hasOwn(table, to)).toBe(true)
          if (move === 'next') expect(destinations).not.toContain(from)
        }
      }
    }
    const coded = schema.members.map(({ fields }) => {
      const label = fields.line.ast
      const from = fields.from.ast
      const move = fields.move.ast
      if (label._tag !== 'Literal' || move._tag !== 'Literal' || (from._tag !== 'Literal' && from._tag !== 'Null'))
        throw new Error('Each event codec must name its line, source and move')
      expect(label.literal).toBe(line)
      return (from._tag === 'Null' ? 'null' : String(from.literal)) + '.' + String(move.literal)
    })
    expect(coded.sort()).toEqual(declared.sort())
  }
})

// B30: no dead ends. A phase that owes a party has at least one move out of it, a phase with
// no move is one of the ruled terminal states and owes nobody, and every move names the party
// that takes it. A zero-move phase that is not terminal is a dead end, even when it owes None.
type LineTable = Readonly<Record<string, {
  readonly owes: string
  readonly moves: Readonly<Record<string, {
    readonly to: readonly string[] | ReadonlyMap<string, readonly string[]>
    readonly owes?: string | ReadonlyMap<string, string>
  }>>
}>>
// The states that may legitimately have no move out. `Done` is not here: it keeps its back
// move to the engine, so it is not a zero-move state. `Dropped` is not here either: while
// its attempt's finding is missing it keeps the sender's settle move.
const terminalStates: Readonly<Record<string, ReadonlySet<string>>> = {
  Project: new Set(),
  Task: new Set(),
  Session: new Set(['Ended']),
  Question: new Set(['Answered', 'Dropped']),
  Proposal: new Set(['Accepted', 'Removed']),
  Act: new Set(['Applied', 'Declined']),
}

const lineProblems = (line: string, table: LineTable): string[] =>
  Object.entries(table).flatMap(([phase, state]) => {
    const moves = Object.entries(state.moves)
    const terminal = terminalStates[line]?.has(phase) === true
    const problems: string[] = []
    if (state.owes !== 'None' && moves.length === 0)
      problems.push(`${line}.${phase} owes ${state.owes} but has no move`)
    if (moves.length === 0 && !terminal)
      problems.push(`${line}.${phase} has no move and is not terminal`)
    for (const [move, edge] of moves) {
      const owes = edge.owes ?? state.owes
      const noParty = typeof owes === 'string'
        ? owes === 'None'
        : owes.size === 0 || [...owes.values()].some((party) => party === 'None')
      if (noParty) problems.push(`${line}.${phase}.${move} names no party`)
      const groups = edge.to instanceof Map ? [...edge.to.values()] : [edge.to]
      if (groups.length === 0 || groups.some((destinations) => destinations.length === 0))
        problems.push(`${line}.${phase}.${move} has no destination`)
      if (groups.some((destinations) => new Set(destinations).size !== destinations.length))
        problems.push(`${line}.${phase}.${move} repeats a destination`)
    }
    return problems
  })

const tables: Readonly<Record<string, LineTable>> = {
  Project: projectLine, Task: taskLine, Session: sessionLine, Proposal: proposalLine,
  Question: questionLine, Act: actLine,
}

test('every waiting state names its owner and offers a move', () => {
  for (const [line, table] of Object.entries(tables)) expect(lineProblems(line, table)).toEqual([])
})

// A proposed state with no owner and no move is a dead end, not a terminal state. The test
// keeps a permanent probe: adding `Stuck: { owes: 'None', moves: {} }` fails the same static
// rule the real line tables pass.
test('a non-terminal zero-move state is refused as a dead end', () => {
  const stuck = {
    ...taskLine,
    Stuck: { from: Schema.Literal('Stuck'), owes: 'None' as const, moves: {} },
  }
  expect(lineProblems('Task', taskLine)).toEqual([])
  expect(lineProblems('Task', stuck)).toEqual(['Task.Stuck has no move and is not terminal'])
  // A dropped task's one move is the sender's settle; a settled drop simply never takes it.
  expect(Object.entries(taskLine.Dropped.moves).map(([move, edge]) => [move, edge.owes])).toEqual([['drop', 'Sender']])
  // A Working stop's static duty follows its input tag (Drop -> Sender, Budget -> Engine).
  const stopOwes = taskLine.Working.moves.stop.owes
  if (!(stopOwes instanceof Map)) throw new Error('Working.stop owes a keyed party')
  expect(stopOwes.get('Drop')).toBe('Sender')
  expect(stopOwes.get('Budget')).toBe('Engine')
  // A Requested stop is the staff's; its reason decides the destination.
  expect(taskLine.Requested.moves.stopped.owes).toBe('Staff')
  expect(edge(taskLine, 'Requested', 'stopped', 'Dropped')).toBe('Allowed')
  expect(edge(taskLine, 'Requested', 'stopped', 'Raised')).toBe('Allowed')
  // A keyed duty/destination outside the move's own input tags fails to type-check.
  const illegalTable = () => line({
    Working: {
      from: Schema.Literal('Working'), owes: 'Assignee', moves: {
        stop: {
          to: ['Working'],
          input: Schema.Union([Schema.TaggedStruct('Drop', {}), Schema.TaggedStruct('Budget', {})]),
          // @ts-expect-error Review is not a tag of Working.stop's input
          owes: new Map([['Review', 'Sender'], ['Budget', 'Engine']] as const),
        },
      },
    },
  })
  expect(typeof illegalTable).toBe('function')
  // Genuine terminal states pass: each has no move, owes nobody, and is listed.
  for (const [line, terminal] of Object.entries(terminalStates))
    for (const phase of terminal) {
      const state = tables[line]![phase]!
      // Session.Ended keeps the owner's usage correction; it changes a measured fact, not the state.
      const moves = line === 'Session' && phase === 'Ended' ? ['report'] : []
      expect({ line, phase, moves: Object.keys(state.moves), owes: state.owes })
        .toEqual({ line, phase, moves, owes: 'None' })
    }
})

test('line guard refuses a cross-line write and a next that never advances', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: before } = yield* toWorking(journal)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(before)
    const committed = yield* staffInput(journal, resultInput(before.read))
    const { event } = committed
    const after = Result.getOrThrow(applyEvent(before, event))
    expect(after).toEqual(committed.state)
    expect(lineChange(before, after, event)).toBe('Allowed')

    const task = before.tasks.get(taskKey)!
    const stuck: Task = { ...task, changedIn: event.number }
    const wrongPhase = { ...after, tasks: new Map(after.tasks).set(taskKey, stuck) }
    expect(lineChange(before, wrongPhase, event)).toBe('Blocked')

    const proposal = [...after.proposals.values()][0]!
    const hiddenWrite = { ...after, proposals: new Map(after.proposals).set(proposal.key, {
      ...proposal, phase: { _tag: 'Removed' },
    }) }
    expect(lineChange(before, hiddenWrite, event)).toBe('Blocked')
    expect(lineChange(before, { ...after, changedIn: event.number }, event)).toBe('Blocked')
  })))))
