import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { readTrace, registeredChecks } from './driver.ts'

const root = resolve(import.meta.dir, '../../../..')
const kinds = ['success', 'fault', 'mutant'] as const
const fixture = (check: string, kind: typeof kinds[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
const stateOf = (check: string, kind: typeof kinds[number]) => fixture(check, kind).states.map(({ state }) => state)
const mapOf = (value: unknown) => {
  if (!(value instanceof Map)) throw new Error('Expected an ITF map')
  return value
}
const blocked = (state: Readonly<Record<string, unknown>>) =>
  [...(mapOf(state.phase) as ReadonlyMap<string, unknown>).values()].includes('Blocked')
const heldWhileWaiting = (state: Readonly<Record<string, unknown>>) => {
  const holds = mapOf(state.holds)
  const status = mapOf(state.status)
  return [...status].flatMap(([holder, phase]) =>
    phase === 'Waiting' && holds.get(holder) !== 'Empty'
      ? [{ holder: String(holder), holds: holds.get(holder) }] : [])
}
const holdsGroup = (state: Readonly<Record<string, unknown>>, holder: string) => {
  const holding = mapOf(state.holds).get(holder)
  return typeof holding === 'object' && holding !== null && 'tag' in holding &&
    holding.tag === 'Holds' && holding.value === 'Group'
}
const stuckAndShown = (state: Readonly<Record<string, unknown>>) => {
  const shown = state.shown as ReadonlyArray<readonly [string, string]>
  return [...(mapOf(state.stuck) as ReadonlyMap<string, unknown>)].flatMap(([task, stuck]) =>
    typeof stuck === 'object' && stuck !== null && 'tag' in stuck && stuck.tag === 'Stuck'
      ? [{ task: String(task), reason: (stuck as unknown as { readonly value: string }).value,
          shown: shown.some(([at, why]) => at === String(task) && why === (stuck as unknown as { readonly value: string }).value) }]
      : [])
}

// holdWhileWaiting: the good witnesses never hold a resource while waiting; the mutant does,
// with the same holder's real (non-empty) hold still in place. The fault witness crashes
// Second while it holds the resource First waits for, and the crash releases it.
test('holdWhileWaiting witnesses (success, fault, mutant)', () => {
  const check = 'holdWhileWaiting'
  expect(registeredChecks(root)).toContain(check)
  expect(new Set(kinds.map((kind) => fixture(check, kind).modelRevision)).size).toBe(1)
  for (const kind of ['success', 'fault'] as const)
    for (const state of stateOf(check, kind)) expect(heldWhileWaiting(state)).toEqual([])
  const broken = stateOf(check, 'mutant').flatMap(heldWhileWaiting)
  expect(broken.length).toBeGreaterThan(0)
  // The mutant waits while it still holds a slot/group/guard, not while empty.
  expect(broken.every(({ holds }) =>
    typeof holds === 'object' && holds !== null && 'tag' in holds && holds.tag === 'Holds')).toBe(true)
  // The good fault is causal: First waits empty for Group, Second crashes holding Group, and
  // First is served Group only after that crash. The parent comment names this order.
  const states = fixture(check, 'fault').states
  const crash = states.findIndex(({ action, state }) =>
    action === 'crash' && (state.crashed as readonly string[]).includes('Second'))
  expect(crash).toBeGreaterThan(-1)
  expect(states.slice(0, crash).some(({ state }) =>
    mapOf(state.status).get('First') === 'Waiting' && mapOf(state.needs).get('First') === 'Group' &&
      mapOf(state.holds).get('First') === 'Empty')).toBe(true)
  expect(states[crash]!.state.released).toContain('Group')
  expect(states.findIndex(({ action, state }) => action === 'serve' && holdsGroup(state, 'First')))
    .toBeGreaterThan(crash)
})

// holdCrashRelease: the split's own fault is the crash release of the resource First waits for.
test('holdCrashRelease witnesses (success, fault, mutant)', () => {
  const check = 'holdCrashRelease'
  expect(registeredChecks(root)).toContain(check)
  expect(new Set(kinds.map((kind) => fixture(check, kind).modelRevision)).size).toBe(1)
  for (const kind of ['success', 'fault'] as const)
    for (const state of stateOf(check, kind)) expect(heldWhileWaiting(state)).toEqual([])
  const states = fixture(check, 'fault').states
  const crash = states.findIndex(({ action, state }) =>
    action === 'crash' && (state.crashed as readonly string[]).includes('Second'))
  expect(crash).toBeGreaterThan(-1)
  expect(states[crash]!.state.released).toContain('Group')
  expect(states.slice(0, crash).some(({ state }) =>
    mapOf(state.status).get('First') === 'Waiting' && mapOf(state.needs).get('First') === 'Group' &&
      mapOf(state.holds).get('First') === 'Empty')).toBe(true)
  expect(states.findIndex(({ action, state }) => action === 'serve' && holdsGroup(state, 'First')))
    .toBeGreaterThan(crash)
})

// noDeadEnds: every waiting state owes its move and every stuck task is shown; only the
// mutant moves a task into the state nobody owes. The good fault also records the refused
// Blocked proposal, so the guard's positive branch is observable.
test('noDeadEnds witnesses (success, fault, mutant)', () => {
  const check = 'noDeadEnds'
  expect(registeredChecks(root)).toContain(check)
  expect(new Set(kinds.map((kind) => fixture(check, kind).modelRevision)).size).toBe(1)
  for (const kind of ['success', 'fault'] as const)
    for (const state of stateOf(check, kind)) {
      expect(blocked(state)).toBe(false)
      expect(stuckAndShown(state).every((stuck) => stuck.shown)).toBe(true)
    }
  expect(stateOf(check, 'fault').some((state) =>
    (state.refused as readonly string[]).includes('First'))).toBe(true)
  expect(stateOf(check, 'mutant').some(blocked)).toBe(true)
  // The mutant reaches the blocked state through the real line walk, not a separate action.
  expect(fixture(check, 'mutant').states.some(({ action, state }) => action === 'advance' && blocked(state))).toBe(true)
})

// stuckShown: the split's own claim is that every stuck task is shown with its reason.
test('stuckShown witnesses (success, fault, mutant)', () => {
  const check = 'stuckShown'
  expect(registeredChecks(root)).toContain(check)
  expect(new Set(kinds.map((kind) => fixture(check, kind).modelRevision)).size).toBe(1)
  for (const kind of ['success', 'fault'] as const)
    for (const state of stateOf(check, kind)) {
      expect(blocked(state)).toBe(false)
      expect(stuckAndShown(state).every((stuck) => stuck.shown)).toBe(true)
    }
  expect(stateOf(check, 'fault').some((state) =>
    (state.refused as readonly string[]).includes('First'))).toBe(true)
  expect(stateOf(check, 'mutant').some((state) =>
    stuckAndShown(state).some((stuck) => !stuck.shown))).toBe(true)
})
