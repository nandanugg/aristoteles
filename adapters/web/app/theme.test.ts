/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test'
import {
  ALERT_EVENTS, DEFAULT_DISPLAY_PREFERENCES, alertEnabled, alertsOf, animationOf, calmClassOf, chimeFor, displayRootOf,
  readDisplayPreferences, resolveTheme, soundOf, themeChoiceOf, themeOf, waitIdentity,
  type AlertEvent, type DisplayPreferences,
} from './theme.ts'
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

describe('themeChoiceOf', () => {
  test('the theme choice defaults to system', () => {
    expect(themeChoiceOf(null)).toBe('system')
    expect(themeChoiceOf('sepia')).toBe('system')
  })
  test('a saved system, light or dark choice is kept', () => {
    expect(themeChoiceOf('system')).toBe('system')
    expect(themeChoiceOf('light')).toBe('light')
    expect(themeChoiceOf('dark')).toBe('dark')
  })
})

describe('resolveTheme', () => {
  test('system follows the browser preference', () => {
    expect(resolveTheme('system', true)).toBe('dark')
    expect(resolveTheme('system', false)).toBe('light')
  })
  test('light and dark ignore the browser preference', () => {
    expect(resolveTheme('light', true)).toBe('light')
    expect(resolveTheme('dark', false)).toBe('dark')
  })
})

describe('animationOf', () => {
  test('animation is on unless this browser saved it off', () => {
    expect(animationOf(null)).toBe('on')
    expect(animationOf('on')).toBe('on')
    expect(animationOf('sepia')).toBe('on')
    expect(animationOf('off')).toBe('off')
  })
})

describe('soundOf', () => {
  test('the sound is off unless this browser saved it on', () => {
    expect(soundOf(null)).toBe('off')
    expect(soundOf('on')).toBe('on')
    expect(soundOf('off')).toBe('off')
  })
})

describe('alertsOf', () => {
  test('every alert event is on by default and after malformed storage', () => {
    expect(alertsOf(null)).toEqual({ you: 'on', down: 'on', raise: 'on', ticket: 'on' })
    expect(alertsOf('not json')).toEqual({ you: 'on', down: 'on', raise: 'on', ticket: 'on' })
    expect(alertsOf('[]')).toEqual({ you: 'on', down: 'on', raise: 'on', ticket: 'on' })
  })
  test('a saved off event stays off while the others default on', () => {
    expect(alertsOf(JSON.stringify({ raise: 'off', ticket: 'off' }))).toEqual({
      you: 'on', down: 'on', raise: 'off', ticket: 'off',
    })
  })
  test('the alert records cover exactly the declared event list', () => {
    expect(Object.keys(alertsOf(null)).sort()).toEqual([...ALERT_EVENTS].sort())
    expect(Object.keys(DEFAULT_DISPLAY_PREFERENCES.alerts).sort()).toEqual([...ALERT_EVENTS].sort())
  })
})

describe('alertEnabled', () => {
  const prefs = (
    sound: DisplayPreferences['sound'], alerts: Partial<Record<AlertEvent, DisplayPreferences['alerts'][AlertEvent]>> = {},
  ): DisplayPreferences => ({
    ...DEFAULT_DISPLAY_PREFERENCES,
    sound,
    alerts: { ...DEFAULT_DISPLAY_PREFERENCES.alerts, ...alerts },
  })
  test('the sound on alerts master off disables every event', () => {
    for (const event of ['you', 'down', 'raise', 'ticket'] as const) {
      expect(alertEnabled(prefs('off'), event)).toBe(false)
      expect(alertEnabled(prefs('off', { [event]: 'on' }), event)).toBe(false)
    }
  })
  test('with the master on each event toggle decides its own alert', () => {
    const on = prefs('on', { you: 'off', down: 'on', raise: 'off', ticket: 'on' })
    expect(alertEnabled(on, 'you')).toBe(false)
    expect(alertEnabled(on, 'down')).toBe(true)
    expect(alertEnabled(on, 'raise')).toBe(false)
    expect(alertEnabled(on, 'ticket')).toBe(true)
  })
})

describe('readDisplayPreferences', () => {
  test('an empty browser uses the display defaults', () => {
    expect(readDisplayPreferences(() => null)).toEqual(DEFAULT_DISPLAY_PREFERENCES)
    expect(DEFAULT_DISPLAY_PREFERENCES).toEqual({
      theme: 'system',
      animation: 'on',
      sound: 'off',
      alerts: { you: 'on', down: 'on', raise: 'on', ticket: 'on' },
    })
  })
  test('each saved browser preference is read back', () => {
    const saved: Record<string, string> = {
      'aristoteles.theme': 'dark',
      'aristoteles.animation': 'off',
      'aristoteles.sound': 'on',
      'aristoteles.alerts': JSON.stringify({ down: 'off' }),
    }
    expect(readDisplayPreferences((key) => saved[key] ?? null)).toEqual({
      theme: 'dark',
      animation: 'off',
      sound: 'on',
      alerts: { you: 'on', down: 'off', raise: 'on', ticket: 'on' },
    })
  })
})

describe('displayRootOf', () => {
  const prefs = (overrides: Partial<DisplayPreferences>): DisplayPreferences => ({
    ...DEFAULT_DISPLAY_PREFERENCES, ...overrides,
  })
  test('animation off turns the calm class on', () => {
    expect(calmClassOf('off')).toBe('calm')
    expect(calmClassOf('on')).toBeNull()
    expect(displayRootOf(prefs({ animation: 'off' }), false).calmClass).toBe('calm')
    expect(displayRootOf(prefs({ animation: 'on' }), false).calmClass).toBeNull()
  })
  test('the root theme resolves system against the browser preference', () => {
    expect(displayRootOf(prefs({ theme: 'system' }), true).theme).toBe('dark')
    expect(displayRootOf(prefs({ theme: 'system' }), false).theme).toBe('light')
    expect(displayRootOf(prefs({ theme: 'light' }), true).theme).toBe('light')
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
  const wait = (step: OwnerWait['for'] = 'Choose'): OwnerWait => ({
    for: step, subject: { _tag: 'Project' }, changedIn: 1 as OwnerWait['changedIn'],
  })

  test('includes the wait kind, subject address and owed step', () => {
    expect(waitIdentity(wait())).toBe('["Activation",["Project"],"Choose"]')
    expect(waitIdentity(wait('Stop'))).not.toBe(waitIdentity(wait()))
  })
})
