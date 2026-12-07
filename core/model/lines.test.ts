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

const engineRows = (): ReadonlyMap<string, Row> => {
  const rows = new Map<string, Row>()
  for (const [phase, row] of Object.entries(taskLine)) {
    if (phase === 'null') continue
    const moves = Object.entries(row.moves).flatMap(([name, move]) => {
      const owes: string | ReadonlyMap<string, string> = move.owes ?? row.owes
      const to = move.to as readonly string[] | ReadonlyMap<string, readonly string[]>
      if (typeof owes === 'string') {
        const destinations: readonly string[] = to instanceof Map ? [...to.values()].flat() : (to as readonly string[])
        return destinations.map((destination) => ({ to: destination, by: owes }))
      }
      if (to instanceof Map) {
        const missing = [...owes.keys()].filter((tag) => !to.has(tag))
        const extra = [...to.keys()].filter((tag) => !owes.has(tag))
        if (missing.length || extra.length)
          throw new Error(`${phase}.${name} keyed owes/to mismatch: missing=[${missing.join(',')}] extra=[${extra.join(',')}]`)
      }
      return [...owes.entries()].flatMap(([tag, by]) => {
        const destinations: readonly string[] = to instanceof Map ? to.get(tag)! : (to as readonly string[])
        return destinations.map((destination) => ({ to: destination, by }))
      })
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
