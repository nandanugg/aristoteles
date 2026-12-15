// The work page's browser-local connection state (P24): when the page last read the project
// successfully, and whether a failed read has made the shown work stale. Nothing here is
// journaled or stored in the project.
import { DateTime } from 'effect'
import { html } from 'htm/preact'
import type { Of, Timestamp } from '../../../core/schema/project.ts'
import {
  connectionNotUpdatingWords, connectionTimeWords,
} from '../../words/project.ts'

export type PageConnection = Readonly<
  | { readonly _tag: 'Live'; readonly at: Of<typeof Timestamp> }
  | { readonly _tag: 'Stale'; readonly since: Of<typeof Timestamp> }
>

// A successful read (snapshot or poll) is live as of that time.
export const connectionAfterSuccess = (now: number): PageConnection =>
  ({ _tag: 'Live', at: DateTime.makeUnsafe(now) })

// A failed read keeps the last successful time as the moment the page stopped updating.
// Repeated failures keep that same time; a first failure before any success uses its own time.
export const connectionAfterFailure = (
  previous: PageConnection | null | undefined,
  now: number,
): PageConnection => {
  if (previous == null) return { _tag: 'Stale', since: DateTime.makeUnsafe(now) }
  if (previous._tag === 'Stale') return previous
  return { _tag: 'Stale', since: previous.at }
}

// The moment the shown work was last known current.
export const connectionSince = (connection: PageConnection): number =>
  (connection._tag === 'Live' ? connection.at : connection.since).epochMilliseconds

// How long the shown work has gone without a successful update, in milliseconds.
export const connectionAgeMs = (connection: PageConnection, now: number): number =>
  Math.max(0, now - connectionSince(connection))

export const connectionStale = (connection: PageConnection): boolean =>
  connection._tag === 'Stale'

export const connectionBannerText = (connection: PageConnection): string | null =>
  connection._tag === 'Live'
    ? null
    : connectionNotUpdatingWords(connectionTimeWords(connection.since.epochMilliseconds))

function ConnectionBanner({ connection }: {
  readonly connection: PageConnection
}) {
  const text = connectionBannerText(connection)
  return text === null
    ? null
    : html`<div class="conn-banner" role="status" aria-live="polite">${text}</div>`
}

export const connectionBanner = (
  props: Parameters<typeof ConnectionBanner>[0],
  key?: string | number,
): ReturnType<typeof html> =>
  html`<${ConnectionBanner} ...${props} key=${key} />`
