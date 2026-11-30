import { Schema } from 'effect'
import { CommandExit, CommandText, CommandTextOutput, EventNumber, FilePath, LineNumber, QuoteText, TaskKey, type Of } from './values.ts'

export const Lines = Schema.Struct({ first: LineNumber, last: LineNumber })
  .check(Schema.makeFilter(({ first, last }) => first <= last))
export const Quote = Schema.TaggedStruct('Quote', { file: FilePath, lines: Lines, text: QuoteText })
export const PartResult = Schema.Struct({ task: TaskKey, doneIn: EventNumber })
const SourceQuote = Schema.Struct({ ...Quote.fields, source: PartResult })
export const TaskQuote = Schema.Union([SourceQuote, Quote])
export const Command = Schema.TaggedStruct('Command', { text: CommandText })
export const CommandOutput = Schema.TaggedStruct('CommandOutput', {
  command: Command, exit: CommandExit, stdout: CommandTextOutput, stderr: CommandTextOutput,
})
// A parent's command observation names the part's Done result whose review captured it.
// The output must repeat that capture byte for byte; the command text alone proves nothing.
const SourceCommand = Schema.Struct({ ...CommandOutput.fields, source: PartResult })
export const Evidence = Schema.Union([Quote, CommandOutput])
export const TaskEvidence = Schema.Union([SourceQuote, SourceCommand, Evidence])
const observation = (evidence: Of<typeof TaskEvidence>) => evidence._tag === 'CommandOutput'
  ? [evidence.command.text, evidence.exit, evidence.stdout, evidence.stderr] as const
  : undefined
// The same command observation, whether or not it names the part it was taken from.
export const sameObservation = (
  left: Of<typeof TaskEvidence>, right: Of<typeof TaskEvidence>,
): 'Same' | 'Different' => {
  const a = observation(left)
  const b = observation(right)
  return a !== undefined && b !== undefined && a.every((field, index) => field === b[index])
    ? 'Same' : 'Different'
}
const holds = 'Holds'
const breaks = 'Breaks'
export const outcomeOf = <const Fields extends Schema.Struct.Fields>(fields: Fields) => Schema.Union([
  Schema.TaggedStruct(holds, fields),
  Schema.TaggedStruct(breaks, fields),
])
