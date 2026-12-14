import { Schema, SchemaGetter } from 'effect'

export type Of<S> = S extends { readonly Type: infer Value } ? Value : never

// One shape for every dimension that is either absent (Unlimited) or a checked maximum.
export const limitOf = <S extends Schema.Top>(max: S) => Schema.Union([
  Schema.TaggedStruct('Unlimited', {}),
  Schema.TaggedStruct('Limited', { max }),
])

export const recordsByKey = <S extends Schema.Top, K extends Schema.Top>(
  value: S & { readonly Type: { readonly key: K['Type'] }; readonly DecodingServices: never; readonly EncodingServices: never },
  key: K,
) => Schema.Array(value)
  .check(Schema.makeFilter((entries) => new Set(entries.map((item) => item.key)).size === entries.length))
  .pipe(Schema.decodeTo(Schema.ReadonlyMap(Schema.toType(key), Schema.toType(value)), {
    decode: SchemaGetter.transform((entries) => new Map(entries.map((item) => [item.key, item]))),
    encode: SchemaGetter.transform((map) => [...map.values()]),
  }))

type Prefix = 'staff' | 'task' | 'session' | 'role' | 'subscription' | 'question' | 'proposal' | 'act'
const keyWithPrefix = (prefix: Prefix) => Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9]*:[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u),
  Schema.makeFilter((value) => value.startsWith(prefix + ':')),
)

export const StaffKey = keyWithPrefix('staff').pipe(Schema.brand('StaffKey'))
export const QuestionKey = keyWithPrefix('question').pipe(Schema.brand('QuestionKey'))
export const ProposalKey = keyWithPrefix('proposal').pipe(Schema.brand('ProposalKey'))
export const RelayedActKey = keyWithPrefix('act').pipe(Schema.brand('RelayedActKey'))
export const TaskKey = keyWithPrefix('task').pipe(Schema.brand('TaskKey'))
export const StaffSessionKey = keyWithPrefix('session').pipe(Schema.brand('StaffSessionKey'))
export const RoleKey = keyWithPrefix('role').pipe(Schema.brand('RoleKey'))
export const SubscriptionKey = keyWithPrefix('subscription').pipe(Schema.brand('SubscriptionKey'))

export const Human = Schema.TaggedStruct('Human', {})
export type Human = Of<typeof Human>
export const StoredActor = Schema.Union([
  Human,
  Schema.TaggedStruct('Session', { key: StaffSessionKey }),
])
export type StoredActor = Of<typeof StoredActor>

export const Words = Schema.String.check(Schema.isPattern(/[^\s\0]/u), Schema.makeFilter((value) => !value.includes('\0')))
  .pipe(Schema.brand('Words'))
export const QuestionText = Words.pipe(Schema.brand('QuestionText'))
export const Markdown = Words.pipe(Schema.brand('Markdown'))
export const ShortAnswer = Words.check(Schema.isPattern(/^[^\r\n\u2028\u2029]+$/u)).pipe(Schema.brand('ShortAnswer'))
export const OptionText = Words.pipe(Schema.brand('OptionText'))
export const ContractText = Words.pipe(Schema.brand('ContractText'))
export const ExampleText = Words.pipe(Schema.brand('ExampleText'))
export const QuoteText = Words.pipe(Schema.brand('QuoteText'))
export const CommandText = Words.pipe(Schema.brand('CommandText'))
export const ContextValue = Words.pipe(Schema.brand('ContextValue'))
export const GitCommit = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u)).pipe(Schema.brand('GitCommit'))
// The name of one project area in a folder: lowercase letters, digits and dashes, beginning
// with a letter (billing-v2 yes; Billing V2 and 2nd-try no).
export const ProjectName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/u))
  .pipe(Schema.brand('ProjectName'))
export type ProjectName = Of<typeof ProjectName>
export const Name = Words.pipe(Schema.brand('Name'))
export const Brief = Words.pipe(Schema.brand('Brief'))
// A summary is the owner-facing text in Pyramid order: one lead sentence, then its
// supporting points. Each sentence is one line of Words.
export const Summary = Schema.Struct({
  lead: Words.check(Schema.isPattern(/^[^\r\n\u2028\u2029]+$/u)),
  points: Schema.NonEmptyArray(Words.check(Schema.isPattern(/^[^\r\n\u2028\u2029]+$/u))),
})
export type Summary = Of<typeof Summary>
export const Introduction = Words.pipe(Schema.brand('Introduction'))
export const DutyText = Words.pipe(Schema.brand('DutyText'))
export const Rationale = Words.pipe(Schema.brand('Rationale'))
export const ModelName = Words.pipe(Schema.brand('ModelName'))
export const ProviderName = Words.pipe(Schema.brand('ProviderName'))
export const AccountName = Words.pipe(Schema.brand('AccountName'))
export const PlanName = Words.pipe(Schema.brand('PlanName'))
export const LaunchText = Words.pipe(Schema.brand('LaunchText'))

// One address for each transport kind. Each handler keeps its own checked word; a pane
// address, a thread address, an environment address and a repository address never pass as
// each other.
export type AddressKind = 'Pane' | 'Thread' | 'Environment' | 'Runner' | 'Repository' | 'Web'
const paneAddress = Words.pipe(Schema.brand('AddressPane'))
const threadAddress = Words.check(Schema.makeFilter((value) => value === value.trim()))
  .pipe(Schema.brand('AddressThread'))
const environmentAddress = Words.check(Schema.makeFilter((value) => value === value.trim()))
  .pipe(Schema.brand('AddressEnvironment'))
const runnerAddress = Words.pipe(Schema.brand('AddressRunner'))
const repositoryAddress = Words.pipe(Schema.brand('AddressRepository'))
const webAddress = Words.check(Schema.isPattern(/^https?:\/\/\S+$/u)).pipe(Schema.brand('AddressWeb'))
export const Address = {
  Pane: paneAddress, Thread: threadAddress, Environment: environmentAddress,
  Runner: runnerAddress, Repository: repositoryAddress, Web: webAddress,
} as const
export type Address<Kind extends AddressKind> = Of<(typeof Address)[Kind]>

const countFrom = (minimum: 0 | 1) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum: Number.MAX_SAFE_INTEGER }))
export const EventNumber = countFrom(1).pipe(Schema.brand('EventNumber'))
export const ReadPosition = countFrom(0).pipe(Schema.brand('ReadPosition'))
export const AttemptNumber = countFrom(1).pipe(Schema.brand('AttemptNumber'))
export const VersionNumber = countFrom(1).pipe(Schema.brand('VersionNumber'))
export const LineNumber = countFrom(1).pipe(Schema.brand('LineNumber'))
export const OptionIndex = countFrom(0).pipe(Schema.brand('OptionIndex'))
export const RetryCount = countFrom(0).pipe(Schema.brand('RetryCount'))
export const RetryLimit = countFrom(0).pipe(Schema.brand('RetryLimit'))
export const SubagentCount = countFrom(0).pipe(Schema.brand('SubagentCount'))
export const TokenCount = countFrom(0).pipe(Schema.brand('TokenCount'))
// Wall minutes are a measured spend and a declared limit: 0 is a real reading, so a limit
// schema adds its own >= 1 check where a dimension is declared.
export const BudgetMinutes = countFrom(0).pipe(Schema.brand('BudgetMinutes'))
export const ConcurrencyLimit = countFrom(1).pipe(Schema.brand('ConcurrencyLimit'))
export const SessionCount = countFrom(1).pipe(Schema.brand('SessionCount'))
export const WindowMinutes = countFrom(1).pipe(Schema.brand('WindowMinutes'))
export const HostWait = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(Schema.brand('HostWait'))
export const WindowShare = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).pipe(Schema.brand('WindowShare'))
export const Timestamp = Schema.DateTimeUtcFromString

export const FilePath = Schema.String.check(Schema.makeFilter((value) =>
  !/[\0\r\n\\]/u.test(value) && !/^[A-Za-z]:/u.test(value) &&
  value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
)).pipe(Schema.brand('FilePath'))
export const FileContents = Schema.String.check(Schema.makeFilter((value) => !value.includes('\0')))
  .pipe(Schema.brand('FileContents'))

export const RefusalCode = Schema.Literals([
  'WrongMove', 'WrongActor', 'Stale', 'InvalidInput', 'RetiredSession',
  'NoCapacity', 'StaffingMinimum', 'InvalidEvidence', 'Unavailable',
])
export const Refusal = Schema.TaggedStruct('Refusal', { code: RefusalCode, why: Rationale })
export type Refusal = Of<typeof Refusal>
export const refuse = (code: Of<typeof RefusalCode>, why: Of<typeof Rationale>): Refusal => Refusal.make({ code, why })

export const CommandExit = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })).pipe(Schema.brand('CommandExit'))
export const CommandTextOutput = Schema.String.check(Schema.isMaxLength(1_000_000)).pipe(Schema.brand('CommandTextOutput'))
