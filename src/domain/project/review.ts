import { Schema } from 'effect'
import { DirectionVersion, Rule, Standard } from './direction.ts'
import { Quote, Evidence, outcomeOf } from './evidence.ts'
import { ContractText, EventNumber, FileContents, Rationale, StoredActor, TaskKey, type Of } from './values.ts'

// Only a Prompt rule is judged in a review report; a Command rule is observed when the result
// reaches ReadyToReview. A Criterion (standard, direction or contract) is judged by a prompt.
export const PromptRule = Rule.pipe(Schema.refine(
  (rule): rule is Of<typeof Rule> & { readonly verification: { readonly _tag: 'Prompt' } } =>
    rule.verification._tag === 'Prompt',
))
export type PromptRule = Of<typeof PromptRule>
export const Criterion = Schema.Union([
  Standard,
  Schema.TaggedStruct('Direction', { name: DirectionVersion.fields.value.fields.name, brief: DirectionVersion.fields.value.fields.brief }),
  Schema.TaggedStruct('Contract', { text: ContractText }),
])
export type Criterion = Of<typeof Criterion>
export const ReviewCriterion = Schema.Union([Rule, Criterion])
export type ReviewCriterion = Of<typeof ReviewCriterion>
export const PromptCriterion = Schema.Union([PromptRule, Criterion])
export type PromptCriterion = Of<typeof PromptCriterion>
export const TaskPromptOutcome = outcomeOf({ criterion: PromptCriterion, evidence: Evidence })
export type TaskPromptOutcome = Of<typeof TaskPromptOutcome>
// One findings set: an outcome per judged criterion and any uncovered note. The evidence schema
// is the only difference between a proposal review (a quote from the submitted draft) and a task
// review (the task's own evidence or the part it cites).
export const reviewFindingsOf = <C extends Schema.Top, E extends Schema.Top>(
  criterion: C, evidence: E,
) => Schema.Struct({
  outcomes: Schema.Array(outcomeOf({ criterion, evidence })),
  notes: Schema.Array(Schema.Struct({ text: Rationale, evidence })),
})
export const ReviewFindings = reviewFindingsOf(PromptRule, Quote)
export type ReviewFindings = Of<typeof ReviewFindings>
export const TaskReviewFindings = reviewFindingsOf(PromptCriterion, Evidence)
export type TaskReviewFindings = Of<typeof TaskReviewFindings>

export const ReviewMember = Schema.Struct({ task: TaskKey, findings: TaskReviewFindings })
export type ReviewMember = Of<typeof ReviewMember>
export const ReviewGroup = Schema.NonEmptyArray(ReviewMember).check(Schema.makeFilter(
  (members) => new Set(members.map(({ task }) => task)).size === members.length,
))
export type ReviewGroup = Of<typeof ReviewGroup>
// One submission carries one findings set per reviewed task; a single review is a group of one.
export const ReviewSubmission = Schema.Struct({ members: ReviewGroup })
export type ReviewSubmission = Of<typeof ReviewSubmission>
export const reviewOutcome = (findings: ReviewFindings): 'Holds' | 'Breaks' =>
  findings.notes.length === 0 && findings.outcomes.every((outcome) => outcome._tag === 'Holds') ? 'Holds' : 'Breaks'

const sameRule = Schema.toEquivalence(Rule)
export const ruleCoverage = (rules: readonly Of<typeof Rule>[], outcomes: ReviewFindings['outcomes']): 'Complete' | 'Incomplete' => {
  if (outcomes.length !== rules.length) return 'Incomplete'
  const unmatched = [...outcomes]
  for (const rule of rules) {
    const index = unmatched.findIndex((outcome) => sameRule(outcome.criterion, rule))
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
