import { expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import { open, staffInput, withJournal } from '../../src/store/project.probe.ts'
import { resultInput, taskKey, toWorking } from '../../src/store/task.probe.ts'
import {
  ActEvent, ProjectEvent, ProposalEvent, QuestionEvent, ReadPosition, SessionEvent, StoredEvent, TaskEvent,
  actLine, projectLine, proposalLine, questionLine, sessionLine, taskLine, type Task,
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
      for (const [move, edge] of Object.entries<{ readonly to: readonly string[] }>(state.moves)) {
        declared.push(from + '.' + move)
        expect(edge.to.length).toBeGreaterThan(0)
        expect(new Set(edge.to).size).toBe(edge.to.length)
        for (const to of edge.to) expect(Object.hasOwn(table, to)).toBe(true)
        if (move === 'next') expect(edge.to).not.toContain(from)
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
// no move is terminal and owes nobody, and every move names the party that takes it.
test('every waiting state names its owner and offers a move', () => {
  const lines = [projectLine, taskLine, sessionLine, proposalLine, questionLine, actLine] as const
  for (const table of lines) {
    for (const [, state] of Object.entries(table)) {
      const moves = Object.entries<{ readonly to: readonly string[]; readonly owes?: string }>(state.moves)
      if (state.owes !== 'None') expect(moves.length).toBeGreaterThan(0)
      if (moves.length === 0) expect(state.owes).toBe('None')
      for (const [, edge] of moves) {
        const owes = edge.owes ?? state.owes
        expect(owes).not.toBe('None')
      }
    }
  }
})

test('line guard refuses a cross-line write and a next that never advances', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: before } = yield* toWorking(journal)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0))))).toEqual(before)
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
