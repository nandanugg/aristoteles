// The folder's projects page (P19/W9): its own page, opened from the top-bar folder crumb.
// Each card is a link to the server's open route, which switches to a running project or
// starts a stopped one; the card lists real open ticket titles and the real owner waits, not
// counts, with the first few and "and N more". The page is a pure view: the shell passes the
// derived cards and their read state. All wording comes from the words adapter.
import { html } from 'htm/preact'
import type { ProjectCard } from '../../../core/derived/project/folder-projects.ts'
import type { Of, ProjectName } from '../../../core/schema/project.ts'
import {
  projectCardLinkLabel, projectCardTicketWords, projectCardWaitLines,
  projectProjectsEmpty, projectProjectsHeading, projectProjectsIntro,
  projectProjectsLoading, projectProjectsUnavailableWords,
} from '../../words/project.ts'

export type ProjectProjectsState =
  | Readonly<{ readonly _tag: 'Ready' }>
  | Readonly<{ readonly _tag: 'Loading' }>
  | Readonly<{ readonly _tag: 'Unavailable'; readonly problem: string }>

export interface ProjectProjectsProps {
  readonly folder: string
  readonly projects: readonly ProjectCard[]
  readonly current: Of<typeof ProjectName>
  readonly state: ProjectProjectsState
}

function ProjectProjects({ folder, projects, current, state }: ProjectProjectsProps) {
  const body = state._tag === 'Loading'
    ? html`<p class="prn">${projectProjectsLoading}</p>`
    : state._tag === 'Unavailable'
      ? html`<p class="prn" role="alert">${projectProjectsUnavailableWords(state.problem)}</p>`
      : projects.length === 0
        ? html`<p class="prn">${projectProjectsEmpty}</p>`
        : html`<ul class="pgrid">
            ${projects.map((card) => {
              const here = card.name === current
              const noWaits = card.waits.length === 0
              return html`<li key=${card.name}>
                <a class=${here ? 'pcard here' : 'pcard'}
                  href=${`/open?project=${String(card.name)}`}
                  aria-current=${here ? 'page' : undefined}
                  aria-label=${projectCardLinkLabel(card.name, here)}>
                  <b>${card.name}</b>
                  <span>${projectCardTicketWords(card.tickets)}</span>
                  ${projectCardWaitLines(card.waits).map((line, at) => noWaits
                    ? html`<span key=${at} class="ok">${line}</span>`
                    : html`<em key=${at}>${line}</em>`)}
                </a>
              </li>`
            })}
          </ul>`
  return html`<section class="folder">
    <h2 tabIndex=${-1}>${projectProjectsHeading(folder)}</h2>
    <p class="prn">${projectProjectsIntro}</p>
    ${body}
  </section>`
}

export const projectProjects = (props: ProjectProjectsProps, key?: string | number): ReturnType<typeof html> =>
  html`<${ProjectProjects} ...${props} key=${key} />`
