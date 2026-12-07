// The page's own preferences: light or dark, and a sound when something new waits for the owner.
// They live in this browser, not in the project: nothing here is journaled.
import { html } from 'htm/preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { OwnerWait } from '../../../core/derived/project/owner-waits.ts'
import { icon } from './icons.ts'
import { waitKind } from '../../../core/derived/project/wait-kind.ts'

export type Theme = 'light' | 'dark'
export type Sound = 'on' | 'off'
const THEME_KEY = 'aristoteles.theme'
const SOUND_KEY = 'aristoteles.sound'

// A saved choice wins; without one the browser's own preference decides.
export const themeOf = (saved: string | null, systemDark: boolean): Theme =>
  saved === 'light' || saved === 'dark' ? saved : systemDark ? 'dark' : 'light'
// The sound is off unless this browser saved it on.
export const soundOf = (saved: string | null): Sound => saved === 'on' ? 'on' : 'off'

// Stable identities come from the wait's domain subject, its address, kind and owed move.
// The identity list is only an in-memory comparison baseline; owner waits remain derived.
export const waitIdentity = (wait: OwnerWait): string => {
  const subject = wait.subject
  const address = subject._tag === 'Project' ? [subject._tag]
    : subject._tag === 'Task' ? [subject._tag, subject.task.key]
      : subject._tag === 'Proposal' ? [subject._tag, subject.proposal.key]
        : subject._tag === 'Act' ? [subject._tag, subject.act.key]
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

// Storage can be refused (private mode, a blocked origin): the theme then follows the system
// preference for this visit instead of failing the page.
const stored = (key: string): string | null => {
  try { return localStorage.getItem(key) } catch { return null }
}
const keep = (key: string, value: string): void => {
  try { localStorage.setItem(key, value) } catch { /* the preference lasts this visit only */ }
}
const systemDark = (): boolean =>
  globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches === true
const startTheme = (): Theme => themeOf(stored(THEME_KEY), systemDark())

// The tokens on the document decide the colors; set them before the shell renders.
if (typeof document !== 'undefined') document.documentElement.dataset.theme = startTheme()

export const useTheme = (): readonly [Theme, () => void] => {
  const [theme, setTheme] = useState<Theme>(startTheme)
  useEffect(() => { document.documentElement.dataset.theme = theme }, [theme])
  // Until the owner picks one, follow the browser's preference while the page is open.
  useEffect(() => {
    const media = globalThis.matchMedia?.('(prefers-color-scheme: dark)')
    if (!media) return
    const follow = (event: MediaQueryListEvent) => {
      if (stored(THEME_KEY) === null) setTheme(event.matches ? 'dark' : 'light')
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
    // Browsers require audio to be unlocked by a user gesture. Resume here, while this
    // preference button's click is still the gesture.
    if (next === 'on') unlockAudio()
    setOn(next)
  }
  return [on, flip] as const
}

let audio: AudioContext | null = null
const ensureAudio = (): AudioContext | null => {
  const Audio = globalThis.AudioContext
  if (!Audio) return null
  try {
    audio ??= new Audio()
    return audio
  } catch {
    // The expected refusal when the browser has no audio device.
    return null
  }
}
const unlockAudio = (): void => {
  const context = ensureAudio()
  // A browser that refuses to resume audio stays silent; the waits list still shows.
  if (context) void context.resume().catch(() => {})
}

// One short note when the owner's list grows. The first growth may come after any click on the
// page, so try the context then too; a browser that still refuses stays silent.
const play = (): void => {
  const context = ensureAudio()
  if (!context) return
  const strike = (): void => {
    if (context.state !== 'running') return
    try {
      const note = context.createOscillator()
      const gain = context.createGain()
      note.type = 'sine'
      note.frequency.value = 660
      gain.gain.setValueAtTime(0.05, context.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.2)
      note.connect(gain)
      gain.connect(context.destination)
      note.start()
      note.stop(context.currentTime + 0.22)
    } catch {
      // No audio in this browser: the waits list still shows.
    }
  }
  if (context.state === 'running') strike()
  // The expected refusal before a user gesture unlocks audio; the next click tries again.
  else void context.resume().then(strike).catch(() => {})
}

export const useChime = (waits: readonly OwnerWait[], on: Sound): void => {
  const identities = waits.map(waitIdentity)
  const signature = JSON.stringify(identities)
  const seen = useRef<readonly string[] | null>(null)
  const hear = useRef(on)
  hear.current = on
  useEffect(() => {
    const ring = chimeFor(seen.current, identities, hear.current)
    seen.current = identities
    if (ring) play()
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
