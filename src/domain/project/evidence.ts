import { Schema } from 'effect'
import { CommandExit, CommandText, CommandTextOutput, EventNumber, FilePath, LineNumber, Name, QuoteText, TaskKey, type Of } from './values.ts'

export const Lines = Schema.Struct({ first: LineNumber, last: LineNumber })
  .check(Schema.makeFilter(({ first, last }) => first <= last))
export const Quote = Schema.TaggedStruct('Quote', { file: FilePath, lines: Lines, text: QuoteText })
export const PartResult = Schema.Struct({ task: TaskKey, doneIn: EventNumber })
export const Command = Schema.TaggedStruct('Command', { text: CommandText })
export const CommandOutput = Schema.TaggedStruct('CommandOutput', {
  command: Command, exit: CommandExit, stdout: CommandTextOutput, stderr: CommandTextOutput,
})
// Evidence names the part whose result captured it, or None when it belongs to the task's own
// review moment. One shape carries that source; a plain quote or output is never evidence.
const Source = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Part', PartResult.fields),
])
export const TargetCitation = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Target', { name: Name }),
])
export type TargetCitation = Of<typeof TargetCitation>
export const TaskQuote = Schema.TaggedStruct('Quote', { ...Quote.fields, source: Source, target: TargetCitation })
const TaskCommand = Schema.TaggedStruct('CommandOutput', { ...CommandOutput.fields, source: Source, target: TargetCitation })
export const Evidence = Schema.Union([TaskQuote, TaskCommand])
type Observation = Of<typeof Evidence>
const observation = (evidence: Observation) => evidence._tag === 'CommandOutput'
  ? [evidence.command.text, evidence.exit, evidence.stdout, evidence.stderr] as const
  : undefined
// The same command observation, whatever captured it.
export const sameObservation = (left: Observation, right: Observation): 'Same' | 'Different' => {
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
