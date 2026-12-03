import { versionOf } from './version.ts'
import { Schema } from 'effect'
import { Command, Lines, Quote } from './evidence.ts'
import {
  ContextValue, ExampleText, FilePath, GitCommit, Goal, GuidanceText,
  Address, Name, QuestionText, RoleKey, Summary, type Of,
} from './values.ts'

export const Stage = Schema.Struct({
  name: Name, role: RoleKey, work: Goal,
  where: Schema.Union([
    Schema.TaggedStruct('Project', {}),
    Schema.TaggedStruct('File', { file: FilePath }),
    Schema.TaggedStruct('Passage', { file: FilePath, lines: Lines }),
  ]),
})
export const Fact = Schema.Struct({
  name: Schema.Literals(['System', 'Field', 'Language', 'Repository', 'Audience', 'Output']), value: ContextValue,
})
export const ScopeRole = Schema.Union([
  Schema.TaggedStruct('Anyone', {}),
  Schema.TaggedStruct('Role', { key: RoleKey }),
])
const Scope = Schema.Union([
  Schema.TaggedStruct('Everywhere', {}),
  Schema.TaggedStruct('Where', { role: ScopeRole, facts: Schema.Array(Fact) }),
])
const RuleExample = Schema.Union([Quote, Schema.TaggedStruct('MadeUp', { text: ExampleText })])
export const Rule = Schema.TaggedStruct('Rule', {
  name: Name, text: GuidanceText,
  verification: Schema.Union([
    Command,
    Schema.TaggedStruct('Prompt', { question: QuestionText, source: Quote }),
  ]),
  knownBreaks: Schema.Array(Quote),
  examples: Schema.Struct({
    holds: Schema.NonEmptyArray(RuleExample),
    breaks: Schema.NonEmptyArray(RuleExample),
  }),
})
export const Standard = Schema.TaggedStruct('Standard', {
  name: Name, text: GuidanceText, scope: Scope, rules: Schema.Array(Rule),
})
export const Direction = Schema.TaggedStruct('Direction', {
  source: Schema.Union([
    Schema.TaggedStruct('Local', {}),
    Schema.TaggedStruct('Company', { repository: Address.Repository, commit: GitCommit, folder: FilePath }),
  ]),
  name: Name, summary: Summary, text: GuidanceText, stages: Schema.NonEmptyArray(Stage), standards: Schema.Array(Standard),
})
export type Direction = Of<typeof Direction>
export const DirectionVersion = versionOf(Direction)
