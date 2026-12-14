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
// Evidence names the part whose result captured it, the artifact it cites, or None when it
// belongs to the task's own review moment. The observed value is either a quoted passage or
// a command output; each tag has one shape.
export const Source = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Part', PartResult.fields),
  Schema.TaggedStruct('Artifact', { name: Name }),
]).pipe(Schema.annotate({ description: 'Where the observation was captured.' }))
export type Source = Of<typeof Source>
export const Evidence = Schema.Struct({
  source: Source.pipe(Schema.annotate({ description: 'Where the observation was captured: the task moment, a part, or an artifact.' })),
  observed: Schema.Union([Quote, CommandOutput])
    .pipe(Schema.annotate({ description: 'The observed quote or command output.' })),
}).pipe(Schema.annotate({ description: 'One evidence observation and its source.' }))
export type Evidence = Of<typeof Evidence>
// A command outcome observes a command during a review; it never cites a part.
const CommandSource = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Artifact', { name: Name }),
])
export const CommandEvidence = Schema.Struct({
  source: CommandSource.pipe(Schema.annotate({ description: 'Where the command was observed: the review moment or an artifact.' })),
  observed: CommandOutput,
}).pipe(Schema.annotate({ description: 'A command observation captured for a command outcome.' }))
export type CommandEvidence = Of<typeof CommandEvidence>
// One command observation is the same as another when its command bytes match. Prompt
// evidence is a passage, never compared by this command-only equality.
export const sameObservation = (
  left: CommandEvidence['observed'],
  right: CommandEvidence['observed'],
): 'Same' | 'Different' =>
  left.command.text === right.command.text && left.exit === right.exit &&
    left.stdout === right.stdout && left.stderr === right.stderr ? 'Same' : 'Different'
const holds = 'Holds'
const breaks = 'Breaks'
export const outcomeOf = <const Fields extends Schema.Struct.Fields>(fields: Fields) => Schema.Union([
  Schema.TaggedStruct(holds, fields),
  Schema.TaggedStruct(breaks, fields),
])
