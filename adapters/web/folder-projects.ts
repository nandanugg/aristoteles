// The folder's projects read: one card per readable named project, and the page switch that
// sends a browser to a sibling project's page. Reads are read-only; only opening a stopped
// sibling starts its page through the existing start command.
import { DateTime, Effect, Schema } from 'effect'
import { readProjectWithHistory } from '../../core/actions/staff-session.ts'
import { projectCard, type ProjectCard } from '../../core/derived/project/folder-projects.ts'
import type { OwnerWait } from '../../core/derived/project/owner-waits.ts'
import { Proposal, ProjectName, Question, Task } from '../../core/schema/project.ts'
import { openProjectJournal, projectNames } from '../../core/services/project.ts'
import { projectDirectoryAt } from '../live/activation.ts'
import { pageServerUrl } from '../live/project-page.ts'

const encodeTask = Schema.encodeSync(Task)
const encodeProposal = Schema.encodeSync(Proposal)
const encodeQuestion = Schema.encodeSync(Question)

// The card's wire shape keeps exactly W9's three fields. The wait's record subjects encode
// with their existing schemas (maps become the journal's encoded arrays), as the snapshot does.
const encodeWait = (wait: OwnerWait) => {
  const subject = wait.subject
  switch (subject._tag) {
    case 'Project':
      return { subject, for: wait.for, changedIn: wait.changedIn }
    case 'Task':
      return { subject: { _tag: 'Task' as const, task: encodeTask(subject.task) }, for: wait.for, changedIn: wait.changedIn }
    case 'Proposal':
      return { subject: { _tag: 'Proposal' as const, proposal: encodeProposal(subject.proposal) }, for: wait.for, changedIn: wait.changedIn }
    case 'Question':
      return { subject: { _tag: 'Question' as const, question: encodeQuestion(subject.question), owner: subject.owner }, for: wait.for, changedIn: wait.changedIn }
  }
}

export const folderProjectsResponse = (cards: readonly ProjectCard[]): Response =>
  Response.json({
    projects: cards.map((card) => ({
      name: card.name,
      tickets: card.tickets,
      waits: card.waits.map(encodeWait),
    })),
  }, { headers: { 'cache-control': 'no-store' } })

// Every named project in the folder, sorted by projectNames' name order. A journal that cannot
// be read (unopened, old format, foreign or broken) is left out instead of failing the list;
// nothing is created, changed or locked.
export const listFolderProjects = async (
  dir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<readonly ProjectCard[]> => {
  const directory = projectDirectoryAt(dir)
  const now = DateTime.makeUnsafe(Date.now())
  const cards: ProjectCard[] = []
  for (const name of projectNames(dir)) {
    try {
      const loaded = await Effect.runPromise(Effect.scoped(Effect.result(Effect.gen(function* () {
        const journal = yield* openProjectJournal(directory, name, 'Read', env)
        return yield* readProjectWithHistory(journal)
      }))))
      if (loaded._tag === 'Failure') continue
      cards.push(projectCard(name, loaded.success.project, loaded.success.events, loaded.success.history, now))
    } catch {
      continue
    }
  }
  return cards
}

const redirect = (location: string): Response =>
  new Response(null, { status: 302, headers: { location } })

const text = (status: 400 | 409 | 503, message: string): Response =>
  new Response(message + '\n', { status, headers: { 'content-type': 'text/plain; charset=utf-8' } })

// Open a sibling project's page. A running page answers from its record and health check; a
// stopped one starts through the existing detached start command, which waits boundedly for
// the page record and health answer, then the browser is sent to its URL.
export const openFolderProject = async (
  dir: string,
  current: ProjectName,
  requested: string | null,
  env: Readonly<Record<string, string | undefined>>,
  start?: (
    dir: string, name: ProjectName, argv: readonly string[], env: Readonly<Record<string, string | undefined>>,
  ) => Promise<0 | 1 | 3>,
): Promise<Response> => {
  if (requested === null || !Schema.is(ProjectName)(requested))
    return text(400, 'Choose a project name of lowercase letters, digits and dashes, starting with a letter.')
  if (requested === current) return redirect('/')
  const running = await pageServerUrl(dir, requested, env)
  if (running) return redirect(running.href)
  if (!projectNames(dir).includes(requested))
    return text(409, `No project named ${requested} is in this folder.`)
  const startPage = start ?? (await import('./project-start.ts')).startProjectCommand
  const failed = `The Project page for ${requested} could not be started. Run \`work start --project=${requested}\` in the host shell.`
  let code: 0 | 1 | 3
  try {
    code = await startPage(dir, requested, ['start', '--detach', '--project=' + requested], { ...env, WORK_NO_OPEN: '1' })
  } catch {
    return text(503, failed)
  }
  if (code !== 0) return text(code === 1 ? 409 : 503, failed)
  const started = await pageServerUrl(dir, requested, env)
  return started ? redirect(started.href)
    : text(503, `The Project page for ${requested} did not answer after it started.`)
}
