// Every YAML example in guides/ is checked against the schema the command decodes. A drifted
// example fails this test instead of teaching a host the wrong input shape.
import { expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Schema } from 'effect'
import {
  Answer, AnswerKind, Assessment, Found, Brief, Direction, LaunchText, Markdown, Operation, Owner, PartitionDraft,
  ProposalSubmission, ProposalValue, QuestionKey, QuestionOwner, Rationale, RelayedActDraft, Rule,
  Staff, ReviewSubmission, OpeningRoles, Subscription, Summary, TaskDraft, TaskDraftWithPartition, TaskKey,
  TaskReviewFacts, WorkResult,
} from '../core/schema/project.ts'

const ROOT = resolve(import.meta.dir, '..')
const GUIDES = join(ROOT, 'guides')

// The optional aristoteles.yaml file: models.<name>.skills names a CLI skills folder.
const ProjectSkills = Schema.Struct({
  models: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ skills: Schema.optionalKey(Schema.String) }))),
})
const Opening = Schema.Struct({ owner: Owner, roles: OpeningRoles, staff: Staff, subscription: Subscription })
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
    expect(typeof value.reviewer, path + ' task reviewer').toBe('string')
  }
})
test('guide examples carry the new role, label, artifact, run and evidence shapes', () => {
  const examples = files(GUIDES).flatMap((path) => {
    const text = readFileSync(path, 'utf8')
    return [...text.matchAll(/```yaml\n([\s\S]*?)```/gu)].map((match) => {
      const body = match[1]
      const first = body.split('\n').find((line) => line.trim().length > 0)?.trim() ?? ''
      return { path, name: /^# schema: (\w+)$/u.exec(first)?.[1], value: Bun.YAML.parse(body) }
    })
  })
  const opening = examples.filter(({ name }) => name === 'Opening')
  expect(opening.length).toBeGreaterThan(0)
  for (const { path, value } of opening) {
    expect(value.roles, path + ' roles record').toHaveProperty('host')
    expect(value.roles, path + ' roles record').toHaveProperty('pipeline')
    expect(Array.isArray(value.roles.work), path + ' roles work list').toBe(true)
    for (const role of [value.roles.host, value.roles.pipeline, ...value.roles.work])
      expect('_tag' in role, path + ' role has no kind tag').toBe(false)
    expect('provider' in value.subscription, path + ' subscription has no provider').toBe(false)
  }
  const tasks = examples.filter(({ name }) => name === 'TaskDraft' || name === 'TaskDraftWithPartition')
  expect(tasks.length).toBeGreaterThan(0)
  for (const { path, value } of tasks) {
    expect('facts' in value, path + ' task has no facts').toBe(false)
    expect(Array.isArray(value.labels), path + ' task labels').toBe(true)
    expect('artifact' in value, path + ' task artifact').toBe(true)
    expect('run' in value, path + ' task run').toBe(true)
    for (const part of value.partition?.parts ?? []) {
      expect(typeof part.reviewer, path + ' part reviewer').toBe('string')
      expect(Array.isArray(part.labels), path + ' part labels').toBe(true)
      expect('artifact' in part, path + ' part artifact').toBe(true)
      expect('facts' in part, path + ' part has no facts').toBe(false)
      expect('run' in part, path + ' part has no run').toBe(false)
    }
  }
  const results = examples.filter(({ name }) => name === 'WorkResult')
  expect(results.length).toBeGreaterThan(0)
  for (const { path, value } of results) {
    expect('answer' in value, path + ' report answer').toBe(true)
    expect('summary' in value, path + ' report has no summary').toBe(false)
  }
  const reviewed = examples.filter(({ name }) => name === 'TaskReviewFacts' || name === 'Found')
  expect(reviewed.length).toBeGreaterThan(0)
  const checkEvidence = (evidence, where) => {
    expect(evidence, where + ' evidence').toHaveProperty('source')
    expect(evidence, where + ' evidence').toHaveProperty('observed')
    expect('_tag' in evidence.observed, where + ' observed has the tag').toBe(true)
  }
  for (const { path, name, value } of reviewed) {
    if (name === 'Found') for (const evidence of value.evidence) checkEvidence(evidence, path)
    else for (const outcome of value.outcomes) checkEvidence(outcome.evidence, path)
    for (const finding of value.findings ?? []) checkEvidence(finding.evidence, path)
  }
})
