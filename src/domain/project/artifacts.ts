import type { Artifact, Direction, Fact } from './direction.ts'
import type { Evidence } from './evidence.ts'
import { Rationale } from './values.ts'
import type { Name } from './values.ts'
import type { Of } from './values.ts'

// A task names its artifact through a fact whose name matches a declared artifact. A direction
// may declare an artifact without the task naming it; a write result must name one when the
// direction declares any artifact at all.
export const namedArtifacts = (direction: Direction, facts: readonly Of<typeof Fact>[]): readonly Artifact[] =>
  direction.artifacts.filter((artifact) => facts.some((fact) => fact.name === artifact.name))

// The one admission check for a report or a review: a write names an approved Write artifact,
// and every evidence citation names the task's artifact. The owner approves the artifact set at
// activation; the engine never reads an app's own list.
export const artifactAdmissionProblem = (
  direction: Direction, facts: readonly Of<typeof Fact>[], evidence: readonly Of<typeof Evidence>[],
  approved: readonly Of<typeof Name>[], writing: boolean,
): Of<typeof Rationale> | undefined => {
  const artifacts = namedArtifacts(direction, facts)
  if (artifacts.length > 1) return Rationale.make('A task may name only one artifact.')
  const artifact = artifacts[0]
  if (writing && direction.artifacts.length > 0 && artifact === undefined)
    return Rationale.make('A write result must name the artifact it changes.')
  if (writing && artifact !== undefined && artifact.access !== 'Write')
    return Rationale.make(`This task writes artifact ${artifact.name}, but that artifact is declared Read.`)
  if (artifact !== undefined && !approved.includes(artifact.name))
    return Rationale.make(`The owner has not approved artifact ${artifact.name}.`)
  for (const item of evidence) {
    if (item.source._tag !== 'Artifact') continue
    if (!approved.includes(item.source.name))
      return Rationale.make(`The owner has not approved artifact ${item.source.name}.`)
    if (artifact === undefined || item.source.name !== artifact.name)
      return Rationale.make(`Evidence cites artifact ${item.source.name}, but this task names ${artifact === undefined ? 'no artifact' : artifact.name}.`)
  }
  if (writing && artifact !== undefined &&
      !evidence.some((item) => item.source._tag === 'Artifact' && item.source.name === artifact.name))
    return Rationale.make(`Cite artifact ${artifact.name} in the evidence for this write.`)
  return undefined
}
