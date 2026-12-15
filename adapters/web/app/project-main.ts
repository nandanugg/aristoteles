import { Result, Schema } from 'effect'
import { render } from 'preact'
import {
  ApprovedFiles, ProjectName,
  type Of, type Projection, type Refusal, type StoredEvent, type Submission,
} from '../../../core/schema/project.ts'
import type { History } from '../../../core/state/history.ts'
import { readPosition } from '../../../core/state/project.ts'
import {
  connectionAfterFailure, connectionAfterSuccess, connectionStale, type PageConnection,
} from './connection.ts'
import { openProjectSnapshot, postProjectSubmission } from './project-api.ts'
import { appShell } from './project-shell.ts'
import { workShell } from './work-shell.ts'
import { receiveProjectPayload, replaceProjectSnapshot, type PageProject } from './project-state.ts'

const url = (path: string) => new URL('/api/project/' + path, location.origin)
const root = document.querySelector('#app') ?? document.querySelector('main')!
const status = document.querySelector('[role="status"]')
const refusal = document.querySelector<HTMLElement>('#page-refusal')
const refusalText = document.querySelector<HTMLElement>('[data-page-refusal-text]')
const refusalDismiss = document.querySelector<HTMLButtonElement>('[data-page-refusal-dismiss]')
let connectionProblem = ''
let renderProblem = ''
let guidanceProblem = ''
// The legacy screens keep a hash address; everything else draws the new work page shell.
const legacyHash = (): boolean => {
  const hash = location.hash.replace(/^#/u, '')
  return hash === 'board' || hash === 'staff' || hash === 'directions' ||
    hash === 'waits' || hash === 'terminal'
}
const showStatus = () => {
  if (status) {
    status.textContent = renderProblem || guidanceProblem ||
      (legacyHash() ? connectionProblem : '')
  }
}
const dismissRefusal = () => {
  if (refusal) refusal.hidden = true
  if (refusalText) refusalText.textContent = ''
}
const showRefusal = (failure: Refusal) => {
  if (!refusal || !refusalText) return
  refusalText.textContent = failure.code + ' · ' + failure.why
  refusal.hidden = false
}
refusalDismiss?.addEventListener('click', dismissRefusal)
const snapshot = url('snapshot')
let page: PageProject
let projectName = 'the project'
let folderName = ''
let currentProject: Of<typeof ProjectName> = ProjectName.make('project')
let connection: PageConnection = connectionAfterFailure(null, Date.now())
// The server names the directory; the page title and crumb use that name, not the owner's.
const loadName = async () => {
  try {
    const health = await (await fetch(new URL('/health', location.origin))).json() as {
      readonly name?: unknown; readonly dir?: unknown; readonly status?: unknown
    }
    if (typeof health.name === 'string' && health.name.trim()) {
      projectName = health.name.trim()
      const decoded = Schema.decodeUnknownResult(ProjectName)(projectName)
      if (Result.isSuccess(decoded)) currentProject = decoded.success
    }
    if (typeof health.dir === 'string' && health.dir.trim()) {
      const parts = health.dir.trim().split(/[\\/]+/u).filter((part) => part !== '')
      const base = parts.at(-1)
      if (base !== undefined) folderName = base
    }
    guidanceProblem = typeof health.status === 'string' && health.status !== 'ok' ? health.status : ''
    showStatus()
  } catch {
    // A health read that fails leaves the neutral name; the page still draws.
  }
}
await loadName()
const submit = async (input: Submission) => {
  // A new act replaces the last refusal; a dismissal or a successful act leaves none.
  dismissRefusal()
  const reply = await postProjectSubmission(url('submissions'), snapshot, page, input)
  if (Result.isFailure(reply)) showRefusal(reply.failure)
  return reply
}
const markerFiles = async () => Schema.decodeUnknownSync(ApprovedFiles, { onExcessProperty: 'error' })(
  await (await fetch(url('activation-files'))).json(),
)
const viewOf = (
  project: Projection, history: History, events: readonly StoredEvent[],
) => {
  if (!project) return null
  if (legacyHash())
    return appShell({ project, name: projectName, history, events, submit, markerFiles })
  return workShell({
    folder: folderName || projectName,
    projectName,
    currentProject,
    project,
    history,
    events,
    submit,
    markerFiles,
    connection,
  })
}
// The page claims only the read it has drawn. A render that throws leaves data-read where the
// last good draw left it; the next poll sees the fold ahead of that mark and draws again, so a
// render error is retried and named instead of silently freezing the page.
let drawn: ReturnType<typeof readPosition> | null = null
const draw = (project: Projection, history: History, events: readonly StoredEvent[]) => {
  try {
    // The host opens the project before the page is shown (B66); an unopened page draws
    // nothing and leaves the status line to report why it has no project.
    render(viewOf(project, history, events), root)
  } catch (error) {
    // A draw fault is never swallowed: the owner sees the thrown message and the console keeps
    // the stack, so the next fault is diagnosable instead of a frozen page.
    console.error('The page could not draw the project.', error)
    const why = error instanceof Error ? error.message : String(error)
    renderProblem = 'The page could not draw the project: ' + why + ' It will try again on the next check.'
    showStatus()
    return
  }
  root.setAttribute('data-read', String(project?.read ?? 0))
  drawn = readPosition(project)
  renderProblem = ''
  showStatus()
}
const opened = await openProjectSnapshot(snapshot, (state) => draw(state, page.history(), page.events()))
if (Result.isFailure(opened)) {
  // The server's own reason for a failed opening.
  if (status) status.textContent = opened.failure.why
} else {
  page = opened.success
  connection = connectionAfterSuccess(Date.now())
  draw(page.current(), page.history(), page.events())
  const onLocation = () => draw(page.current(), page.history(), page.events())
  window.addEventListener('popstate', onLocation)
  window.addEventListener('hashchange', onLocation)
  const catchUp = async () => {
    try {
      // A fold that the previous draw could not show stays ahead of data-read until a draw
      // succeeds. Retry it before asking for more events, even when no event waits.
      if (drawn !== readPosition(page.current()))
        draw(page.current(), page.history(), page.events())
      const changes = url('events')
      changes.searchParams.set('after', String(readPosition(page.current())))
      const update = await fetch(changes)
      const problem = update.headers.get('x-project-status')
      guidanceProblem = problem ? decodeURIComponent(problem) : ''
      if (!update.ok || Result.isFailure(receiveProjectPayload(page, await update.json()))) {
        const fresh = await fetch(snapshot)
        if (!fresh.ok || Result.isFailure(replaceProjectSnapshot(page, await fresh.json()))) throw new Error('Project unavailable')
      }
      const wasStale = connectionStale(connection)
      connection = connectionAfterSuccess(Date.now())
      connectionProblem = ''
      if (wasStale) draw(page.current(), page.history(), page.events())
      else showStatus()
    } catch {
      // The expected reconnect path: a dropped event poll or snapshot read. The page names it
      // and retries; no other fault is possible here because the reads return refusals above.
      const wasStale = connectionStale(connection)
      connection = connectionAfterFailure(connection, Date.now())
      connectionProblem = 'Project connection unavailable. Reconnecting…'
      if (wasStale) showStatus()
      else draw(page.current(), page.history(), page.events())
    }
    setTimeout(catchUp, 50)
  }
  setTimeout(catchUp, 50)
}
