import { Result, Schema } from 'effect'
import { h, render } from 'preact'
import { ApprovedFiles, type Projection, type StoredEvent, type Submission } from '../../../core/schema/project.ts'
import type { History } from '../../../core/state/history.ts'
import { readPosition } from '../../../core/state/project.ts'
import { openProjectSnapshot, postProjectSubmission } from './project-api.ts'
import { OpeningView } from './project-onboarding.ts'
import { AppShell } from './project-shell.ts'
import { receiveProjectPayload, replaceProjectSnapshot, type PageProject } from './project-state.ts'

const url = (path: string) => new URL('/api/project/' + path, location.origin)
const root = document.querySelector('#app') ?? document.querySelector('main')!
const status = document.querySelector('[role="status"]')
const say = (text: string) => { if (status) status.textContent = text }
const snapshot = url('snapshot')
let page: PageProject
const submit = (input: Submission) => postProjectSubmission(url('submissions'), snapshot, page, input)
const markerFiles = async () => Schema.decodeUnknownSync(ApprovedFiles, { onExcessProperty: 'error' })(
  await (await fetch(url('activation-files'))).json(),
)
const draw = (project: Projection, history: History, events: readonly StoredEvent[]) => {
  root.setAttribute('data-read', String(project?.read ?? 0))
  say('')
  render(project
    ? h(AppShell, { project, history, events, submit, markerFiles })
    : h(OpeningView, { submit }), root)
}
const opened = await openProjectSnapshot(snapshot, (state) => draw(state, page.history(), page.events()))
if (Result.isFailure(opened)) {
  // The server's own reason, for example a directory with no Git user name.
  say(opened.failure.why)
} else {
  page = opened.success
  draw(page.current(), page.history(), page.events())
  const catchUp = async () => {
    try {
      const changes = url('events')
      changes.searchParams.set('after', String(readPosition(page.current())))
      const update = await fetch(changes)
      if (!update.ok || Result.isFailure(receiveProjectPayload(page, await update.json()))) {
        const fresh = await fetch(snapshot)
        if (!fresh.ok || Result.isFailure(replaceProjectSnapshot(page, await fresh.json()))) throw new Error('Project unavailable')
      }
      say('')
    } catch {
      say('Project connection unavailable. Reconnecting…')
    }
    setTimeout(catchUp, 50)
  }
  setTimeout(catchUp, 50)
}
