import { itemVersionOf } from './version.ts'
import { Effect, Schema } from 'effect'
import { Command, Lines, Quote } from './evidence.ts'
import {
  Address, Brief, BudgetMinutes, ContextValue, ExampleText, FilePath, GitCommit,
  Name, QuestionText, Rationale, RoleKey, Summary, TokenCount, limitOf, type Of,
} from './values.ts'

// A stage is a box: a place work sits, with its role and staff brief.
export const Stage = Schema.Struct({
  name: Name, role: RoleKey,
  brief: Brief,
  where: Schema.Union([
    Schema.TaggedStruct('Project', {}),
    Schema.TaggedStruct('File', { file: FilePath }),
    Schema.TaggedStruct('Passage', { file: FilePath, lines: Lines }),
  ]),
})
// A relation is an arrow between two stages of the same direction. A Completion relation
// names the stage whose role reviews the work received by its `from` stage.
export const Relation = Schema.Struct({
  name: Name, from: Name, to: Name,
  kind: Schema.Literals(['Delegation', 'Completion']),
  summary: Summary, handsOver: Brief, expectsBack: Brief,
})
export type Relation = Of<typeof Relation>
// A run fact's budget is the only fact value that is not one word: each dimension is either
// Unlimited (absent) or a positive Limited limit. At least one dimension must be Limited.
export const Budget = Schema.Struct({
  tokens: limitOf(TokenCount.check(Schema.isGreaterThanOrEqualTo(1))),
  minutes: limitOf(BudgetMinutes.check(Schema.isGreaterThanOrEqualTo(1))),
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
// An artifact is declared by the Direction like a fact: what it is, whether this project may
// read or write it, and whether it names one artifact or many. The owner approves the set at
// activation; a task names its artifact through a fact.
export const Artifact = Schema.Struct({
  name: Name, brief: Brief,
  access: Schema.Literals(['Read', 'Write']),
  count: Schema.Literals(['One', 'Many']),
})
export type Artifact = Of<typeof Artifact>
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
  name: Name, brief: Brief,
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
  name: Name, summary: Summary, brief: Brief, scope: Scope, rules: Schema.Array(Rule),
})
const declaredNameSet = (direction: {
  readonly facts: readonly Of<typeof Name>[]
  readonly artifacts: readonly { readonly name: Of<typeof Name> }[]
}): ReadonlySet<Of<typeof Name>> =>
  new Set([...direction.facts, ...direction.artifacts.map(({ name }) => name)])

export const Direction = Schema.TaggedStruct('Direction', {
  source: Schema.Union([
    Schema.TaggedStruct('Local', {}),
    Schema.TaggedStruct('Company', { repository: Address.Repository, commit: GitCommit, folder: FilePath }),
  ]),
  name: Name, summary: Summary, brief: Brief,
  facts: Schema.Array(Name).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  artifacts: Schema.Array(Artifact).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  stages: Schema.NonEmptyArray(Stage),
  relations: Schema.Array(Relation),
  standards: Schema.Array(Standard),
}).check(Schema.makeFilter((direction) => {
  const stageNames = new Set(direction.stages.map(({ name }) => name))
  const receives = new Set(direction.relations.filter(({ kind }) => kind === 'Delegation').map(({ to }) => to))
  return stageNames.size === direction.stages.length &&
    direction.relations.every(({ from, to }) => stageNames.has(from) && stageNames.has(to)) &&
    [...receives].every((stage) => direction.relations.filter(({ kind, from }) => kind === 'Completion' && from === stage).length === 1) &&
    new Set(direction.facts).size === direction.facts.length &&
    new Set(direction.artifacts.map(({ name }) => name)).size === direction.artifacts.length &&
    direction.standards.every((standard) => standard.scope._tag !== 'Where' ||
      standard.scope.facts.every((fact) => declaredNameSet(direction).has(fact.name)))
}))
export type Direction = Of<typeof Direction>
// The names a task may use and a Standard may scope by: declared facts and declared artifacts.
export const declaredNames = (direction: Direction): ReadonlySet<Of<typeof Name>> => declaredNameSet(direction)
export const DirectionVersion = itemVersionOf(Direction)

type TaskStageRef = Readonly<{ stage: Of<typeof Name>; direction: Of<typeof DirectionVersion> }>

const stageOf = (task: TaskStageRef): Of<typeof Stage> => {
  const stage = task.direction.value.stages.find(({ name }) => name === task.stage)
  if (!stage) throw new Error('The task stage is not in its direction.')
  return stage
}

export const taskRole = (task: TaskStageRef): Of<typeof RoleKey> => stageOf(task).role

// The reviewer comes from the stage's one outgoing Completion relation.
export const taskReviewer = (task: TaskStageRef): Of<typeof RoleKey> => {
  const stage = stageOf(task)
  const completion = task.direction.value.relations
    .find(({ kind, from }) => kind === 'Completion' && from === stage.name)
  if (!completion) throw new Error('The task stage has no outgoing Completion relation.')
  const reviewed = task.direction.value.stages.find(({ name }) => name === completion.to)
  if (!reviewed) throw new Error('The Completion relation points to no stage.')
  return reviewed.role
}

// Every artifact the accepted directions declare, one entry per name. The first declaration
// keeps its metadata, so the same list reads the same on the page and in the fold.
export const declaredArtifacts = (directions: readonly Direction[]): readonly Artifact[] => {
  const byName = new Map<Of<typeof Name>, Artifact>()
  for (const artifact of directions.flatMap((direction) => direction.artifacts))
    if (!byName.has(artifact.name)) byName.set(artifact.name, artifact)
  return [...byName.values()]
}

// The owner approves artifact names, and a name must be declared by an accepted direction.
// The declared artifact carries the access and count, so the approved set never states its
// own. The activation approval and every later approval read this one check.
export const artifactApprovalProblem = (
  declared: readonly Artifact[], approved: readonly Of<typeof Name>[],
): Of<typeof Rationale> | undefined => {
  for (const name of approved) {
    const artifact = declared.find((candidate) => candidate.name === name)
    if (!artifact) return Rationale.make(
      'The owner can approve only an artifact an accepted direction declares: ' + name + '.')
  }
  return undefined
}
