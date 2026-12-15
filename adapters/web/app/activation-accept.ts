// The one onboarding acceptance ("Accept and activate"): it reads the marker files and submits
// the Project Onboarding.next move. The onboarding step and the activation card both use it.
import { Result } from 'effect'
import {
  Rationale, projectLine,
  type ApprovedFiles, type Of, type Project, type Refusal, type Submission,
} from '../../../core/schema/project.ts'

const NEXT = projectLine.Onboarding.moves.next.submission

export const readyForAcceptance = (project: Project): boolean => {
  if (project.phase._tag !== 'Onboarding') return false
  const onboarding = [...project.proposals.values()].filter((proposal) => proposal.subject._tag === 'Onboarding')
  if (onboarding.some(({ phase }) => phase._tag === 'Drafting' || phase._tag === 'Reviewing')) return false
  if (onboarding.some(({ questions }) => [...questions.values()].some((question) => question.state._tag === 'Open')))
    return false
  const live = onboarding.filter(({ phase }) => phase._tag !== 'Removed')
  return live.some(({ subject }) => subject.value._tag === 'Direction')
}

export const acceptAndActivate = async ({
  project, submit, markerFiles, busy, setBusy, setFailure,
}: {
  readonly project: Project
  readonly submit: (submission: Submission) => Promise<Result.Result<Project, Refusal>>
  readonly markerFiles: () => Promise<Of<typeof ApprovedFiles>>
  readonly busy: boolean
  readonly setBusy: (busy: boolean) => void
  readonly setFailure: (failure: Refusal['why'] | null) => void
}): Promise<void> => {
  if (busy || !readyForAcceptance(project)) return
  setBusy(true)
  setFailure(null)
  try {
    const files = await markerFiles()
    const response = await submit({ read: project.read, line: 'Project', _tag: NEXT.move, move: NEXT.move, input: { files } })
    setFailure(Result.isFailure(response) ? response.failure.why : null)
  } catch {
    setFailure(Rationale.make('Could not read valid activation files. Refresh and try again.'))
  } finally { setBusy(false) }
}
