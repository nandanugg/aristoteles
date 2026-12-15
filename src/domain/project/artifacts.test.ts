import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { artifactAdmissionProblem } from './artifacts.ts'
import { Direction, Named } from './direction.ts'
import { Evidence } from './evidence.ts'
import { Name } from './values.ts'

const stage = (name: string, role = 'role:host') => ({
  name, role, brief: 'Do the work.', where: { _tag: 'Project' as const },
})
const relation = (name: string, from: string, to: string) => ({
  name, from, to, kind: 'Completion' as const,
  summary: { lead: 'Hand work along.', points: ['The relation names what crosses the gap.'] },
  handsOver: 'Hand the result over.', expectsBack: 'Say whether the result holds.',
})

const directionWith = (
  artifacts: readonly { readonly name: string; readonly brief: string; readonly access: 'Read' | 'Write'; readonly count: 'One' | 'Many' }[],
) => Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction',
  source: { _tag: 'Local' },
  name: 'Write a document',
  summary: { lead: 'Write the document.', points: ['The result is reviewed.'] },
  brief: 'Write the document.',
  labels: [],
  artifacts,
  stages: [stage('Write'), stage('Review', 'role:pipeline')],
  relations: [relation('Write completion Review', 'Write', 'Review'), relation('Review completion Write', 'Review', 'Write')],
  standards: [],
})

const named = (name: string) =>
  Schema.decodeUnknownSync(Named)({ _tag: 'Named', name, instance: 'shared' })

const citing = (name: string) => Schema.decodeUnknownSync(Evidence)({
  source: { _tag: 'Artifact', name },
  observed: { _tag: 'Quote', file: 'output', lines: { first: 1, last: 1 }, text: '7' },
})

test('artifactAdmissionProblem refuses a write whose named artifact is not declared by the direction', () => {
  const direction = directionWith([
    { name: 'Source', brief: 'The source read', access: 'Read', count: 'Many' },
    { name: 'Ledger', brief: 'The ledger write', access: 'Write', count: 'One' },
  ])
  const problem = artifactAdmissionProblem(
    direction, named('Report'), [], [Name.make('Source'), Name.make('Ledger')], true,
  )
  expect(problem).toBeDefined()
  expect(String(problem)).toContain('name the artifact')
})

test('artifactAdmissionProblem refuses a write to an approved Read artifact naming Read', () => {
  const direction = directionWith([
    { name: 'Source', brief: 'The source read', access: 'Read', count: 'Many' },
  ])
  const problem = artifactAdmissionProblem(
    direction, named('Source'), [citing('Source')], [Name.make('Source')], true,
  )
  expect(problem).toBeDefined()
  expect(String(problem)).toContain('Read')
})

test('artifactAdmissionProblem admits a write naming and citing an approved Write artifact', () => {
  const direction = directionWith([
    { name: 'Source', brief: 'The source read', access: 'Read', count: 'Many' },
    { name: 'Ledger', brief: 'The ledger write', access: 'Write', count: 'One' },
  ])
  const problem = artifactAdmissionProblem(
    direction, named('Ledger'), [citing('Ledger')], [Name.make('Source'), Name.make('Ledger')], true,
  )
  expect(problem).toBeUndefined()
})
