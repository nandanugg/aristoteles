// The display colour of a ticket (a root task): determined from its key, never stored.
import type { Of, TaskKey } from '../../../core/schema/project.ts'

// The shared palette for ticket dots and chips.
export const TICKET_PALETTE = ['#1240e0', '#8a3ffc', '#0b8a6b', '#c2185b'] as const
export type TicketColour = (typeof TICKET_PALETTE)[number]

// FNV-1a over the root key picks one palette colour. The same root key always gets the same
// colour, and no project record carries it.
export const ticketColour = (rootKey: Of<typeof TaskKey>): TicketColour => {
  let hash = 2166136261
  for (let index = 0; index < rootKey.length; index += 1) {
    hash ^= rootKey.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return TICKET_PALETTE[(hash >>> 0) % TICKET_PALETTE.length]!
}
