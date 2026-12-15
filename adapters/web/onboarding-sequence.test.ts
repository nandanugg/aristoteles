import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { Direction, Role } from '../../core/schema/project.ts'
import { directionSequence } from './app/onboarding-sequence.ts'

const role = Schema.decodeUnknownSync(Role)({
  key: 'role:worker',
  name: 'Worker',
  icon: 'https://example.com/worker.svg',
})

const direction = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction',
  source: { _tag: 'Local' },
  name: 'Build',
  summary: { lead: 'Build the change.', points: ['Every change is checked.'] },
  brief: 'Deliver the change.',
  stages: [{
    name: 'Do',
    role: 'role:worker',
    brief: 'Make the change.',
    where: { _tag: 'Project' },
  }],
  relations: [],
  standards: [],
})

test('directionSequence returns its component VNode without running hooks as a plain function', () => {
  const props = { direction, directions: [direction], roles: [role] }
  let vnode: ReturnType<typeof directionSequence> | undefined
  expect(() => { vnode = directionSequence(props) }).not.toThrow()
  expect(typeof vnode?.type).toBe('function')
  expect(vnode?.type).toHaveProperty('name', 'DirectionSequence')
  expect(vnode?.props).toMatchObject(props)
})
