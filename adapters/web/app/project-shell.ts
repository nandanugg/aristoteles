import { html } from 'htm/preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { History as ProjectHistory } from '../../../core/state/history.ts'
import type { ApprovedFiles, Of, Project, ProposalKey, StaffSessionKey, StoredEvent, Submission } from '../../../core/schema/project.ts'
import type { ProposalReply } from './project-api.ts'
import { onboardingView } from './project-onboarding.ts'
import { terminalDialog } from './project-terminal.ts'
import { useTheme, useSound, themeMark, soundMark } from './theme.ts'
import { icons, icon } from './icons.ts'

export type Screen = 'onboarding' | 'board'

export interface ScreenProps {
  readonly project: Project
  readonly history: ProjectHistory
  readonly events: readonly StoredEvent[]
  readonly submit: (submission: Submission) => Promise<ProposalReply>
  readonly markerFiles: () => Promise<Of<typeof ApprovedFiles>>
  readonly openTerminal: (key: Of<typeof StaffSessionKey>) => void
  readonly openDirection: (key: Of<typeof ProposalKey>) => void
  readonly go: (screen: Screen) => void
}

const SCREENS: ReadonlyArray<{ readonly id: Screen; readonly label: string; readonly mark: ReturnType<typeof icon> }> = [
  { id: 'onboarding', label: 'Onboarding', mark: icon(icons.folder, 15) },
]

// The page opens by phase (B65): the setup steps before activation, the board once work
// starts. An unknown hash goes to that phase's screen; a known screen stays reachable from
// the sidebar.
const phaseScreen = (project: Project): Screen =>
  project.phase._tag === 'Onboarding' ? 'onboarding' : 'board'
const screenOf = (project: Project): Screen => {
  const hash = location.hash.replace(/^#/u, '')
  return SCREENS.find(({ id }) => id === hash)?.id ?? phaseScreen(project)
}

function AppShell({ project, name, history, events, submit, markerFiles }: {
  readonly project: Project
  readonly name: string
  readonly history: ProjectHistory
  readonly events: readonly StoredEvent[]
  readonly submit: (submission: Submission) => Promise<ProposalReply>
  readonly markerFiles: () => Promise<Of<typeof ApprovedFiles>>
}) {
  const [screen, setScreen] = useState<Screen>(screenOf(project))
  const [terminal, setTerminal] = useState<Of<typeof StaffSessionKey> | null>(null)
  // The sidebar starts open and remembers its fold in this browser.
  const [sidebar, setSidebar] = useState(() => {
    try { return localStorage.getItem('aristoteles.sidebar') !== 'folded' } catch { return true }
  })
  const fold = (open: boolean) => {
    setSidebar(open)
    try { localStorage.setItem('aristoteles.sidebar', open ? 'open' : 'folded') } catch { /* storage can be refused */ }
  }
  const [theme, flipTheme] = useTheme()
  const [sound, flipSound] = useSound()
  useEffect(() => {
    const onHash = () => setScreen(screenOf(project))
    addEventListener('hashchange', onHash)
    return () => removeEventListener('hashchange', onHash)
  }, [project.phase._tag])
  // The board follows the phase live: once work starts, Set up gives way without a reload.
  // A page opened directly at #onboarding on an already started project keeps its hash.
  const previousPhase = useRef(project.phase._tag)
  useEffect(() => {
    const changed = previousPhase.current !== project.phase._tag
    previousPhase.current = project.phase._tag
    if (changed && project.phase._tag === 'Started')
      setScreen((current) => current === 'onboarding' ? 'board' : current)
  }, [project.phase._tag])
  const go = (next: Screen) => {
    if (location.hash !== '#' + next) window.history.pushState(null, '', '#' + next)
    setScreen(next)
  }
  const props: ScreenProps = {
    project, history, events, submit, markerFiles,
    openTerminal: setTerminal,
    openDirection: () => {},
    go,
  }
  const body = onboardingView(props)
  const label = SCREENS.find(({ id }) => id === screen)?.label ?? 'Board'
  const title = screen === 'onboarding' ? `Set up ${name}` : `${name} / ${label.toLowerCase()}`
  return html`<div class="layout">
    <nav class=${sidebar ? 'sidebar' : 'sidebar folded'} aria-label="Project">
      <div class="sidebar-head">
        <button class="icon-button fold" aria-expanded=${sidebar}
          aria-label=${sidebar ? 'Hide the sidebar' : 'Show the sidebar'}
          onClick=${() => fold(!sidebar)}>${icon(icons.panel, 18)}</button>
        <div class="crumb">${icon(icons.folder)}<strong>${name} / ${label}</strong></div>
      </div>
      <div class="sidebar-list">
        <ul class="picker" aria-label="Screens">
          ${SCREENS.map(({ id, label, mark }) => html`<li key=${id}>
            <button class="project" aria-current=${screen === id ? 'page' : undefined}
              onClick=${() => go(id)}>
              <span class="role-mark">${mark}</span>
              <span class="title">${label}</span>
            </button>
          </li>`)}
        </ul>
        <p class="muted sidebar-note">${project.phase._tag}</p>
      </div>
      <div class="sidebar-foot">
        <button class="icon-button preference theme" type="button"
          aria-label=${theme === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme'}
          aria-pressed=${theme === 'dark'}
          title=${theme === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme'}
          onClick=${flipTheme}>${themeMark(theme)}</button>
        <button class="icon-button preference sound" type="button"
          aria-label=${sound === 'on' ? 'Turn the sound off' : 'Turn the sound on'}
          aria-pressed=${sound === 'on'}
          title=${sound === 'on' ? 'Turn the sound off' : 'Turn the sound on'}
          onClick=${flipSound}>${soundMark(sound)}</button>
      </div>
    </nav>
    <main class="canvas">
      <header class="dash-head"><h1>${title}</h1></header>
      ${body}
    </main>
    ${terminal ? terminalDialog({ project, sessionKey: terminal,
      onClose: () => setTerminal(null) }) : null}
  </div>`
}
export const appShell = (props: Parameters<typeof AppShell>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${AppShell} ...${props} key=${key} />`
