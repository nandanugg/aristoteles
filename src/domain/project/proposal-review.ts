import { Schema } from 'effect'
import { Rule } from './direction.ts'
import type { ProposalValue } from './proposal.ts'
import { FilePath, LineNumber, Name, QuoteText, VersionNumber } from './values.ts'

// Each built-in rule points at the practice file it enforces, and its text names that file so a
// break tells the author which guide to reread.
const assess = FilePath.make('guides/onboarding/assess.md')
const guidance = FilePath.make('guides/practices/guidance.md')
const roles = FilePath.make('guides/practices/roles.md')
const contract = FilePath.make('guides/practices/contract.md')
const staffing = FilePath.make('guides/practices/staffing.md')
const settings = FilePath.make('guides/practices/settings.md')
const source = (file: typeof FilePath.Type, line: typeof LineNumber.Type, text: typeof QuoteText.Type) =>
  ({ _tag: 'Quote', file, lines: { first: line, last: line }, text } as const)
const fromAssess = (line: number, text: string) => source(assess, LineNumber.make(line), QuoteText.make(text))
const fromGuidance = (line: number, text: string) => source(guidance, LineNumber.make(line), QuoteText.make(text))
const fromRoles = (line: number, text: string) => source(roles, LineNumber.make(line), QuoteText.make(text))
const fromContract = (line: number, text: string) => source(contract, LineNumber.make(line), QuoteText.make(text))
const fromStaffing = (line: number, text: string) => source(staffing, LineNumber.make(line), QuoteText.make(text))
const fromSettings = (line: number, text: string) => source(settings, LineNumber.make(line), QuoteText.make(text))
const checkedRule = Schema.decodeUnknownSync(Rule)
const prompt = (
  name: string, question: string, guide: string, quote: ReturnType<typeof source>, holds: string, breaks: string,
) => checkedRule({
  _tag: 'Rule', name, text: question + ' Reread ' + guide + '.',
  verification: { _tag: 'Prompt', question, source: quote }, knownBreaks: [],
  examples: {
    holds: [{ _tag: 'MadeUp', text: holds }],
    breaks: [{ _tag: 'MadeUp', text: breaks }],
  },
})

const responsibilityRules = [
  prompt('R1 Wide', 'Does the role say what kind of work it does as a verb and its object, as widely as possible?',
    'guides/practices/roles.md',
    fromRoles(17, 'Say what the role does as a verb and its object, as widely as the work allows.'),
    'Write documentation covers the documentation work across products.',
    'Update the search FAQ on Tuesdays describes a single narrow assignment.'),
  prompt('R2 No method', 'Is every “how” left out of the role and placed in directions?',
    'guides/practices/roles.md',
    fromRoles(18, 'Leave every how to the directions.'),
    'The responsibility says Maintain the release notes. The direction describes the editor and template.',
    'The role requires running a named script and editing a particular template.'),
  prompt('R3 Owns its output', 'Does it name what the role produces and is answerable for?',
    'guides/practices/roles.md',
    fromRoles(19, 'Name the output the role owns and is answerable for.'),
    'Publish release notes. Own the published notes and corrections.',
    'Help with releases gives no output or accountability.'),
]

export const proposalReviewDirection = {
  name: Name.make('Proposal review'),
  version: VersionNumber.make(4),
  rules: {
    Direction: [
      prompt('D1 Grounded', 'Does every standard and rule quote a source in the project that says it?',
        'guides/onboarding/assess.md',
        fromAssess(5, 'Keep the sources and locations for each finding, where you looked for contrary examples, and areas you could not verify.'),
        'Both the standard and its rule cite docs/style.md lines 8–10, where the project requires a reason.',
        'The new rule demands a reason and gives no source for that requirement.'),
      prompt('D2 One condition', 'Can this rule fail for only one reason?',
        'guides/practices/guidance.md',
        fromGuidance(29, 'One rule fails for one reason.'),
        'The rule only checks whether the output states a release date.',
        'The rule fails if either the release date or the maintainer name is missing.'),
      prompt('D3 Examples teach', 'Do the examples really hold and break when the question is applied to them?',
        'guides/practices/guidance.md',
        fromGuidance(38, 'Examples teach: the holds excerpt passes the question and the breaks excerpt fails it.'),
        'For “Does this name a date?”, the holds excerpt gives 8 May and the breaks excerpt gives no date.',
        'The breaks excerpt gives 8 May and the only question asks whether the excerpt gives a date.'),
      prompt('D4 The right check', 'Is every condition a program can decide written as a Command, and only real judgment as a Prompt?',
        'guides/practices/guidance.md',
        fromGuidance(35, 'A program decides a Command; only real judgment is a Prompt.'),
        'A command parses the JSON and a prompt judges whether the summary explains the decision.',
        'A prompt asks whether the JSON parses even though a parser can decide it.'),
      prompt('D5 The right scope', 'Does each Standard apply only to the role and context facts its source calls for?',
        'guides/practices/guidance.md',
        fromGuidance(24, 'A Standard\'s scope names the role and the context facts it applies to.'),
        'The source requires a check for the publishing role on public catalogs. The Standard scopes it to that role and Audience Public.',
        'The Standard also applies to the drafting role and to private catalogs.'),
      prompt('D6 Stages follow the work', 'Do the stages list the real steps, in order, each with the role doing it?',
        'guides/practices/guidance.md',
        fromGuidance(17, 'Every stage names its role, its work, and where the result lives.'),
        'Draft, verify and publish follow the project workflow and name the writer, verifier and publisher.',
        'Publishing precedes verification and the verification stage names no role.'),
      prompt('D7 Conflicts shown', 'Where two sources disagree, does the draft show both and ask the owner?',
        'guides/onboarding/assess.md',
        fromAssess(7, 'Keep conflicting sources together with the owner\'s decision or open question.'),
        'The README requires JSON and the release guide requires YAML. The draft quotes both and asks which release format to use.',
        'The draft picks JSON and omits the release guide’s YAML requirement.'),
      prompt('D8 Known breaks honest', 'Are existing failures recorded as known breaks without being hidden or counted as new?',
        'guides/practices/guidance.md',
        fromGuidance(41, 'An existing failure is a known break with its source location.'),
        'The draft records the missing date already present in old.md at line 4 as a known break.',
        'The draft omits that baseline failure or attributes it to the first task under the new direction.'),
      prompt('D9 Coverage', 'Are the topics the draft leaves out named, so the owner sees the gaps?',
        'guides/onboarding/assess.md',
        fromAssess(20, 'Name the topics the assessment covered and omitted, so the owner sees the gaps.'),
        'The draft covers format and cites deployment and localization as omitted.',
        'The draft only describes format and leaves the missing deployment and localization coverage implicit.'),
      prompt('D10 Guidance placement', 'Is the whole result’s purpose in the Direction, each check across parts in a Standard, and each independently failing condition for a direct executor in a Rule?',
        'guides/practices/guidance.md',
        fromGuidance(13, 'Put the purpose of the whole result in the Direction, a check across parts in a Standard, and one independently failing condition in a Rule.'),
        'The Direction says the notes help readers decide whether to upgrade. A Standard checks that the feature and migration sections agree. A Rule asks whether each migration entry names its rollback step.',
        'The draft puts agreement between the feature and migration sections in a Rule assigned to the author of one section.'),
    ],
    Responsibility: responsibilityRules,
    Role: responsibilityRules,
    Contract: [
      prompt('C1 Promises only', 'Does every line state what one part provides another, and nothing about how?',
        'guides/practices/contract.md',
        fromContract(7, 'Each promise states what one part provides another, never how.'),
        'The catalog part supplies the schema and the load function to the report part.',
        'The catalog part writes the schema in TypeScript, then runs the migration before handing it over.'),
      prompt('C2 Checkable', 'Can the parent’s review check each promise against the parts’ results?',
        'guides/practices/contract.md',
        fromContract(8, 'Write each promise so the parent\'s review can check it.'),
        'The report part quotes the schema file the catalog part delivered.',
        'The report part has the right idea about the catalog.'),
      prompt('C3 Complete', 'Do the promises cover every dependency between the parallel parts?',
        'guides/practices/contract.md',
        fromContract(9, 'Cover every dependency between the parallel parts.'),
        'One promise covers the schema and another covers the load function the report part calls.',
        'The promises cover the schema but omit the load function that the report part also needs.'),
    ],
    Settings: [
      prompt('G1 Retry limit fits the work', 'Does the retry limit match the rework this project’s work needs, with the evidence for it stated?',
        'guides/practices/settings.md',
        fromSettings(26, 'Change the retry limit when reviews show a task reworked beyond what its work needs'),
        'The draft sets one retry and cites the repeated rework of the last three reviews.',
        'The draft doubles the retry limit and gives no review that showed the need.'),
      prompt('G2 The wait is honest', 'Does the host wait leave time for a real pane answer without hiding a pane that never answers?',
        'guides/practices/settings.md',
        fromSettings(9, '`hostWait` is how many whole minutes (one or more) the host waits for a launched pane\'s words before it'),
        'The draft sets ten minutes and keeps the launch wait reporting a pane that does not answer.',
        'The draft sets a day and the host stops reading the pane’s launch result.'),
    ],
    Staffing: [
      prompt('S1 Judgment fit', 'Does each staff’s model match the judgment its roles need, with the reason stated?',
        'guides/practices/staffing.md',
        fromStaffing(6, 'Compare the judgment the work needs with the staff\'s model, sessions, and subagents.'),
        'The draft assigns a model with strong interpretive judgment to resolving policy conflicts and explains the choice.',
        'The draft assigns the cheapest model to every role without explaining how it handles policy conflicts.'),
      prompt('S2 Honest estimate', 'Is each usage estimate backed by named evidence, or “No estimate”?',
        'guides/practices/staffing.md',
        fromStaffing(7, 'Back a usage estimate with named evidence, or write No estimate.'),
        'The estimate cites last week’s observed session hours for the same release workload.',
        'The draft says to expect 35% usage and gives no source or observation.'),
    ],
  },
} as const

export const proposalReviewRules = (kind: ProposalValue['_tag']): readonly typeof Rule.Type[] =>
  proposalReviewDirection.rules[kind]
