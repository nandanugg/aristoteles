import { Schema } from 'effect'
import { DirectionVersion, Rule, Standard } from './direction.ts'
import { Evidence, Quote, TaskEvidence, TaskQuote, outcomeOf } from './evidence.ts'
import { ContractText, EventNumber, FileContents, Name, Rationale, StoredActor, type Of } from './values.ts'

const prompt = ({ rule }: { readonly rule: Of<typeof Rule> }) => rule.verification._tag === 'Prompt'
export const PromptOutcome = outcomeOf({ rule: Rule, evidence: Quote }).check(Schema.makeFilter(prompt))
export const Criterion = Schema.Union([
  Standard,
  Schema.TaggedStruct('Direction', { name: DirectionVersion.fields.value.fields.name, text: DirectionVersion.fields.value.fields.text }),
  Schema.TaggedStruct('Contract', { name: Name, text: ContractText }),
])
export type Criterion = Of<typeof Criterion>
export const ReviewCriterion = Schema.Union([Rule, Criterion])
export type ReviewCriterion = Of<typeof ReviewCriterion>
export const CriterionOutcome = outcomeOf({ criterion: Criterion, evidence: TaskQuote })
export const TaskPromptOutcome = Schema.Union([
  outcomeOf({ rule: Rule, evidence: TaskQuote }).check(Schema.makeFilter(prompt)),
  CriterionOutcome,
])
export const outcomeCriterion = (outcome: { rule: Of<typeof Rule> } | { criterion: Of<typeof Criterion> }) =>
  'rule' in outcome ? outcome.rule : outcome.criterion

const Finding = Schema.Struct({ text: Rationale, evidence: Evidence })

export const ReviewFacts = Schema.Struct({
  outcomes: Schema.Array(PromptOutcome),
  findings: Schema.Array(Finding),
})
export type ReviewFacts = Of<typeof ReviewFacts>
export const TaskReviewFacts = Schema.Struct({
  outcomes: Schema.Array(TaskPromptOutcome),
  findings: Schema.Array(Schema.Struct({ ...Finding.fields, evidence: TaskEvidence })),
})
export type TaskReviewFacts = Of<typeof TaskReviewFacts>
export const reviewOutcome = (facts: ReviewFacts): 'Holds' | 'Breaks' =>
  facts.findings.length === 0 && facts.outcomes.every((outcome) => outcome._tag === 'Holds') ? 'Holds' : 'Breaks'

const sameRule = Schema.toEquivalence(Rule)
export const ruleCoverage = (rules: readonly Of<typeof Rule>[], outcomes: ReviewFacts['outcomes']): 'Complete' | 'Incomplete' => {
  if (outcomes.length !== rules.length) return 'Incomplete'
  const unmatched = [...outcomes]
  for (const rule of rules) {
    const index = unmatched.findIndex((outcome) => sameRule(outcome.rule, rule))
    if (index === -1) return 'Incomplete'
    unmatched.splice(index, 1)
  }
  return 'Complete'
}

export const ReviewAssignment = Schema.Union([
  Schema.TaggedStruct('Waiting', { queuedIn: EventNumber }),
  Schema.TaggedStruct('Assigned', { actor: StoredActor.members[1], queuedIn: EventNumber }),
])
export const reviewing = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.TaggedStruct('Reviewing', { ...fields, assignment: ReviewAssignment })

export const quoteIn = (quote: Of<typeof Quote>, contents: Of<typeof FileContents>): 'Found' | 'Missing' => {
  const lines = contents.split(/\r?\n/u)
  if (lines.at(-1) === '') lines.pop()
  return quote.lines.last <= lines.length &&
    lines.slice(quote.lines.first - 1, quote.lines.last).join('\n').includes(quote.text) ? 'Found' : 'Missing'
}
