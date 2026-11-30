import { describe, expect, it } from 'bun:test'
import type { ProjectPhase } from '../../../core/schema/project.ts'
import { activationStep } from '../app/project-activation.ts'

// activationStep reads only the phase tag and the work tag; the other approved fields belong to
// the approval itself and are exercised by the engine's own activation checks.
const phase = (value: object) => value as ProjectPhase

describe('activation step words', () => {
  it('names what the owner or the server does at each phase', () => {
    expect(activationStep(phase({ _tag: 'Onboarding' })))
      .toBe('Accept the onboarding proposals, then review the activation files.')
    expect(activationStep(phase({ _tag: 'Activating' })))
      .toBe('The host marks the approved files and acknowledges activation.')
    expect(activationStep(phase({ _tag: 'RollingBack' })))
      .toBe('The server restores the approved files and returns the project to onboarding.')
    expect(activationStep(phase({ _tag: 'Active', work: { _tag: 'NotStarted' } })))
      .toBe('Setup is active; work has not started.')
    expect(activationStep(phase({ _tag: 'Active', work: { _tag: 'Started' } })))
      .toBe('Work is open.')
    expect(activationStep(phase({ _tag: 'Ended' }))).toBe('The project ended.')
  })
})
