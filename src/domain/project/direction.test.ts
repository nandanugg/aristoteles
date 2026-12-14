import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { Direction, Stage } from './direction.ts'

const stage = (name: string, role = 'role:host') => ({
  name, role, brief: 'Do the work.', where: { _tag: 'Project' as const },
})
const relation = (name: string, from: string, to: string, kind: 'Completion' | 'Delegation') => ({
  name, from, to, kind,
  summary: { lead: 'Hand work along.', points: ['The relation names what crosses the gap.'] },
  handsOver: 'Hand the result over.', expectsBack: 'Say whether the result holds.',
})
const completion = (from: string, to: string, name = `${from} completion ${to}`) =>
  relation(name, from, to, 'Completion')
const delegation = (from: string, to: string, name = `${from} delegation ${to}`) =>
  relation(name, from, to, 'Delegation')

const base = {
  _tag: 'Direction' as const,
  source: { _tag: 'Local' as const },
  name: 'Write a document',
  summary: { lead: 'Write the document.', points: ['The result is reviewed.'] },
  brief: 'Write the document.',
  facts: [],
  artifacts: [],
  stages: [stage('Write'), stage('Review', 'role:pipeline')],
  relations: [completion('Write', 'Review'), completion('Review', 'Write')],
  standards: [],
}
const decode = (value: unknown) => Schema.decodeUnknownSync(Direction)(value)

test('a Direction stage has a role and no reviewer, and its Completion names the reviewing stage', () => {
  const decoded = decode(base)
  expect(decoded.stages[0]).not.toHaveProperty('reviewer')
  expect(() => Schema.decodeUnknownSync(Stage, { onExcessProperty: 'error' })(
    { ...stage('Write'), reviewer: { _tag: 'Role', key: 'role:pipeline' } },
  )).toThrow()
})

test('a Direction refuses duplicate stage names', () => {
  expect(() => decode({
    ...base,
    stages: [stage('Write'), stage('Write', 'role:pipeline')],
    relations: [completion('Write', 'Write')],
  })).toThrow()
})

test('a Direction refuses a relation to a stage outside the direction', () => {
  expect(() => decode({
    ...base,
    stages: [stage('Write'), stage('Review', 'role:pipeline')],
    relations: [completion('Write', 'Review'), completion('Review', 'Ghost')],
  })).toThrow()
})

test('every stage needs exactly one outgoing Completion', () => {
  expect(() => decode({
    ...base,
    stages: [stage('Write'), stage('Review', 'role:pipeline')],
    relations: [completion('Write', 'Review')],
  })).toThrow()
  expect(() => decode({
    ...base,
    stages: [stage('Write'), stage('Review', 'role:pipeline'), stage('Check', 'role:maker')],
    relations: [
      completion('Write', 'Review'),
      completion('Write', 'Check', 'Second Write completion'),
      completion('Review', 'Write'),
    ],
  })).toThrow()
  expect(decode({
    ...base,
    stages: [stage('Write'), stage('Review', 'role:pipeline'), stage('Check', 'role:maker')],
    relations: [
      completion('Write', 'Review'),
      completion('Review', 'Check'),
      completion('Check', 'Write'),
      delegation('Write', 'Review'),
    ],
  }).relations).toHaveLength(4)
})

test('a Direction refuses a self relation', () => {
  expect(() => decode({
    ...base,
    relations: [completion('Write', 'Write'), completion('Review', 'Write')],
  })).toThrow()
  expect(() => decode({
    ...base,
    relations: [delegation('Write', 'Write'), completion('Review', 'Write')],
  })).toThrow()
})
