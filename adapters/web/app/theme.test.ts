/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test'
import { chimeFor, soundOf, themeOf } from './theme.ts'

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
    expect(chimeFor(null, 0, 'on')).toBe(false)
    expect(chimeFor(null, 3, 'on')).toBe(false)
  })
  test('rings only when the list grows while the sound is on', () => {
    expect(chimeFor(2, 3, 'on')).toBe(true)
    expect(chimeFor(2, 2, 'on')).toBe(false)
    expect(chimeFor(4, 3, 'on')).toBe(false)
    expect(chimeFor(2, 3, 'off')).toBe(false)
  })
})
