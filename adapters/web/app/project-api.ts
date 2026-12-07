import { Result, Schema } from 'effect'
import {
  Refusal as ProjectRefusal, Rationale, refuse as refuseProject, type Project, type Projection, Submission,
} from '../../../core/schema/project.ts'
import {
  openPageProject, receiveProjectPayload, replaceProjectSnapshot, type PageProject,
} from './project-state.ts'

export type ProposalReply = Result.Result<Project, ProjectRefusal>

const encodeSubmission = Schema.encodeSync(Submission)

// The opening read, folded into the page's own project. A directory with no Git user name
// refuses the snapshot; keeping the refusal's why lets the page name the setting that blocks
// the owner instead of showing a generic dead end.
export const openProjectSnapshot = async (
  endpoint: URL, changed: (state: Projection) => void,
): Promise<Result.Result<PageProject, ProjectRefusal>> => {
  const failed = () => Result.fail(refuseProject('Unavailable', Rationale.make('The project journal could not be opened.')))
  try {
    const response = await fetch(endpoint)
    const body: unknown = await response.json()
    if (response.ok) return openPageProject(body, changed)
    const refusal = Schema.decodeUnknownResult(ProjectRefusal, { onExcessProperty: 'error' })(body)
    return Result.isSuccess(refusal) ? Result.fail(refusal.success) : failed()
  } catch {
    // The expected network refusal of the opening read: the page shows `failed()`'s
    // Unavailable refusal instead of a swallowed stop.
    return failed()
  }
}

export const postProjectSubmission = async (
  endpoint: URL, snapshot: URL, page: PageProject, submission: Submission,
): Promise<ProposalReply> => {
  const failed = () => Result.fail(refuseProject('Unavailable', Rationale.make('Could not read the project’s committed response.')))
  // A refusal means the page acted on a record that moved. Read the journal's own snapshot
  // before returning the refusal, so the page shows the current state even while its event
  // poll is held. A failed refresh does not replace the refusal: the next poll still retries.
  const refresh = async () => {
    const current = await fetch(snapshot)
    if (current.ok) replaceProjectSnapshot(page, await current.json())
  }
  try {
    const response = await fetch(endpoint, {
      method: 'POST', body: JSON.stringify(encodeSubmission(submission)), headers: { 'content-type': 'application/json' },
    })
    const body: unknown = await response.json()
    if (!response.ok) {
      const refusal = Schema.decodeUnknownResult(ProjectRefusal, { onExcessProperty: 'error' })(body)
      // The expected unavailability of the refresh: the engine's own refusal is still shown,
      // and the next poll retries the snapshot.
      try { await refresh() } catch { /* the refusal is still the answer */ }
      return Result.isSuccess(refusal) ? Result.fail(refusal.success) : failed()
    }
    const applied = receiveProjectPayload(page, body)
    if (Result.isSuccess(applied) && applied.success) return Result.succeed(applied.success)
    const current = await fetch(snapshot)
    if (!current.ok) return failed()
    const replaced = replaceProjectSnapshot(page, await current.json())
    if (Result.isFailure(replaced)) return Result.fail(replaced.failure)
    // An unopened page has no project to hand back; a submission cannot succeed without one.
    return replaced.success ? Result.succeed(replaced.success) : failed()
  } catch {
    // The expected network refusal of a submission: the page shows `failed()`'s Unavailable
    // refusal, and a committed submission is recovered by the next snapshot read.
    return failed()
  }
}
