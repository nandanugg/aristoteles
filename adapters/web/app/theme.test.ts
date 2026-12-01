/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test'
import { chimeFor, soundOf, themeOf, waitIdentity } from './theme.ts'
import type { OwnerWait } from '../../../core/derived/project/owner-waits.ts'

describe('themeOf', () => {
  test('a saved choice wins over the browser preference', () => {
    expect(themeOf('light', true)).toBe('light')
    expect(themeOf('dark', false)).toBe('dark')
  })
  test('without a saved choice the browser preference decides', () => {
    expect(themeOf(null, true)).toBe('dark')
    expect(themeOf(null, false)).toBe('light')
    expect(themeOf('sepia', true)).toBe('dark')
  })
})

describe('soundOf', () => {
  test('the sound is off unless this browser saved it on', () => {
    expect(soundOf(null)).toBe('off')
    expect(soundOf('on')).toBe('on')
    expect(soundOf('off')).toBe('off')
  })
})

describe('chimeFor', () => {
  test('never rings on the first reading', () => {
    expect(chimeFor(null, [], 'on')).toBe(false)
    expect(chimeFor(null, ['proposal:one'], 'on')).toBe(false)
  })
  test('rings for a new wait, including a same-count replacement', () => {
    expect(chimeFor(['proposal:one', 'question:one'], ['proposal:one', 'question:two'], 'on')).toBe(true)
    expect(chimeFor(['proposal:one'], ['proposal:one', 'task:one'], 'on')).toBe(true)
  })
  test('an unchanged or removed wait is not news', () => {
    expect(chimeFor(['proposal:one'], ['proposal:one'], 'on')).toBe(false)
    expect(chimeFor(['proposal:one', 'question:one'], ['proposal:one'], 'on')).toBe(false)
    expect(chimeFor([], [], 'on')).toBe(false)
  })
  test('the sound off never rings', () => {
    expect(chimeFor(['proposal:one'], ['proposal:two'], 'off')).toBe(false)
    expect(chimeFor(null, ['proposal:one'], 'off')).toBe(false)
  })
})

describe('waitIdentity', () => {
  const wait = (key: string, kind: OwnerWait['kind'] = 'system', step: OwnerWait['for'] = 'Stop'): OwnerWait => ({
    kind, for: step, subject: { _tag: 'Task', task: { key } },
  } as unknown as OwnerWait)

  test('includes the wait kind, subject address and owed step', () => {
    expect(waitIdentity(wait('task:one'))).toBe('["system",["Task","task:one"],"Stop"]')
    expect(waitIdentity(wait('task:two'))).not.toBe(waitIdentity(wait('task:one')))
    expect(waitIdentity(wait('task:one', 'guidance'))).not.toBe(waitIdentity(wait('task:one')))
    expect(waitIdentity(wait('task:one', 'system', 'Report'))).not.toBe(waitIdentity(wait('task:one')))
  })
})
