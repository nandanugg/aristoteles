/// <reference types="bun-types" />
import { expect, test } from 'bun:test'
import type { VNode } from 'preact'
import {
  connectionAfterFailure, connectionAfterSuccess, connectionAgeMs, connectionBanner,
  connectionBannerText, connectionSince, connectionStale, connectionStaleClass,
  connectionStaleFlag, type PageConnection,
} from './connection.ts'

const firstSuccess = (now: number): PageConnection => connectionAfterSuccess(now)

test('a successful read is live at its time', () => {
  const connection = firstSuccess(1_700_000_000_000)
  expect(connection).toEqual({ _tag: 'Live', at: 1_700_000_000_000 })
  expect(connectionStale(connection)).toBe(false)
  expect(connectionStaleFlag(connection)).toBe('false')
  expect(connectionStaleClass(connection)).toBeNull()
})

test('failure after success uses the last success time and keeps it across retries', () => {
  const live = firstSuccess(1_000)
  const firstFailure = connectionAfterFailure(live, 2_000)
  expect(firstFailure).toEqual({ _tag: 'Stale', since: 1_000, retrying: true })
  expect(connectionSince(firstFailure)).toBe(1_000)
  expect(connectionStale(firstFailure)).toBe(true)
  expect(connectionStaleFlag(firstFailure)).toBe('true')
  expect(connectionStaleClass(firstFailure)).toBe('stale')
  expect(connectionAfterFailure(firstFailure, 5_000)).toEqual({
    _tag: 'Stale', since: 1_000, retrying: true,
  })
})

test('a later success clears stale and becomes live at the new time', () => {
  const stale = connectionAfterFailure(firstSuccess(1_000), 2_000)
  const recovered = connectionAfterSuccess(3_000)
  expect(recovered).toEqual({ _tag: 'Live', at: 3_000 })
  expect(connectionStale(recovered)).toBe(false)
  expect(connectionBannerText(stale)).not.toBeNull()
  expect(connectionBannerText(recovered)).toBeNull()
})

test('failure before any success uses the first failure time', () => {
  expect(connectionAfterFailure(null, 2_500)).toEqual({
    _tag: 'Stale', since: 2_500, retrying: true,
  })
})

test('connection age counts from the last successful update', () => {
  expect(connectionAgeMs(firstSuccess(1_000), 4_000)).toBe(3_000)
  expect(connectionAgeMs(connectionAfterFailure(firstSuccess(1_000), 2_000), 4_000)).toBe(3_000)
  expect(connectionAgeMs(firstSuccess(5_000), 4_000)).toBe(0)
})

const renderBanner = (connection: PageConnection): unknown => {
  const vnode = connectionBanner({ connection }) as VNode<Record<string, unknown>>
  return (vnode.type as (props: Record<string, unknown>) => unknown)(vnode.props)
}

test('the banner renders nothing when live', () => {
  expect(connectionBannerText(firstSuccess(1_000))).toBeNull()
  expect(renderBanner(firstSuccess(1_000))).toBeNull()
})

test('the banner shows the stale time and retrying words', () => {
  const stale = connectionAfterFailure(firstSuccess(1_000), 2_000)
  const node = renderBanner(stale) as VNode<Record<string, unknown>>
  expect(node.type).toBe('div')
  expect(node.props.class).toBe('conn-banner')
  expect(node.props.role).toBe('status')
  expect(node.props['aria-live']).toBe('polite')
  expect(node.props.children).toMatch(/^Not updating since \d{2}:\d{2}:\d{2} · retrying$/)
})
