import { Schema } from 'effect'
import { Address, Refusal, StaffSessionKey, type Of } from './project.ts'

// The pane's screen and its geometry are checked transport words, not page copies: a capture
// carries a positive cell count, a zero-based cursor cell, and the pane's own address.
export const TerminalCells = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 }))
  .pipe(Schema.brand('TerminalCells'))
export const TerminalCellIndex = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 16_384 }))
  .pipe(Schema.brand('TerminalCellIndex'))
export const TerminalScreen = Schema.String.check(Schema.isMaxLength(4_000_000))
  .pipe(Schema.brand('TerminalScreen'))
export const TerminalFontSize = Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 72 }))
  .pipe(Schema.brand('TerminalFontSize'))

const Read = Schema.TaggedStruct('Read', { session: StaffSessionKey })
// The page's Fit to box: a checked pane size, at least the 80 x 24 a CLI needs.
const Resize = Schema.TaggedStruct('Resize', { session: StaffSessionKey, cols: TerminalCells, rows: TerminalCells })
const Capture = Schema.TaggedStruct('Capture', {
  session: StaffSessionKey,
  pane: Address.Pane,
  cols: TerminalCells,
  rows: TerminalCells,
  cursor: Schema.Struct({ col: TerminalCellIndex, row: TerminalCellIndex }),
  // The rows that scrolled above the visible screen, oldest first. The page writes each row
  // into the terminal's own scrollback once; a later capture carries only the new ones.
  history: TerminalScreen,
  screen: TerminalScreen,
})
const Sent = Schema.TaggedStruct('Sent', {})

// The same checked transport describes watch-only browser requests, pane captures, successful
// resizes, and domain refusals. This contains no journal state and is not a second Project model.
export const TerminalTransport = Schema.Union([Read, Resize, Capture, Sent, Refusal])
export type TerminalMessage = Of<typeof TerminalTransport>
