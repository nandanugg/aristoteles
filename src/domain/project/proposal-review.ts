import { Schema } from 'effect'
import { Rule } from './direction.ts'
import type { Proposal, ProposalValue } from './proposal.ts'
import type { Project } from './records.ts'
import { guidanceKey, latestGuidance } from './version.ts'
import { projectStaffing, type StaffingPlan } from './staff.ts'
import { FilePath, LineNumber, Name, QuoteText, Rationale, type Of } from './values.ts'
import { guideText, reviewQuestion } from '../../../guides/short.ts'

// Each built-in rule points at the practice file it enforces, and its brief names that file so a
// break tells the author which guide to reread.
const assess = FilePath.make('guides/onboarding/assess.md')
const guidance = FilePath.make('guides/task.md')
const roles = FilePath.make('guides/roles.md')
const contract = FilePath.make('guides/contract.md')
const staffing = FilePath.make('guides/staffing.md')
const raised = FilePath.make('guides/raised.md')
const source = (file: typeof FilePath.Type, line: typeof LineNumber.Type, text: typeof QuoteText.Type) =>
  ({ _tag: 'Quote', file, lines: { first: line, last: line }, text } as const)
const fromAssess = (line: number, text: string) => source(assess, LineNumber.make(line), QuoteText.make(text))
const fromGuidance = (line: number, text: string) => source(guidance, LineNumber.make(line), QuoteText.make(text))
const fromRoles = (line: number, text: string) => source(roles, LineNumber.make(line), QuoteText.make(text))
const fromContract = (line: number, text: string) => source(contract, LineNumber.make(line), QuoteText.make(text))
const fromStaffing = (line: number, text: string) => source(staffing, LineNumber.make(line), QuoteText.make(text))
const fromRaised = (line: number, text: string) => source(raised, LineNumber.make(line), QuoteText.make(text))
const checkedRule = Schema.decodeUnknownSync(Rule)
const prompt = (
  name: string, question: string, guide: string, quote: ReturnType<typeof source>, holds: string, breaks: string,
) => checkedRule({
  _tag: 'Rule', name, brief: question + guideText('pointer/ReviewReread', { topic: guide }),
  verification: { _tag: 'Prompt', question, source: quote }, knownBreaks: [],
  examples: {
    holds: [{ _tag: 'MadeUp', text: holds }],
    breaks: [{ _tag: 'MadeUp', text: breaks }],
  },
})

const responsibilityRules = [
  prompt('R1 Wide', reviewQuestion('R1'),
    'roles',
    fromRoles(19, 'Say what the role does as a verb and its object, as widely as the work allows.'),
    'Build the settlement report covers the reporting work across products.',
    'Refresh one dashboard tile on Tuesdays describes a single narrow assignment.'),
  prompt('R2 No method', reviewQuestion('R2'),
    'roles',
    fromRoles(20, 'Leave every how to the directions.'),
    'The responsibility says Publish the monthly summary. The direction describes the editor and template.',
    'The role requires running a named script and editing a particular template.'),
  prompt('R3 Owns its output', reviewQuestion('R3'),
    'roles',
    fromRoles(21, 'Name the output the role owns and is answerable for.'),
    'Publish the monthly summary. Own the published summary and corrections.',
    'Help with reports gives no output or accountability.'),
]

export const proposalReviewDirection = {
  name: Name.make('Proposal review'),
  rules: {
    Direction: [
      prompt('D1 Grounded', reviewQuestion('D1'),
        'onboarding',
        fromAssess(5, 'Keep the sources and locations for each finding, where you looked for contrary examples, and areas you could not verify.'),
        'Both the standard and its rule cite AGENTS.md lines 8–10, where the project requires a reason.',
        'The new rule demands a reason and gives no source for that requirement.'),
      prompt('D2 One condition', reviewQuestion('D2'),
        'task',
        fromGuidance(245, 'One rule fails for one reason.'),
        'The rule only checks whether the output states a delivery date.',
        'The rule fails if either the delivery date or the maintainer name is missing.'),
      prompt('D3 Examples teach', reviewQuestion('D3'),
        'task',
        fromGuidance(254, 'Examples teach: the holds excerpt passes the question and the breaks excerpt fails it.'),
        'For “Does this name a date?”, the holds excerpt gives 8 May and the breaks excerpt gives no date.',
        'The breaks excerpt gives 8 May and the only question asks whether the excerpt gives a date.'),
      prompt('D4 The right check', reviewQuestion('D4'),
        'task',
        fromGuidance(251, 'A program decides a Command; only real judgment is a Prompt.'),
        'A command parses the JSON and a prompt judges whether the summary explains the decision.',
        'A prompt asks whether the JSON parses even though a parser can decide it.'),
      prompt('D5 The right scope', reviewQuestion('D5'),
        'task',
        fromGuidance(240, 'A Standard\'s `Where` scope names the role and the label values it applies to.'),
        'The source requires a check for the builder role writing the deployment artifact. The Standard scopes it to that role and the declared Write artifact.',
        'The Standard also applies to the review role and to an artifact the direction never declares.'),
      prompt('D6 Stages follow the work', reviewQuestion('D6'),
        'task',
        fromGuidance(226, 'Every stage names its role, its brief, and where the result lives.'),
        'Build, verify and publish follow the project workflow and name the builder, verifier and publisher.',
        'Publishing precedes verification and the verification stage names no role.'),
      prompt('D7 Conflicts shown', reviewQuestion('D7'),
        'onboarding',
        fromAssess(7, 'Keep conflicting sources together with the owner\'s decision or open question.'),
        'The README requires JSON and the deployment guide requires YAML. The draft quotes both and asks which configuration format to use.',
        'The draft picks JSON and omits the deployment guide’s YAML requirement.'),
      prompt('D8 Known breaks honest', reviewQuestion('D8'),
        'task',
        fromGuidance(257, 'An existing failure is a known break with its source location.'),
        'The draft records the missing date already present in old.md at line 4 as a known break.',
        'The draft omits that baseline failure or attributes it to the first task under the new direction.'),
      prompt('D9 Coverage', reviewQuestion('D9'),
        'onboarding',
        fromAssess(27, 'Name the topics the assessment covered and omitted, so the owner sees the gaps.'),
        'The draft covers format and cites deployment and localization as omitted.',
        'The draft only describes format and leaves the missing deployment and localization coverage implicit.'),
      prompt('D10 Guidance placement', reviewQuestion('D10'),
        'task',
        fromGuidance(222, 'Put the purpose of the whole result in the Direction, a check across parts in a Standard, and one independently failing condition in a Rule.'),
        'The Direction says the report helps the owner decide whether to upgrade. A Standard checks that the feature and migration parts agree. A Rule asks whether each migration entry names its rollback step.',
        'The draft puts agreement between the feature and migration parts in a Rule assigned to the author of one part.'),
    ],
    Role: responsibilityRules,
    Contract: [
      prompt('C1 Promises only', reviewQuestion('C1'),
        'contract',
        fromContract(7, 'Each promise states what one part provides another, never how.'),
        'The catalog part supplies the schema and the load function to the report part.',
        'The catalog part writes the schema in TypeScript, then runs the migration before handing it over.'),
      prompt('C2 Checkable', reviewQuestion('C2'),
        'contract',
        fromContract(8, 'Write each promise so the parent\'s review can check it.'),
        'The report part quotes the schema file the catalog part delivered.',
        'The report part has the right idea about the catalog.'),
      prompt('C3 Complete', reviewQuestion('C3'),
        'contract',
        fromContract(9, 'Cover every dependency between the parallel parts.'),
        'One promise covers the schema and another covers the load function the report part calls.',
        'The promises cover the schema but omit the load function that the report part also needs.'),
    ],
    Staffing: [
      prompt('S1 Judgment fit', reviewQuestion('S1'),
        'staffing',
        fromStaffing(7, 'Compare the judgment the work needs with the staff\'s model, sessions, and subagents.'),
        'The draft assigns a model with strong interpretive judgment to resolving policy conflicts and explains the choice.',
        'The draft assigns the cheapest model to every role without explaining how it handles policy conflicts.'),
      prompt('S2 Honest estimate', reviewQuestion('S2'),
        'staffing',
        fromStaffing(9, 'Back a usage estimate with named evidence, or write No estimate.'),
        'The estimate cites last week’s observed session hours for the same refresh workload.',
        'The draft says to expect 35% usage and gives no source or observation.'),
    ],
  },
} as const

// The Major rule table: one sentence the review criterion quotes. A change that changes the
// direction's purpose (summary lead), adds or removes a stage, relation or role, changes a
// stage's role, adds, removes or changes the model of a staff member, or removes an artifact
// is Major; everything else is Minor. The engine enforces the structural rules it can see from
// the two values.
export const majorRuleText =
  'A change is Major when the direction’s purpose (summary lead) changes, a stage, relation or role is added or removed, a stage changes role, a staff member is added, removed or changes model, or an artifact is removed; every other change is Minor.'

export const changeSizeReviewRule = prompt('F1 Change size', reviewQuestion('F1'),
  'raised',
  fromRaised(49, majorRuleText),
  'The fix adds one rule scoped to the builder role and changes no brief, summary, stage, role, staff or artifact.',
  'The fix removes a stage while judging itself Minor.')

export const proposalReviewRules = (value: ProposalValue): readonly typeof Rule.Type[] => {
  switch (value._tag) {
    case 'Settings':
      // A Settings change is the owner's own act, so it has no review rules.
      return []
    case 'Direction':
      return [...proposalReviewDirection.rules.Direction, changeSizeReviewRule]
    case 'Staffing':
      return [...proposalReviewDirection.rules.Staffing, changeSizeReviewRule]
    case 'Contract':
      return [...proposalReviewDirection.rules.Contract, changeSizeReviewRule]
    case 'Role':
      switch (value.change._tag) {
        case 'Added':
        case 'Edited':
          return [...proposalReviewDirection.rules.Role, changeSizeReviewRule]
        case 'Removed':
          return [changeSizeReviewRule]
        default: { const never: never = value.change; return never }
      }
    default: { const never: never = value; return never }
  }
}

const sameStaff = (before: StaffingPlan, after: StaffingPlan): string | undefined => {
  for (const key of before.staff.keys())
    if (!after.staff.has(key)) return `A staff member (${key}) is removed.`
  for (const [key, member] of after.staff) {
    const prior = before.staff.get(key)
    if (!prior) return `A staff member (${key}) is added.`
    if (prior.model !== member.model) return `The staff member ${key} changes model.`
  }
  return undefined
}

const directionMajor = (before: ProposalValue | undefined, after: ProposalValue): string | undefined => {
  if (after._tag !== 'Direction') return undefined
  if (before?._tag !== 'Direction') return 'The direction and its stages are added.'
  if (before.summary.lead !== after.summary.lead) return 'The direction’s purpose (summary lead) changes.'
  const names = (items: readonly { readonly name: string }[]) => new Set(items.map(({ name }) => name))
  const beforeStages = names(before.stages)
  const afterStages = names(after.stages)
  for (const name of beforeStages) if (!afterStages.has(name)) return `The stage ${name} is removed.`
  for (const name of afterStages) if (!beforeStages.has(name)) return `The stage ${name} is added.`
  const beforeByName = new Map(before.stages.map((stage) => [String(stage.name), stage]))
  for (const stage of after.stages) {
    const prior = beforeByName.get(String(stage.name))
    if (prior && prior.role !== stage.role)
      return `The stage ${stage.name} changes from role ${prior.role} to ${stage.role}.`
  }
  const roles = (value: typeof after) => new Set(value.stages.map(({ role }) => String(role)))
  const beforeRoles = roles(before)
  const afterRoles = roles(after)
  for (const role of beforeRoles) if (!afterRoles.has(role)) return `The role ${role} is removed.`
  for (const role of afterRoles) if (!beforeRoles.has(role)) return `The role ${role} is added.`
  const relationKey = (relation: (typeof after)['relations'][number]) =>
    `${relation.name}|${relation.from}|${relation.to}|${relation.kind}`
  const beforeRelations = new Set(before.relations.map(relationKey))
  const afterRelations = new Set(after.relations.map(relationKey))
  for (const relation of beforeRelations) if (!afterRelations.has(relation)) return 'A relation is removed.'
  for (const relation of afterRelations) if (!beforeRelations.has(relation)) return 'A relation is added.'
  const beforeArtifacts = names(before.artifacts)
  const afterArtifacts = names(after.artifacts)
  for (const name of beforeArtifacts) if (!afterArtifacts.has(name)) return `The artifact ${name} is removed.`
  return undefined
}

// The structural part of the Major rule table the engine can check from the proposal and its
// previous accepted value. A returned reason forces Major: a review judging it Minor is refused.
export const proposalChangeMajor = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  proposal: Pick<Proposal, 'subject' | 'basis'>,
): Of<typeof Rationale> | undefined => {
  const value = proposal.subject.value
  const reason = ((): string | undefined => {
    switch (value._tag) {
      case 'Role':
        switch (value.change._tag) {
          case 'Added': return 'A role is added.'
          case 'Removed': return 'A role is removed.'
          case 'Edited': return undefined
          default: { const never: never = value.change; return never }
        }
      case 'Settings':
      case 'Contract':
        return undefined
      case 'Direction': {
        const basis = proposal.basis._tag === 'Version' ? guidance.get(guidanceKey(proposal.basis.version)) : undefined
        return directionMajor(basis ?? latestGuidance(guidance, 'Direction', value.name)?.value, value)
      }
      case 'Staffing': {
        const basis = proposal.basis._tag === 'Version' ? guidance.get(guidanceKey(proposal.basis.version)) : undefined
        const before = basis?._tag === 'Staffing' ? basis : projectStaffing(project, guidance)
        // With no accepted basis and no plan in force, adding the first staff is still Major.
        return sameStaff(before ?? { staff: new Map(), subscriptions: new Map() }, value)
      }
      default: { const never: never = value; return never }
    }
  })()
  return reason === undefined ? undefined : Rationale.make(reason)
}
