import { Schema } from 'effect'
import { Refusal, StaffSessionKey, type Of } from '../../core/schema/project.ts'

const text = Schema.String.check(Schema.makeFilter((value) =>
  value.length > 0 && value.length <= 8192 && !/[\u0000-\u001f\u007f\u001b]/u.test(value)))
const key = Schema.Literals([
  'Enter', 'Escape', 'Tab', 'Backspace', 'Delete', 'Home', 'End', 'Up', 'Down', 'Left', 'Right',
  'PageUp', 'PageDown', 'CtrlC', 'CtrlD',
])

const Read = Schema.TaggedStruct('Read', { session: StaffSessionKey })
const Write = Schema.TaggedStruct('Write', { session: StaffSessionKey, text })
const Key = Schema.TaggedStruct('Key', { session: StaffSessionKey, key })
const Capture = Schema.TaggedStruct('Capture', {
  session: StaffSessionKey,
  pane: Schema.String,
  cols: Schema.Int,
  rows: Schema.Int,
  cursor: Schema.Struct({ col: Schema.Int, row: Schema.Int }),
  screen: Schema.String,
})
const Sent = Schema.TaggedStruct('Sent', {})

// The same checked transport describes browser requests, pane captures, successful writes,
// and domain refusals. This contains no journal state and is not a second Project model.
export const TerminalTransport = Schema.Union([Read, Write, Key, Capture, Sent, Refusal])
export type TerminalMessage = Of<typeof TerminalTransport>
export type TerminalKey = Of<typeof key>

