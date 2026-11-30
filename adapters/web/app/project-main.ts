import { Result, Schema } from 'effect'
import { h, render } from 'preact'
import { ApprovedFiles, type Projection, type Submission } from '../../../core/schema/project.ts'
import type { History } from '../../../core/state/history.ts'
import { readPosition } from '../../../core/state/project.ts'
import { postProjectSubmission } from './project-api.ts'
import { OpeningView } from './project-onboarding.ts'
import { AppShell } from './project-shell.ts'
import { openPageProject, receiveProjectPayload, replaceProjectSnapshot, type PageProject } from './project-state.ts'

const url = (path: string) => new URL('/api/project/' + path, location.origin)
const root = document.querySelector('#app') ?? document.querySelector('main')!
const status = document.querySelector('[role="status"]')
const say = (text: string) => { if (status) status.textContent = text }
const snapshot = url('snapshot')
const response = await fetch(snapshot)
if (!response.ok) {
  say('The project journal could not be opened.')
} else {
  const initial: unknown = await response.json()
  let page: PageProject
  const submit = (input: Submission) => postProjectSubmission(url('submissions'), snapshot, page, input)
  const markerFiles = async () => Schema.decodeUnknownSync(ApprovedFiles, { onExcessProperty: 'error' })(
    await (await fetch(url('activation-files'))).json(),
  )
  const draw = (project: Projection, history: History) => {
    root.setAttribute('data-read', String(project?.read ?? 0))
    say('')
    render(project
      ? h(AppShell, { project, history, submit, markerFiles })
      : h(OpeningView, { submit }), root)
  }
  page = Result.getOrThrow(openPageProject(initial, (state) => draw(state, page.history())))
  draw(page.current(), page.history())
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
