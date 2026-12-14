// Every YAML example in guides/ is checked against the schema the command decodes. A drifted
// example fails this test instead of teaching a host the wrong input shape.
import { expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Schema } from 'effect'
import {
  Answer, AnswerKind, Assessment, Found, Brief, Direction, LaunchText, Markdown, Operation, Owner, PartitionDraft,
  ProposalSubmission, ProposalValue, QuestionKey, QuestionOwner, Rationale, RelayedActDraft, Rule,
  Staff, ReviewSubmission, Roles, Subscription, Summary, TaskDraft, TaskDraftWithPartition, TaskKey,
  TaskReviewFacts, WorkResult,
} from '../core/schema/project.ts'

const ROOT = resolve(import.meta.dir, '..')
const GUIDES = join(ROOT, 'guides')

// The optional aristoteles.yaml file: models.<name>.skills names a CLI skills folder.
const ProjectSkills = Schema.Struct({
  models: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ skills: Schema.optionalKey(Schema.String) }))),
})
const Opening = Schema.Struct({ owner: Owner, roles: Roles, staff: Staff, subscription: Subscription })
const LaunchTemplate = Schema.Struct({ launch: LaunchText })
const QuestionDraft = Schema.Struct({ key: QuestionKey, owner: QuestionOwner, text: Markdown, expects: AnswerKind })
const Correction = Schema.Struct({ summary: Summary, brief: Brief, why: Rationale })
const TaskFile = (schema) =>
  Schema.Struct({ key: TaskKey, ...schema.fields })
const schemas = {
  Answer,
  AristoteleseYaml: ProjectSkills,
  Assessment,
  Correction,
  Direction,
  Found,
  LaunchTemplate,
  Opening,
  Operation,
  PartitionDraft,
  ProposalSubmission,
  ProposalValue,
  QuestionDraft,
  RelayedActDraft,
  ReviewSubmission,
  Rule,
  TaskDraft: TaskFile(TaskDraft),
  TaskDraftWithPartition: TaskFile(TaskDraftWithPartition),
  TaskReviewFacts,
  WorkResult,
}

const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name)
  return entry.isDirectory() ? files(path) : entry.name.endsWith('.md') ? [path] : []
})

test('every YAML example in guides/ decodes against its named real schema', () => {
  const examples = files(GUIDES).flatMap((path) => {
    const text = readFileSync(path, 'utf8')
    return [...text.matchAll(/```yaml\n([\s\S]*?)```/gu)].map((match) => {
      const body = match[1]
      const first = body.split('\n').find((line) => line.trim().length > 0)?.trim() ?? ''
      return { path, body, first }
    })
  })
  expect(examples.length).toBeGreaterThan(25)
  for (const { path, body, first } of examples) {
    const name = /^# schema: (\w+)$/u.exec(first)?.[1]
    expect(name, path + ' example starts with `# schema: <name>`').toBeString()
    const schema = schemas[name]
    expect(schema, path + ' names a known schema').toBeDefined()
    const parsed = Bun.YAML.parse(body)
    const value = name === 'ProposalSubmission' ? { read: 0, ...parsed } : parsed
    try {
      Schema.decodeUnknownSync(schema, { onExcessProperty: 'error' })(value)
    } catch (error) {
      throw new Error(path + ' example ' + name + ' does not decode: ' + String(error))
    }
  }
})

test('guide direction examples carry relations and task examples name a stage', () => {
  const examples = files(GUIDES).flatMap((path) => {
    const text = readFileSync(path, 'utf8')
    return [...text.matchAll(/```yaml\n([\s\S]*?)```/gu)].map((match) => {
      const body = match[1]
      const first = body.split('\n').find((line) => line.trim().length > 0)?.trim() ?? ''
      return { path, first, value: Bun.YAML.parse(body), name: /^# schema: (\w+)$/u.exec(first)?.[1] }
    })
  })
  const directions = examples.flatMap(({ path, name, value }) => {
    const candidates = name === 'Direction' ? [value]
      : name === 'ProposalSubmission' && value?.input?.value?._tag === 'Direction' ? [value.input.value]
        : name === 'ProposalValue' && value?._tag === 'Direction' ? [value] : []
    return candidates.map((candidate) => ({ path, candidate }))
  })
  expect(directions.length).toBeGreaterThan(0)
  for (const { path, candidate } of directions) {
    expect(Array.isArray(candidate.relations), path + ' direction relations').toBe(true)
    expect(candidate.relations.length, path + ' direction has relations').toBeGreaterThan(0)
    expect(candidate.stages.every((stage) => !('reviewer' in stage)), path + ' stages carry no reviewer').toBe(true)
  }
  const tasks = examples.filter(({ name }) => name === 'TaskDraft' || name === 'TaskDraftWithPartition')
  expect(tasks.length).toBeGreaterThan(0)
  for (const { path, value } of tasks) {
    expect(typeof value.stage, path + ' task stage').toBe('string')
    expect('role' in value, path + ' task has no role').toBe(false)
    expect('reviewer' in value, path + ' task has no reviewer').toBe(false)
  }
})
