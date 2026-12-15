// The left slide-in sidebar: finished tasks and browser-local display settings. Nothing here
// changes the project; the finished list derives from the project and its journal events.
import { DateTime } from 'effect'
import { html } from 'htm/preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import {
  runRoot, taskMembership,
  type Name, type Of, type Project, type StoredEvent, type Task, type TaskKey, type Timestamp,
} from '../../../core/schema/project.ts'
import { icon, icons } from './icons.ts'
import { ticketColour } from './ticket-colour.ts'
import { ALERT_EVENTS, type DisplayPreferencesControls } from './theme.ts'
import {
  finishedTaskLineWords, sidebarAlertEventWords, sidebarAlertEventsLegendWords,
  sidebarAnimationLabelWords, sidebarAnimationNoteWords, sidebarCloseWords,
  sidebarDisplayHeadingWords, sidebarDisplayNoteWords, sidebarFinishedEmptyWords,
  sidebarFinishedHeadingWords, sidebarHeadingWords, sidebarOlderWorkWords,
  sidebarSoundLabelWords, sidebarSoundNoteWords, sidebarTestSoundWords,
  sidebarThemeLabelWords, sidebarThemeOptions,
} from '../../words/project.ts'

export { finishedTimeWords } from '../../words/project.ts'

export const FINISHED_TASKS_LIMIT = 10

type FinishedTask = Readonly<{
  readonly task: Task
  readonly key: Of<typeof TaskKey>
  readonly title: Of<typeof Name>
  readonly ticket: Of<typeof TaskKey>
  readonly ticketTitle: Of<typeof Name>
  readonly finishedAt: Of<typeof Timestamp>
}>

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
        title: task.name,
        ticket: root.key,
        ticketTitle: root.name,
        finishedAt: eventByNumber.get(task.changedIn)?.at ?? DateTime.makeUnsafe(0),
      }
    })
    .sort((left, right) => right.finishedAt.epochMilliseconds - left.finishedAt.epochMilliseconds
      || Number(right.task.changedIn) - Number(left.task.changedIn)
      || String(left.key).localeCompare(String(right.key)))
    .slice(0, FINISHED_TASKS_LIMIT)
}

function WorkSidebar({ project, events, openTask, onClose, display }: {
  readonly project: Project
  readonly events: readonly StoredEvent[]
  readonly openTask: (key: Of<typeof TaskKey>) => void
  readonly onClose: () => void
  readonly display: DisplayPreferencesControls
}) {
  const { preferences, setTheme, setAnimation, setSound, setAlert, testSound } = display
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
    <aside class="prefs" id="prefs" aria-label=${sidebarHeadingWords}>
      <div class="prh">
        <span class="crumb2">${icon(icons.folder, 18)}<b>${sidebarHeadingWords}</b></span>
        <button class="btn" type="button" ref=${close} onClick=${onClose}>${sidebarCloseWords}</button>
      </div>
      <section class="dsec first">
        <h3>${sidebarFinishedHeadingWords}</h3>
        ${finished.length === 0
          ? html`<p class="prn">${sidebarFinishedEmptyWords}</p>`
          : html`<ol class="dlist">
              ${finished.map((row) => html`<li key=${row.key}>
                <button class="dt" type="button" onClick=${() => openTask(row.key)}>
                  <span><i style=${{ background: ticketColour(row.ticket) }} aria-hidden="true"></i>${row.title}</span>
                  <small>${finishedTaskLineWords(row.ticketTitle, row.finishedAt.epochMilliseconds)}</small>
                </button>
              </li>`)}
              <li class="prn">${sidebarOlderWorkWords}</li>
            </ol>`}
      </section>
      <section class="dsec">
        <h3>${sidebarDisplayHeadingWords}</h3>
        <p class="prn">${sidebarDisplayNoteWords}</p>
        <fieldset>
          <legend class="vh">${sidebarThemeLabelWords}</legend>
          <div class="seg3" role="radiogroup" aria-label=${sidebarThemeLabelWords}>
            ${sidebarThemeOptions.map(({ value, label }) => html`<label key=${value}>
              <input type="radio" name="theme" value=${value}
                checked=${preferences.theme === value}
                onChange=${() => setTheme(value)} />
              <span>${label}</span>
            </label>`)}
          </div>
        </fieldset>
        <label class="sw2r">
          <span><b>${sidebarAnimationLabelWords}</b><small>${sidebarAnimationNoteWords}</small></span>
          <input type="checkbox" role="switch" aria-label=${sidebarAnimationLabelWords}
            checked=${preferences.animation === 'on'}
            onChange=${() => setAnimation(preferences.animation === 'on' ? 'off' : 'on')} />
        </label>
        <label class="sw2r">
          <span><b>${sidebarSoundLabelWords}</b><small>${sidebarSoundNoteWords}</small></span>
          <input type="checkbox" role="switch" aria-label=${sidebarSoundLabelWords}
            checked=${soundOn}
            onChange=${() => setSound(soundOn ? 'off' : 'on')} />
        </label>
        <fieldset class="evs" disabled=${!soundOn}>
          <legend class="vh">${sidebarAlertEventsLegendWords}</legend>
          ${ALERT_EVENTS.map((event) => html`<label key=${event}>
            <input type="checkbox" data-ev=${event}
              checked=${preferences.alerts[event] === 'on'}
              disabled=${!soundOn}
              onChange=${() => setAlert(event, preferences.alerts[event] === 'on' ? 'off' : 'on')} />
            ${sidebarAlertEventWords[event]}
          </label>`)}
        </fieldset>
        <button class="btn" type="button" onClick=${testSound}>${sidebarTestSoundWords}</button>
      </section>
    </aside>`
}
export const workSidebar = (props: Parameters<typeof WorkSidebar>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${WorkSidebar} ...${props} key=${key} />`
