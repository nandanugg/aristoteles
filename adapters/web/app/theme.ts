// The page's own display preferences: theme, animation and alert sound. They live in this
// browser, not in the project: nothing here is journaled.
import { html } from 'htm/preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { OwnerWait } from '../../../core/derived/project/owner-waits.ts'
import { icon } from './icons.ts'
import { waitKind } from '../../../core/derived/project/wait-kind.ts'

export type Theme = 'light' | 'dark'
export type ThemeChoice = 'system' | 'light' | 'dark'
export type Toggle = 'on' | 'off'
export type Sound = Toggle
export type Animation = Toggle
export const ALERT_EVENTS = ['you', 'down', 'raise', 'ticket'] as const
export type AlertEvent = (typeof ALERT_EVENTS)[number]
export type AlertEvents = Readonly<Record<AlertEvent, Toggle>>
export interface DisplayPreferences {
  readonly theme: ThemeChoice
  readonly animation: Animation
  readonly sound: Sound
  readonly alerts: AlertEvents
}
export interface DisplayPreferencesControls {
  readonly preferences: DisplayPreferences
  readonly setTheme: (theme: ThemeChoice) => void
  readonly setAnimation: (animation: Animation) => void
  readonly setSound: (sound: Sound) => void
  readonly setAlert: (event: AlertEvent, value: Toggle) => void
  readonly testSound: () => void
}
export interface DisplayRoot {
  readonly theme: Theme
  readonly calmClass: 'calm' | null
}

const THEME_KEY = 'aristoteles.theme'
const ANIMATION_KEY = 'aristoteles.animation'
const SOUND_KEY = 'aristoteles.sound'
const ALERTS_KEY = 'aristoteles.alerts'

// A saved choice wins; without one the browser's own preference decides.
export const resolveTheme = (choice: ThemeChoice, systemDark: boolean): Theme =>
  choice === 'system' ? (systemDark ? 'dark' : 'light') : choice
export const themeChoiceOf = (saved: string | null): ThemeChoice =>
  saved === 'light' || saved === 'dark' || saved === 'system' ? saved : 'system'
export const themeOf = (saved: string | null, systemDark: boolean): Theme =>
  resolveTheme(themeChoiceOf(saved), systemDark)
// Animation is on unless this browser saved it off.
export const animationOf = (saved: string | null): Animation => saved === 'off' ? 'off' : 'on'
// The sound is off unless this browser saved it on.
export const soundOf = (saved: string | null): Sound => saved === 'on' ? 'on' : 'off'

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const alertRecord = (value: (event: AlertEvent) => Toggle): AlertEvents =>
  Object.fromEntries(ALERT_EVENTS.map((event) => [event, value(event)])) as AlertEvents

// Every alert event is on unless this browser saved that event off.
export const alertsOf = (saved: string | null): AlertEvents => {
  let parsed: unknown
  try { parsed = saved === null ? undefined : JSON.parse(saved) } catch { parsed = undefined }
  const record = isRecord(parsed) ? parsed : {}
  const off = (event: AlertEvent): boolean => record[event] === 'off' || record[event] === false
  return alertRecord((event) => off(event) ? 'off' : 'on')
}

export const DEFAULT_DISPLAY_PREFERENCES: DisplayPreferences = {
  theme: 'system',
  animation: 'on',
  sound: 'off',
  alerts: alertRecord(() => 'on'),
}

export const readDisplayPreferences = (read: (key: string) => string | null): DisplayPreferences => ({
  theme: themeChoiceOf(read(THEME_KEY)),
  animation: animationOf(read(ANIMATION_KEY)),
  sound: soundOf(read(SOUND_KEY)),
  alerts: alertsOf(read(ALERTS_KEY)),
})

// The master switch gates every event toggle.
export const alertEnabled = (
  preferences: Pick<DisplayPreferences, 'sound' | 'alerts'>, event: AlertEvent,
): boolean => preferences.sound === 'on' && preferences.alerts[event] === 'on'

// The root class that turns motion off.
export const calmClassOf = (animation: Animation): 'calm' | null => animation === 'off' ? 'calm' : null

// What the root element shows: the resolved theme tokens and the calm class for motion off.
export const displayRootOf = (preferences: DisplayPreferences, systemDark: boolean): DisplayRoot => ({
  theme: resolveTheme(preferences.theme, systemDark),
  calmClass: calmClassOf(preferences.animation),
})

// Stable identities come from the wait's domain subject, its address, kind and owed move.
// The identity list is only an in-memory comparison baseline; owner waits remain derived.
export const waitIdentity = (wait: OwnerWait): string => {
  const subject = wait.subject
  const address = subject._tag === 'Project' ? [subject._tag]
    : subject._tag === 'Task' ? [subject._tag, subject.task.key]
      : subject._tag === 'Proposal' ? [subject._tag, subject.proposal.key]
        : [subject._tag, subject.owner._tag, subject.owner._tag === 'Project' ? null : subject.owner.key, subject.question.key]
  return JSON.stringify([waitKind(wait), address, wait.for])
}

// Ring when any wait identity is new. A same-size replacement is still news; the first read
// establishes a silent baseline and a removed wait is not news.
export const chimeFor = (seen: readonly string[] | null, current: readonly string[], on: Sound): boolean => {
  if (on !== 'on' || seen === null) return false
  const prior = new Set(seen)
  return current.some((identity) => !prior.has(identity))
}

// Storage can be refused (private mode, a blocked origin): preferences then last this visit
// instead of failing the page.
const stored = (key: string): string | null => {
  try { return localStorage.getItem(key) } catch { return null }
}
const keep = (key: string, value: string): void => {
  try { localStorage.setItem(key, value) } catch { /* the preference lasts this visit only */ }
}
const systemDarkNow = (): boolean =>
  globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches === true
const startPreferences = (): DisplayPreferences => readDisplayPreferences(stored)

// The tokens on the document decide the colors; set them before the shell renders.
export const applyDisplayPreferences = (preferences: DisplayPreferences, systemDark = systemDarkNow()): void => {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const display = displayRootOf(preferences, systemDark)
  root.dataset.theme = display.theme
  root.classList.toggle('calm', display.calmClass !== null)
}

if (typeof document !== 'undefined') applyDisplayPreferences(startPreferences())

export const useDisplayPreferences = (): DisplayPreferencesControls => {
  const [preferences, setPreferences] = useState<DisplayPreferences>(startPreferences)
  const [systemDark, setSystemDark] = useState<boolean>(systemDarkNow)
  useEffect(() => { applyDisplayPreferences(preferences, systemDark) }, [preferences, systemDark])
  // While the choice is System, follow the browser's preference while the page is open.
  useEffect(() => {
    if (preferences.theme !== 'system') return
    const media = globalThis.matchMedia?.('(prefers-color-scheme: dark)')
    if (!media) return
    setSystemDark(media.matches)
    const follow = (event: MediaQueryListEvent) => setSystemDark(event.matches)
    media.addEventListener('change', follow)
    return () => media.removeEventListener('change', follow)
  }, [preferences.theme])
  const setTheme = (theme: ThemeChoice) => {
    keep(THEME_KEY, theme)
    setPreferences((current) => ({ ...current, theme }))
  }
  const setAnimation = (animation: Animation) => {
    keep(ANIMATION_KEY, animation)
    setPreferences((current) => ({ ...current, animation }))
  }
  const setSound = (sound: Sound) => {
    keep(SOUND_KEY, sound)
    setPreferences((current) => ({ ...current, sound }))
    if (sound === 'on') playChime()
  }
  const setAlert = (event: AlertEvent, value: Toggle) => {
    setPreferences((current) => {
      const alerts = { ...current.alerts, [event]: value }
      keep(ALERTS_KEY, JSON.stringify(alerts))
      return { ...current, alerts }
    })
  }
  return {
    preferences,
    setTheme, setAnimation, setSound, setAlert,
    testSound: playChime,
  }
}

export const useTheme = (): readonly [Theme, () => void] => {
  const [theme, setTheme] = useState<Theme>(() => themeOf(stored(THEME_KEY), systemDarkNow()))
  useEffect(() => { document.documentElement.dataset.theme = theme }, [theme])
  // Until the owner picks light or dark, follow the browser's preference while the page is open.
  useEffect(() => {
    const media = globalThis.matchMedia?.('(prefers-color-scheme: dark)')
    if (!media) return
    const follow = (event: MediaQueryListEvent) => {
      const saved = stored(THEME_KEY)
      if (saved === null || saved === 'system') setTheme(event.matches ? 'dark' : 'light')
    }
    media.addEventListener('change', follow)
    return () => media.removeEventListener('change', follow)
  }, [])
  const flip = () => {
    const next = theme === 'dark' ? 'light' : 'dark'
    keep(THEME_KEY, next)
    setTheme(next)
  }
  return [theme, flip] as const
}

export const useSound = (): readonly [Sound, () => void] => {
  const [on, setOn] = useState(() => soundOf(stored(SOUND_KEY)))
  const flip = () => {
    const next: Sound = on === 'on' ? 'off' : 'on'
    keep(SOUND_KEY, next)
    if (next === 'on') playChime()
    setOn(next)
  }
  return [on, flip] as const
}

// The vendored chime, played by the browser. A browser without audio or with playback refused
// stays silent; the waiting list still shows.
export const playChime = (): void => {
  if (typeof Audio === 'undefined') return
  try {
    const played = new Audio('/chime.wav').play()
    played?.catch(() => {})
  } catch { /* no audio in this browser */ }
}

const chimeSound = (alerts: Sound | DisplayPreferences): Sound =>
  typeof alerts === 'string' ? alerts : alertEnabled(alerts, 'you') ? 'on' : 'off'

export const useChime = (waits: readonly OwnerWait[], alerts: Sound | DisplayPreferences): void => {
  const identities = waits.map(waitIdentity)
  const signature = JSON.stringify(identities)
  const seen = useRef<readonly string[] | null>(null)
  const hear = useRef<Sound>(chimeSound(alerts))
  hear.current = chimeSound(alerts)
  useEffect(() => {
    const ring = chimeFor(seen.current, identities, hear.current)
    seen.current = identities
    if (ring) playChime()
  }, [signature])
}

// The two settings' marks: the current theme's sun or moon, and the speaker on or crossed out.
const SUN = html`
  <circle cx="12" cy="12" r="4"></circle>
  <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M6.3 17.7l-1.4 1.4M19.1 4.9l-1.4 1.4"></path>
`
const MOON = html`
  <path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"></path>
`
const SPEAKER = html`
  <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
`
const SOUND_ON = html`
  ${SPEAKER}
  <path d="M15.5 8.5a5 5 0 0 1 0 7"></path>
  <path d="M19 5a10 10 0 0 1 0 14"></path>
`
const SOUND_OFF = html`
  ${SPEAKER}
  <line x1="22" y1="9" x2="16" y2="15"></line>
  <line x1="16" y1="9" x2="22" y2="15"></line>
`
export const themeMark = (theme: Theme, size = 18) => icon(theme === 'dark' ? MOON : SUN, size)
export const soundMark = (on: Sound, size = 18) => icon(on === 'on' ? SOUND_ON : SOUND_OFF, size)
