import { itemVersionOf } from './version.ts'
import { Effect, Schema } from 'effect'
import { Command, Lines, Quote } from './evidence.ts'
import {
  Address, Brief, BudgetMinutes, ConcurrencyLimit, ContextValue, ExampleText, FilePath, GitCommit,
  Name, QuestionText, Rationale, RoleKey, Summary, TaskKey, TokenCount, limitOf, type Of,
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
// A relation is an arrow between two stages of the same direction, never a self arrow. A
// Completion relation names the stage whose role reviews the work in its `from` stage.
export const Relation = Schema.Struct({
  name: Name, from: Name, to: Name,
  kind: Schema.Literals(['Delegation', 'Completion']),
  summary: Summary, handsOver: Brief, expectsBack: Brief,
})
export type Relation = Of<typeof Relation>
// A run's budget is tokens and wall minutes, each either Unlimited (absent) or a positive
// Limited limit. At least one dimension must be Limited.
export const Budget = Schema.Struct({
  tokens: limitOf(TokenCount.check(Schema.isGreaterThanOrEqualTo(1)))
    .pipe(Schema.annotate({ description: 'The run token limit, or Unlimited.' })),
  minutes: limitOf(BudgetMinutes.check(Schema.isGreaterThanOrEqualTo(1)))
    .pipe(Schema.annotate({ description: 'The run wall-minute limit, or Unlimited.' })),
}).check(Schema.makeFilter(({ tokens, minutes }) => tokens._tag === 'Limited' || minutes._tag === 'Limited'))
  .pipe(Schema.annotate({ description: 'A run budget with at least one limited dimension.' }))
export type Budget = Of<typeof Budget>
// A label is one named context value declared by the Direction and set on a task or standard.
export const Label = Schema.Struct({
  name: Name.pipe(Schema.annotate({ description: 'The label name declared by the direction.' })),
  value: ContextValue.pipe(Schema.annotate({ description: 'The label value.' })),
}).pipe(Schema.annotate({ description: 'One named task or standard context value.' }))
export type Label = Of<typeof Label>
// The artifact a task names, with the instance it writes or reads.
export const Named = Schema.TaggedStruct('Named', {
  name: Name.pipe(Schema.annotate({ description: 'The declared artifact name.' })),
  instance: ContextValue.pipe(Schema.annotate({ description: 'The artifact instance this task works on.' })),
}).pipe(Schema.annotate({ description: 'A task names one declared artifact and its instance.' }))
export type Named = Of<typeof Named>
// The earlier run a run is based on.
export const Previous = Schema.TaggedStruct('Previous', {
  task: TaskKey.pipe(Schema.annotate({ description: 'The key of the earlier root run.' })),
}).pipe(Schema.annotate({ description: 'A run basis naming the earlier root run.' }))
export type Previous = Of<typeof Previous>
// A run's settings: its basis, budget and concurrency limit.
export const Run = Schema.TaggedStruct('Run', {
  basis: Schema.Union([Schema.TaggedStruct('None', {}), Previous])
    .pipe(Schema.annotate({ description: 'The earlier run this run builds on, or None.' })),
  budget: Budget.pipe(Schema.annotate({ description: 'The run budget.' })),
  concurrency: ConcurrencyLimit.pipe(Schema.annotate({ description: 'The most work items the run may hold at once (at least 1).' })),
}).pipe(Schema.annotate({ description: 'The run settings of a root task.' }))
export type Run = Of<typeof Run>
// An artifact is declared by the Direction: what it is, whether this project may read or
// write it, and whether it names one artifact or many. The owner approves the set at
// activation; a task names its artifact through Task.artifact.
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
const Labels = Schema.Array(Label).check(Schema.makeFilter((labels) =>
  new Set(labels.map(({ name }) => name)).size === labels.length))
const Scope = Schema.Union([
  Schema.TaggedStruct('Everywhere', {}),
  Schema.TaggedStruct('Where', { role: ScopeRole, labels: Labels.pipe(Schema.annotate({ description: 'The labels this standard applies to.' })) }),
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
export const Direction = Schema.TaggedStruct('Direction', {
  source: Schema.Union([
    Schema.TaggedStruct('Local', {}),
    Schema.TaggedStruct('Company', { repository: Address.Repository, commit: GitCommit, folder: FilePath }),
  ]),
  name: Name, summary: Summary, brief: Brief,
  labels: Schema.Array(Name).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])),
    Schema.annotate({ description: 'The label names a task or standard may use.' })),
  artifacts: Schema.Array(Artifact).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  stages: Schema.NonEmptyArray(Stage),
  relations: Schema.Array(Relation),
  standards: Schema.Array(Standard),
}).check(Schema.makeFilter((direction) => {
  const stageNames = new Set(direction.stages.map(({ name }) => name))
  return stageNames.size === direction.stages.length &&
    direction.relations.every(({ from, to }) => from !== to && stageNames.has(from) && stageNames.has(to)) &&
    direction.stages.every(({ name }) =>
      direction.relations.filter(({ kind, from }) => kind === 'Completion' && from === name).length === 1) &&
    new Set(direction.labels).size === direction.labels.length &&
    new Set(direction.artifacts.map(({ name }) => name)).size === direction.artifacts.length &&
    direction.standards.every((standard) => standard.scope._tag !== 'Where' ||
      standard.scope.labels.every((label) => direction.labels.includes(label.name)))
}))
export type Direction = Of<typeof Direction>
// The label names a task may use and a Standard may scope by.
export const declaredLabels = (direction: Direction): ReadonlySet<Of<typeof Name>> =>
  new Set(direction.labels)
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
