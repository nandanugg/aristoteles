// The work page's browser-local connection state (P24): when the page last read the project
// successfully, and whether a failed read has made the shown work stale. Nothing here is
// journaled or stored in the project.
import { html } from 'htm/preact'
import {
  connectionNotUpdatingWords, connectionTimeWords,
} from '../../words/project.ts'

export type PageConnection = Readonly<
  | { readonly _tag: 'Live'; readonly at: number }
  | { readonly _tag: 'Stale'; readonly since: number; readonly retrying: true }
>

// A successful read (snapshot or poll) is live as of that time.
export const connectionAfterSuccess = (now: number): PageConnection =>
  ({ _tag: 'Live', at: now })

// A failed read keeps the last successful time as the moment the page stopped updating.
// Repeated failures keep that same time; a first failure before any success uses its own time.
export const connectionAfterFailure = (
  previous: PageConnection | null | undefined,
  now: number,
): PageConnection => {
  if (previous == null) return { _tag: 'Stale', since: now, retrying: true }
  if (previous._tag === 'Stale') return previous
  return { _tag: 'Stale', since: previous.at, retrying: true }
}

// The moment the shown work was last known current.
export const connectionSince = (connection: PageConnection): number =>
  connection._tag === 'Live' ? connection.at : connection.since

// How long the shown work has gone without a successful update, in milliseconds.
export const connectionAgeMs = (connection: PageConnection, now: number): number =>
  Math.max(0, now - connectionSince(connection))

export const connectionStale = (connection: PageConnection): boolean =>
  connection._tag === 'Stale'

// The page's stale marker for the drawing and the connection banner's words.
export const connectionStaleFlag = (connection: PageConnection): 'true' | 'false' =>
  connectionStale(connection) ? 'true' : 'false'

export const connectionStaleClass = (connection: PageConnection): 'stale' | null =>
  connectionStale(connection) ? 'stale' : null

export const connectionBannerText = (connection: PageConnection): string | null =>
  connection._tag === 'Live'
    ? null
    : connectionNotUpdatingWords(connectionTimeWords(connection.since))

export interface ConnectionBannerProps {
  readonly connection: PageConnection
}

function ConnectionBanner({ connection }: ConnectionBannerProps) {
  const text = connectionBannerText(connection)
  return text === null
    ? null
    : html`<div class="conn-banner" role="status" aria-live="polite">${text}</div>`
}

export const connectionBanner = (
  props: ConnectionBannerProps,
  key?: string | number,
): ReturnType<typeof html> =>
  html`<${ConnectionBanner} ...${props} key=${key} />`
