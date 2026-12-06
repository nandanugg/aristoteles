import type { Direction, Fact, Target } from './direction.ts'
import type { Evidence } from './evidence.ts'
import { Rationale } from './values.ts'
import type { Name } from './values.ts'
import type { Of } from './values.ts'

// A task names its target through a fact whose name matches a declared target. A direction may
// declare a target without the task naming it; a write result must name one when the direction
// declares any target at all.
export const namedTargets = (direction: Direction, facts: readonly Of<typeof Fact>[]): readonly Target[] =>
  direction.targets.filter((target) => facts.some((fact) => fact.name === target.name))

// The one admission check for a report or a review: a write names an approved Write target, and
// every evidence citation names the task's target. The owner approves the target set at
// activation; the engine never reads an app's own list.
export const targetAdmissionProblem = (
  direction: Direction, facts: readonly Of<typeof Fact>[], evidence: readonly Of<typeof Evidence>[],
  approved: readonly Of<typeof Name>[], writing: boolean,
): Of<typeof Rationale> | undefined => {
  const targets = namedTargets(direction, facts)
  if (targets.length > 1) return Rationale.make('A task may name only one target.')
  const target = targets[0]
  if (writing && direction.targets.length > 0 && target === undefined)
    return Rationale.make('A write result must name the target it changes.')
  if (writing && target !== undefined && target.access !== 'Write')
    return Rationale.make(`This task writes target ${target.name}, but that target is declared Read.`)
  if (target !== undefined && !approved.includes(target.name))
    return Rationale.make(`The owner has not approved target ${target.name}.`)
  for (const item of evidence) {
    if (item.source._tag !== 'Target') continue
    if (!approved.includes(item.source.name))
      return Rationale.make(`The owner has not approved target ${item.source.name}.`)
    if (target === undefined || item.source.name !== target.name)
      return Rationale.make(`Evidence cites target ${item.source.name}, but this task names ${target === undefined ? 'no target' : target.name}.`)
  }
  if (writing && target !== undefined &&
      !evidence.some((item) => item.source._tag === 'Target' && item.source.name === target.name))
    return Rationale.make(`Cite target ${target.name} in the evidence for this write.`)
  return undefined
}
