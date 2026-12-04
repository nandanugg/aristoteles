import { html } from 'htm/preact'
import { useEffect, useState } from 'preact/hooks'
import type { History as ProjectHistory } from '../../../core/state/history.ts'
import type { ApprovedFiles, Of, Project, ProposalKey, StaffSessionKey, StoredEvent, Submission } from '../../../core/schema/project.ts'
import { ownerWaits } from '../../../core/derived/project/owner-waits.ts'
import type { ProposalReply } from './project-api.ts'
import { onboardingView } from './project-onboarding.ts'
import { boardView } from './project-board.ts'
import { staffView } from './project-staff.ts'
import { directionsView, directionModal } from './project-directions.ts'
import { terminalView, terminalDialog } from './project-terminal.ts'
import { gear as gearPanel } from './project-gear.ts'
import { waitsView } from './project-waits.ts'
import { useTheme, useSound, useChime, themeMark, soundMark } from './theme.ts'
import { icons, icon } from './icons.ts'

export type Screen = 'onboarding' | 'board' | 'staff' | 'directions' | 'waits' | 'terminal'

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
  { id: 'board', label: 'Board', mark: icon(icons.work, 15) },
  { id: 'staff', label: 'Staff', mark: icon(icons.bot, 15) },
  { id: 'directions', label: 'Directions', mark: icon(icons.review, 15) },
  { id: 'waits', label: 'Waits for you', mark: icon(icons.decide, 15) },
  { id: 'terminal', label: 'Terminals', mark: icon(icons.play, 15) },
]

const screenOf = (): Screen => {
  const hash = location.hash.replace(/^#/u, '')
  return SCREENS.find(({ id }) => id === hash)?.id ?? 'onboarding'
}

export interface CountProps {
  readonly n: number
  readonly key?: string | number
}
const Count = ({ n }: CountProps) =>
  n > 0 ? html`<span class="badge" aria-label=${`${n} waiting`}>${n > 9 ? '9+' : n}</span>` : null
export const count = (props: CountProps): ReturnType<typeof html> =>
  html`<${Count} ...${props} />`

export interface AppShellProps {
  readonly project: Project
  readonly history: ProjectHistory
  readonly events: readonly StoredEvent[]
  readonly submit: (submission: Submission) => Promise<ProposalReply>
  readonly markerFiles: () => Promise<Of<typeof ApprovedFiles>>
  readonly key?: string | number
}
function AppShell({ project, history, events, submit, markerFiles }: AppShellProps) {
  const [screen, setScreen] = useState<Screen>(screenOf())
  const [terminal, setTerminal] = useState<Of<typeof StaffSessionKey> | null>(null)
  const [direction, setDirection] = useState<{ readonly key: Of<typeof ProposalKey> } | null>(null)
  const [gear, setGear] = useState(false)
  const [sidebar, setSidebar] = useState(location.hash === '#staff')
  const [theme, flipTheme] = useTheme()
  const [sound, flipSound] = useSound()
  const waits = ownerWaits(project, project.owner)
  useChime(waits, sound)
  useEffect(() => {
    const onHash = () => setScreen(screenOf())
    addEventListener('hashchange', onHash)
    return () => removeEventListener('hashchange', onHash)
  }, [])
  const go = (next: Screen) => {
    if (location.hash !== '#' + next) window.history.pushState(null, '', '#' + next)
    setScreen(next)
  }
  const props: ScreenProps = {
    project, history, events, submit, markerFiles,
    openTerminal: setTerminal,
    openDirection: (key) => setDirection({ key }),
    go,
  }
  const body = screen === 'board' ? boardView(props)
    : screen === 'staff' ? staffView(props)
      : screen === 'directions' ? directionsView(props)
        : screen === 'waits' ? waitsView(props)
          : screen === 'terminal' ? terminalView(props)
            : onboardingView(props)
  const title = screen === 'waits' ? 'Waits for you' : screen === 'onboarding' ? 'Set up the project'
    : screen === 'board' ? `${project.owner.name} / board` : screen === 'staff' ? 'Staff'
      : screen === 'directions' ? 'Directions' : 'Terminals'
  return html`<div class="layout">
    <nav class=${sidebar ? 'sidebar' : 'sidebar folded'} aria-label="Project">
      <div class="sidebar-head">
        <button class="icon-button fold" aria-expanded=${sidebar}
          aria-label=${sidebar ? 'Hide the sidebar' : 'Show the sidebar'}
          onClick=${() => setSidebar(!sidebar)}>${icon(icons.panel, 18)}</button>
        <div class="crumb">${icon(icons.folder)}<strong>${project.owner.name}</strong></div>
      </div>
      <div class="sidebar-list">
        <ul class="picker" aria-label="Screens">
          ${SCREENS.map(({ id, label, mark }) => html`<li key=${id}>
            <button class="project" aria-current=${screen === id ? 'page' : undefined}
              onClick=${() => go(id)}>
              <span class="role-mark">${mark}</span>
              <span class="title">${label}</span>
              ${id === 'waits' ? count({ n: waits.length }) : null}
            </button>
          </li>`)}
        </ul>
        <p class="muted sidebar-note">${project.phase._tag}</p>
      </div>
      <div class="sidebar-foot">
        <button class="icon-button" aria-label="Settings" onClick=${() => setGear(true)}>${icon(icons.gear, 18)}</button>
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
    ${direction ? directionModal({ project, proposalKey: direction.key,
      submit, onClose: () => setDirection(null) }) : null}
    ${gear ? gearPanel({ project, events, submit, markerFiles,
      theme, flipTheme, sound, flipSound,
      openDirection: (key: Parameters<ScreenProps['openDirection']>[0]) => { setGear(false); setDirection({ key }) },
      onClose: () => setGear(false) }) : null}
  </div>`
}
export const appShell = (props: AppShellProps): ReturnType<typeof html> =>
  html`<${AppShell} ...${props} />`
