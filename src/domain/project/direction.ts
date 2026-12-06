import { versionOf } from './version.ts'
import { Effect, Schema } from 'effect'
import { Command, Lines, Quote } from './evidence.ts'
import {
  Address, BudgetMinutes, ContextValue, ExampleText, FilePath, GitCommit, Goal, GuidanceText,
  Name, PositiveTokens, QuestionText, Rationale, RoleKey, Summary, type Of,
} from './values.ts'

// Who reviews a stage: the AI staff serving a role, or the project's owner.
export const Reviewer = Schema.Union([
  Schema.TaggedStruct('Role', { key: RoleKey }),
  Schema.TaggedStruct('Owner', {}),
])
export type Reviewer = Of<typeof Reviewer>
export const Stage = Schema.Struct({
  name: Name, role: RoleKey, reviewer: Reviewer, work: Goal,
  where: Schema.Union([
    Schema.TaggedStruct('Project', {}),
    Schema.TaggedStruct('File', { file: FilePath }),
    Schema.TaggedStruct('Passage', { file: FilePath, lines: Lines }),
  ]),
})
// A run fact's budget is the only fact value that is not one word: each dimension is either
// Unlimited (absent) or a positive Limited limit. At least one dimension must be Limited.
export const TokenBudget = Schema.Union([
  Schema.TaggedStruct('Unlimited', {}),
  Schema.TaggedStruct('Limited', { max: PositiveTokens }),
])
export type TokenBudget = Of<typeof TokenBudget>
export const MinuteBudget = Schema.Union([
  Schema.TaggedStruct('Unlimited', {}),
  Schema.TaggedStruct('Limited', { max: BudgetMinutes }),
])
export type MinuteBudget = Of<typeof MinuteBudget>
export const Budget = Schema.Struct({
  tokens: TokenBudget,
  minutes: MinuteBudget,
}).check(Schema.makeFilter(({ tokens, minutes }) => tokens._tag === 'Limited' || minutes._tag === 'Limited'))
export type Budget = Of<typeof Budget>
export const Fact = Schema.Struct({ name: Name, value: Schema.Union([ContextValue, Budget]) })
export type Fact = Of<typeof Fact>
// One wording for a fact value, for every surface that prints a fact beside its name.
export const factValueWords = (value: Fact['value']): Of<typeof ContextValue> => {
  if (typeof value === 'string') return ContextValue.make(value)
  const tokens = value.tokens._tag === 'Limited' ? `${value.tokens.max} tokens` : 'unlimited tokens'
  const minutes = value.minutes._tag === 'Limited' ? `${value.minutes.max}m` : 'unlimited minutes'
  return ContextValue.make(`${tokens}, ${minutes}`)
}
// A target is declared by the Direction like a fact: what it is, whether this project may
// read or write it, and whether it names one target or many. The owner approves the set at
// activation; a task names its target through a fact.
export const Target = Schema.Struct({
  name: Name, summary: Summary,
  access: Schema.Literals(['Read', 'Write']),
  count: Schema.Literals(['One', 'Many']),
})
export type Target = Of<typeof Target>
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
const declaredNameSet = (direction: {
  readonly facts: readonly Of<typeof Name>[]
  readonly targets: readonly { readonly name: Of<typeof Name> }[]
}): ReadonlySet<Of<typeof Name>> =>
  new Set([...direction.facts, ...direction.targets.map(({ name }) => name)])

export const Direction = Schema.TaggedStruct('Direction', {
  source: Schema.Union([
    Schema.TaggedStruct('Local', {}),
    Schema.TaggedStruct('Company', { repository: Address.Repository, commit: GitCommit, folder: FilePath }),
  ]),
  name: Name, summary: Summary, text: GuidanceText,
  facts: Schema.Array(Name).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  targets: Schema.Array(Target).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  stages: Schema.NonEmptyArray(Stage), standards: Schema.Array(Standard),
}).check(Schema.makeFilter((direction) =>
  new Set(direction.facts).size === direction.facts.length &&
  new Set(direction.targets.map(({ name }) => name)).size === direction.targets.length &&
  direction.standards.every((standard) => standard.scope._tag !== 'Where' ||
    standard.scope.facts.every((fact) => declaredNameSet(direction).has(fact.name)))))
export type Direction = Of<typeof Direction>
// The names a task may use and a Standard may scope by: declared facts and declared targets.
export const declaredNames = (direction: Direction): ReadonlySet<Of<typeof Name>> => declaredNameSet(direction)
export const DirectionVersion = versionOf(Direction)

// Every target the accepted directions declare, one entry per name. The first declaration
// keeps its metadata, so the same list reads the same on the page and in the fold.
export const declaredTargets = (directions: readonly Direction[]): readonly Target[] => {
  const byName = new Map<Of<typeof Name>, Target>()
  for (const target of directions.flatMap((direction) => direction.targets))
    if (!byName.has(target.name)) byName.set(target.name, target)
  return [...byName.values()]
}

// The owner approves target names, and a name must be declared by an accepted direction.
// The declared target carries the access and count, so the approved set never states its
// own. The activation approval and every later approval read this one check.
export const targetApprovalProblem = (
  declared: readonly Target[], approved: readonly Of<typeof Name>[],
): Of<typeof Rationale> | undefined => {
  for (const name of approved) {
    const target = declared.find((candidate) => candidate.name === name)
    if (!target) return Rationale.make(
      'The owner can approve only a target an accepted direction declares: ' + name + '.')
  }
  return undefined
}
