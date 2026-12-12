import { Result } from 'effect'
import { render } from 'preact'
import { postProjectSubmission } from '../../adapters/web/app/project-api.ts'
import { onboardingView } from '../../adapters/web/app/project-onboarding.ts'
import { openPageProject, receiveProjectPayload, type PageProject } from '../../adapters/web/app/project-state.ts'
import { type Projection, type Submission } from '../../core/schema/project.ts'
import { readPosition } from '../../core/state/project.ts'

const url = (path: string) => new URL(path, location.origin)
const root = document.querySelector('main')!
const send = (input: Submission) => postProjectSubmission(url('/submissions'), url('/snapshot'), page, input)
let page: PageProject
const draw = (project: Projection) => render(project ? onboardingView({
  project, history: page.history(), submit: send,
  markerFiles: async () => (await fetch(url('/activation-files'))).json(),
  openDirection: () => {},
}) : null, root)
const snapshot = await fetch(url('/snapshot'))
page = Result.getOrThrow(openPageProject(await snapshot.json(), draw))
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
