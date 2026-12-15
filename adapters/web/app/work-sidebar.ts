// The left slide-in sidebar: finished tasks and browser-local display settings. Nothing here
// changes the project; the finished list derives from the project and its journal events.
import { html } from 'htm/preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import {
  runRoot, taskMembership,
  type Of, type Project, type StoredEvent, type Task, type TaskKey,
} from '../../../core/schema/project.ts'
import { icon, icons } from './icons.ts'
import { ticketColour } from './ticket-colour.ts'
import {
  ALERT_EVENTS, useDisplayPreferences,
  type AlertEvent, type ThemeChoice,
} from './theme.ts'

export const FINISHED_TASKS_LIMIT = 10

export interface FinishedTask {
  readonly task: Task
  readonly key: Of<typeof TaskKey>
  readonly title: string
  readonly ticket: Of<typeof TaskKey>
  readonly ticketTitle: string
  readonly colour: string
  readonly finishedAt: number
}

// Done current tasks, newest first by the time of the event that finished them, at most the
// last ten. Replaced parts are history and do not appear.
export const finishedTasks = (
  project: Project, events: readonly StoredEvent[],
): readonly FinishedTask[] => {
  const eventByNumber = new Map(events.map((event) => [event.number, event]))
  return [...project.tasks.values()]
    .filter((task) => task.phase._tag === 'Done' && taskMembership(project, task) === 'Current')
    .map((task) => {
      const root = runRoot(project, task)
      return {
        task,
        key: task.key,
        title: String(task.name),
        ticket: root.key,
        ticketTitle: String(root.name),
        colour: ticketColour(root.key),
        finishedAt: eventByNumber.get(task.changedIn)?.at.epochMilliseconds ?? 0,
      }
    })
    .sort((left, right) => right.finishedAt - left.finishedAt
      || Number(right.task.changedIn) - Number(left.task.changedIn)
      || String(left.key).localeCompare(String(right.key)))
    .slice(0, FINISHED_TASKS_LIMIT)
}

// A readable local date and time for a finished event.
export const finishedTimeWords = (at: number): string =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(at))

const ALERT_EVENT_WORDS: Readonly<Record<AlertEvent, string>> = {
  you: 'Something waits for you',
  down: 'A staff member stops answering',
  raise: 'A task is raised',
  ticket: 'A ticket is finished',
}

const THEME_OPTIONS: readonly { readonly value: ThemeChoice; readonly label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
]

export interface WorkSidebarProps {
  readonly project: Project
  readonly events: readonly StoredEvent[]
  readonly openTask: (key: Of<typeof TaskKey>) => void
  readonly onClose: () => void
}

function WorkSidebar({ project, events, openTask, onClose }: WorkSidebarProps) {
  const { preferences, setTheme, setAnimation, setSound, setAlert, testSound } = useDisplayPreferences()
  const close = useRef<HTMLButtonElement>(null)
  // The listener is attached before paint, so an Escape pressed as soon as the drawer appears
  // is never lost to a passive effect's later flush.
  useLayoutEffect(() => {
    const on = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [onClose])
  useLayoutEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    close.current?.focus()
    return () => { if (opener?.isConnected) opener.focus() }
  }, [])
  const finished = finishedTasks(project, events)
  const soundOn = preferences.sound === 'on'
  return html`<div class="scrim" onClick=${onClose}></div>
    <aside class="prefs" aria-label="Finished tasks and display">
      <div class="prh">
        <span class="crumb2">${icon(icons.folder, 18)}<b>Finished tasks and display</b></span>
        <button class="btn" type="button" ref=${close} onClick=${onClose}>Close</button>
      </div>
      <section class="dsec first">
        <h3>Finished tasks</h3>
        ${finished.length === 0
          ? html`<p class="prn">Nothing finished yet.</p>`
          : html`<ol class="dlist">
              ${finished.map((row) => html`<li key=${row.key}>
                <button class="dt" type="button" onClick=${() => openTask(row.key)}>
                  <span><i style=${{ background: row.colour }} aria-hidden="true"></i>${row.title}</span>
                  <small>${row.ticketTitle} · ${finishedTimeWords(row.finishedAt)}</small>
                </button>
              </li>`)}
              <li class="prn">Older work: ask the host</li>
            </ol>`}
      </section>
      <section class="dsec">
        <h3>Display</h3>
        <p class="prn">How this page looks and sounds in this browser only.</p>
        <fieldset>
          <legend class="vh">Theme</legend>
          <div class="seg3" role="radiogroup" aria-label="Theme">
            ${THEME_OPTIONS.map(({ value, label }) => html`<label key=${value}>
              <input type="radio" name="theme" value=${value}
                checked=${preferences.theme === value}
                onChange=${() => setTheme(value)} />
              <span>${label}</span>
            </label>`)}
          </div>
        </fieldset>
        <label class="sw2r">
          <span><b>Animation</b><small>Moving work, glowing warnings, fading cards.</small></span>
          <input type="checkbox" role="switch" aria-label="Animation"
            checked=${preferences.animation === 'on'}
            onChange=${() => setAnimation(preferences.animation === 'on' ? 'off' : 'on')} />
        </label>
        <label class="sw2r">
          <span><b>Sound on alerts</b><small>Plays a chime for the events you pick below.</small></span>
          <input type="checkbox" role="switch" aria-label="Sound on alerts"
            checked=${soundOn}
            onChange=${() => setSound(soundOn ? 'off' : 'on')} />
        </label>
        <fieldset class="evs" disabled=${!soundOn}>
          <legend class="vh">Which events chime</legend>
          ${ALERT_EVENTS.map((event) => html`<label key=${event}>
            <input type="checkbox" data-ev=${event}
              checked=${preferences.alerts[event] === 'on'}
              disabled=${!soundOn}
              onChange=${() => setAlert(event, preferences.alerts[event] === 'on' ? 'off' : 'on')} />
            ${ALERT_EVENT_WORDS[event]}
          </label>`)}
        </fieldset>
        <button class="btn" type="button" onClick=${testSound}>Play the alert sound</button>
      </section>
    </aside>`
}
export const workSidebar = (props: Parameters<typeof WorkSidebar>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${WorkSidebar} ...${props} key=${key} />`
