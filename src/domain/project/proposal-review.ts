import { Schema } from 'effect'
import { Rule } from './direction.ts'
import type { Risk } from './lines.ts'
import type { ProposalValue } from './proposal.ts'
import { FilePath, LineNumber, Name, QuoteText } from './values.ts'
import { guideText, reviewQuestion } from '../../../guides/short.ts'

// Each built-in rule points at the practice file it enforces, and its text names that file so a
// break tells the author which guide to reread.
const assess = FilePath.make('guides/onboarding/assess.md')
const guidance = FilePath.make('guides/task.md')
const roles = FilePath.make('guides/roles.md')
const contract = FilePath.make('guides/contract.md')
const staffing = FilePath.make('guides/staffing.md')
const settings = FilePath.make('guides/how-it-works.md')
const raised = FilePath.make('guides/raised.md')
const source = (file: typeof FilePath.Type, line: typeof LineNumber.Type, text: typeof QuoteText.Type) =>
  ({ _tag: 'Quote', file, lines: { first: line, last: line }, text } as const)
const fromAssess = (line: number, text: string) => source(assess, LineNumber.make(line), QuoteText.make(text))
const fromGuidance = (line: number, text: string) => source(guidance, LineNumber.make(line), QuoteText.make(text))
const fromRoles = (line: number, text: string) => source(roles, LineNumber.make(line), QuoteText.make(text))
const fromContract = (line: number, text: string) => source(contract, LineNumber.make(line), QuoteText.make(text))
const fromStaffing = (line: number, text: string) => source(staffing, LineNumber.make(line), QuoteText.make(text))
const fromSettings = (line: number, text: string) => source(settings, LineNumber.make(line), QuoteText.make(text))
const fromRaised = (line: number, text: string) => source(raised, LineNumber.make(line), QuoteText.make(text))
const checkedRule = Schema.decodeUnknownSync(Rule)
const prompt = (
  name: string, question: string, guide: string, quote: ReturnType<typeof source>, holds: string, breaks: string,
) => checkedRule({
  _tag: 'Rule', name, text: question + guideText('pointer/ReviewReread', { topic: guide }),
  verification: { _tag: 'Prompt', question, source: quote }, knownBreaks: [],
  examples: {
    holds: [{ _tag: 'MadeUp', text: holds }],
    breaks: [{ _tag: 'MadeUp', text: breaks }],
  },
})

const responsibilityRules = [
  prompt('R1 Wide', reviewQuestion('R1'),
    'roles',
    fromRoles(18, 'Say what the role does as a verb and its object, as widely as the work allows.'),
    'Build the settlement report covers the reporting work across products.',
    'Refresh one dashboard tile on Tuesdays describes a single narrow assignment.'),
  prompt('R2 No method', reviewQuestion('R2'),
    'roles',
    fromRoles(19, 'Leave every how to the directions.'),
    'The responsibility says Publish the monthly summary. The direction describes the editor and template.',
    'The role requires running a named script and editing a particular template.'),
  prompt('R3 Owns its output', reviewQuestion('R3'),
    'roles',
    fromRoles(20, 'Name the output the role owns and is answerable for.'),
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
        fromGuidance(199, 'One rule fails for one reason.'),
        'The rule only checks whether the output states a delivery date.',
        'The rule fails if either the delivery date or the maintainer name is missing.'),
      prompt('D3 Examples teach', reviewQuestion('D3'),
        'task',
        fromGuidance(208, 'Examples teach: the holds excerpt passes the question and the breaks excerpt fails it.'),
        'For “Does this name a date?”, the holds excerpt gives 8 May and the breaks excerpt gives no date.',
        'The breaks excerpt gives 8 May and the only question asks whether the excerpt gives a date.'),
      prompt('D4 The right check', reviewQuestion('D4'),
        'task',
        fromGuidance(205, 'A program decides a Command; only real judgment is a Prompt.'),
        'A command parses the JSON and a prompt judges whether the summary explains the decision.',
        'A prompt asks whether the JSON parses even though a parser can decide it.'),
      prompt('D5 The right scope', reviewQuestion('D5'),
        'task',
        fromGuidance(194, 'A Standard\'s scope names the role and the context facts it applies to.'),
        'The source requires a check for the builder role writing the deployment artifact. The Standard scopes it to that role and the declared Write artifact.',
        'The Standard also applies to the review role and to an artifact the direction never declares.'),
      prompt('D6 Stages follow the work', reviewQuestion('D6'),
        'task',
        fromGuidance(187, 'Every stage names its role, its work, and where the result lives.'),
        'Build, verify and publish follow the project workflow and name the builder, verifier and publisher.',
        'Publishing precedes verification and the verification stage names no role.'),
      prompt('D7 Conflicts shown', reviewQuestion('D7'),
        'onboarding',
        fromAssess(7, 'Keep conflicting sources together with the owner\'s decision or open question.'),
        'The README requires JSON and the deployment guide requires YAML. The draft quotes both and asks which configuration format to use.',
        'The draft picks JSON and omits the deployment guide’s YAML requirement.'),
      prompt('D8 Known breaks honest', reviewQuestion('D8'),
        'task',
        fromGuidance(211, 'An existing failure is a known break with its source location.'),
        'The draft records the missing date already present in old.md at line 4 as a known break.',
        'The draft omits that baseline failure or attributes it to the first task under the new direction.'),
      prompt('D9 Coverage', reviewQuestion('D9'),
        'onboarding',
        fromAssess(25, 'Name the topics the assessment covered and omitted, so the owner sees the gaps.'),
        'The draft covers format and cites deployment and localization as omitted.',
        'The draft only describes format and leaves the missing deployment and localization coverage implicit.'),
      prompt('D10 Guidance placement', reviewQuestion('D10'),
        'task',
        fromGuidance(183, 'Put the purpose of the whole result in the Direction, a check across parts in a Standard, and one independently failing condition in a Rule.'),
        'The Direction says the report helps the owner decide whether to upgrade. A Standard checks that the feature and migration parts agree. A Rule asks whether each migration entry names its rollback step.',
        'The draft puts agreement between the feature and migration parts in a Rule assigned to the author of one part.'),
    ],
    Responsibility: responsibilityRules,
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
    Settings: [
      prompt('G1 Retry limit fits the work', reviewQuestion('G1'),
        'how-it-works',
        fromSettings(230, 'Change the retry limit when reviews show a task reworked beyond what its work needs'),
        'The draft sets one retry and cites the repeated rework of the last three reviews.',
        'The draft doubles the retry limit and gives no review that showed the need.'),
      prompt('G2 The wait is honest', reviewQuestion('G2'),
        'how-it-works',
        fromSettings(216, '`hostWait` is how many whole minutes the host waits for a launched pane\'s words before'),
        'The draft sets ten minutes and keeps the launch wait reporting a pane that does not answer.',
        'The draft sets a day and the host stops reading the pane’s launch result.'),
    ],
    Staffing: [
      prompt('S1 Judgment fit', reviewQuestion('S1'),
        'staffing',
        fromStaffing(7, 'Compare the judgment the work needs with the staff\'s model, sessions, and subagents.'),
        'The draft assigns a model with strong interpretive judgment to resolving policy conflicts and explains the choice.',
        'The draft assigns the cheapest model to every role without explaining how it handles policy conflicts.'),
      prompt('S2 Honest estimate', reviewQuestion('S2'),
        'staffing',
        fromStaffing(8, 'Back a usage estimate with named evidence, or write No estimate.'),
        'The estimate cites last week’s observed session hours for the same refresh workload.',
        'The draft says to expect 35% usage and gives no source or observation.'),
    ],
  },
} as const

// A Direct guidance fix carries this one extra criterion, whichever value it changes. Its
// review cannot accept the fix unless the reviewer reports an outcome for it. A Risky fix
// never needs it: the owner judges the whole guidance change, so the review stays with the
// guidance's own criteria.
export const guidanceFixReviewRule = prompt('F1 Direct scope', reviewQuestion('F1'),
  'raised',
  fromRaised(47, '`Direct` is a small, scoped addition, such as a new rule scoped to some tasks;'),
  'The fix adds one rule scoped to the builder role and changes no goal, stage, role, artifact or existing rule.',
  'The fix rewrites an existing rule and removes a stage while judging itself Direct.')

export const proposalReviewRules = (
  kind: ProposalValue['_tag'], risk?: Risk,
): readonly typeof Rule.Type[] => {
  if (kind === 'Pick') return []
  return risk?._tag === 'Direct'
    ? [...proposalReviewDirection.rules[kind], guidanceFixReviewRule]
    : proposalReviewDirection.rules[kind]
}
