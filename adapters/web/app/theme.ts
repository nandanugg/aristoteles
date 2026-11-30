// The page's own preferences: light or dark, and a sound when something new waits for the owner.
// They live in this browser, not in the project: nothing here is journaled.
import { useEffect, useRef, useState } from 'preact/hooks'

export type Theme = 'light' | 'dark'
const THEME_KEY = 'aristoteles.theme'
const SOUND_KEY = 'aristoteles.sound'

const stored = (key: string): string | null => {
  try { return localStorage.getItem(key) } catch { return null }
}
const keep = (key: string, value: string): void => {
  try { localStorage.setItem(key, value) } catch {}
}

export const useTheme = (): readonly [Theme, () => void] => {
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = stored(THEME_KEY)
    if (saved === 'light' || saved === 'dark') return saved
    return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  })
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    keep(THEME_KEY, theme)
  }, [theme])
  return [theme, () => setTheme(theme === 'dark' ? 'light' : 'dark')] as const
}

export const useSound = (): readonly [boolean, () => void] => {
  const [on, setOn] = useState(() => stored(SOUND_KEY) !== 'off')
  useEffect(() => { keep(SOUND_KEY, on ? 'on' : 'off') }, [on])
  return [on, () => setOn(!on)] as const
}

// One short note when the owner's list grows; a browser that refuses to play stays silent.
const play = (): void => {
  try {
    const Audio = globalThis.AudioContext
    if (!Audio) return
    const context = new Audio()
    const note = context.createOscillator()
    const gain = context.createGain()
    note.frequency.value = 660
    gain.gain.value = 0.05
    note.connect(gain)
    gain.connect(context.destination)
    note.start()
    note.stop(context.currentTime + 0.09)
    note.addEventListener('ended', () => { void context.close() })
  } catch {}
}

export const useChime = (count: number, on: boolean): void => {
  const seen = useRef<number | null>(null)
  useEffect(() => {
    if (on && seen.current !== null && count > seen.current) play()
    seen.current = count
  }, [count, on])
}
