import { Result } from 'effect'
import { render } from 'preact'
import { postProjectSubmission } from '../../adapters/web/app/project-api.ts'
import { onboardingView } from '../../adapters/web/app/project-onboarding.ts'
import { openPageProject, receiveProjectPayload } from '../../adapters/web/app/project-state.ts'
import { type Projection, type Submission } from '../../core/schema/project.ts'
import { readPosition } from '../../core/state/project.ts'
import { noHistory } from '../../core/state/history.ts'

const url = (path: string) => new URL(path, location.origin)
const root = document.querySelector('main')!
const send = (input: Submission) => postProjectSubmission(url('/submissions'), url('/snapshot'), page, input)
const draw = (project: Projection) => render(project ? onboardingView({
  project, history: noHistory, submit: send,
  markerFiles: async () => (await fetch(url('/activation-files'))).json(),
  openDirection: () => {},
}) : null, root)
const snapshot = await fetch(url('/snapshot'))
const page = Result.getOrThrow(openPageProject(await snapshot.json(), draw))
draw(page.current())

let polling = false
setInterval(async () => {
  if (polling) return
  polling = true
  try {
    const response = await fetch(url('/events?after=' + readPosition(page.current())))
    if (response.ok) receiveProjectPayload(page, await response.json())
  } finally {
    polling = false
  }
}, 25)
