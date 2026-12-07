import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { taskLine } from '../../src/domain/project/events.ts'

// The wait line is the dead-end check's reading of the real task line. Its real rows are
// compared here, move by move, with the engine's taskLine; only the model-local Blocked
// overlay may exist beyond the engine's states. A future change to one table without the
// other fails this test.

const root = resolve(import.meta.dir, '../..')
const source = readFileSync(resolve(root, 'core/model/lines.qnt'), 'utf8')

type Edge = Readonly<{ to: string; by: string }>
type Row = Readonly<{ owes: string; moves: readonly Edge[] }>

const waitRows = (): ReadonlyMap<string, Row> => {
  const block = source.slice(
    source.indexOf('pure val waitLine: WaitPhase -> WaitRow = Map('),
    source.indexOf('pure def waitingIn(phase: WaitPhase)'),
  )
  const rows = new Map<string, Row>()
  const rowStart = /^\s{4}(\w+) -> \{ owes: (\w+), moves: Set\(/gmu
  for (const match of block.matchAll(rowStart)) {
    const phase = match[1]!
    const owes = match[2]!
    const tail = block.slice((match.index ?? 0) + match[0].length)
    const end = tail.indexOf(') }')
    if (end < 0) throw new Error('Unclosed wait row ' + phase)
    const moves = [...tail.slice(0, end).matchAll(/\{ to: (\w+), by: (\w+) \}/gu)]
      .map((move) => ({ to: move[1]!, by: move[2]! }))
      .filter((move) => move.to !== 'Blocked')
    rows.set(phase, { owes, moves })
  }
  return rows
}

const moveParties = (
  owes: string | Readonly<Record<string, string>> | undefined, fallback: string,
): readonly string[] => owes === undefined ? [fallback] : typeof owes === 'string' ? [owes] : Object.values(owes)

const engineRows = (): ReadonlyMap<string, Row> => {
  const rows = new Map<string, Row>()
  for (const [phase, row] of Object.entries(taskLine)) {
    if (phase === 'null') continue
    const moves = Object.entries(row.moves).flatMap(([name, move]) => {
      const parties = phase === 'Working' && name === 'drop'
        ? [...moveParties(move.owes, row.owes), 'Engine']
        : moveParties(move.owes, row.owes)
      return parties.flatMap((by) =>
        (move.to as readonly string[])
          // Requested.stopped only raises Budget for a Work target (Assignee), never Review (Reviewer).
          .filter((to) => !(phase === 'Requested' && name === 'stopped' && to === 'Raised' && by === 'Reviewer'))
          .map((to) => ({ to, by })))
    })
    const unique = moves.filter((move, index) =>
      moves.findIndex((other) => other.to === move.to && other.by === move.by) === index)
    rows.set(phase, { owes: row.owes, moves: unique })
  }
  return rows
}

const key = (edge: Edge) => edge.to + ' by ' + edge.by
const duty = (value: string) => value === 'None' ? 'NoDuty' : value

test('the wait line’s real rows match the engine task line', () => {
  const wait = waitRows()
  const engine = engineRows()
  expect([...wait.keys()].filter((phase) => phase !== 'Blocked').sort()).toEqual([...engine.keys()].sort())
  for (const [phase, row] of engine) {
    const actual = wait.get(phase)
    expect(actual).toBeDefined()
    expect(actual!.owes).toBe(duty(row.owes))
    expect(actual!.moves.map(key).sort()).toEqual(row.moves.map(key).sort())
  }
})

test('the wait line keeps only the model-local Blocked overlay beyond the engine states', () => {
  const wait = waitRows()
  expect([...wait.keys()].filter((phase) => !(phase in taskLine))).toEqual(['Blocked'])
  expect(wait.get('Blocked')).toEqual({ owes: 'NoDuty', moves: [] })
})
