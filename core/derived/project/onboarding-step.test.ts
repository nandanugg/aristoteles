import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { onboardingSteps } from './onboarding-step.ts'
import { create, open, withJournal } from '../../../src/store/project.probe.ts'
import type { Project } from '../../schema/project.ts'
import { acceptDirection, promptDirection } from '../../../src/store/task.probe.ts'

const steps = (project: Project) => onboardingSteps(project)

test('the directions step stays open until a direction is accepted', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    expect(steps(created.state)).toEqual({
      steps: ['Direction', 'Role', 'Staffing', 'Activation'],
      settled: ['Role', 'Staffing'],
      open: ['Direction'],
    })
    const accepted = yield* acceptDirection(journal, created.state, promptDirection)
    expect(steps(accepted)).toEqual({
      steps: ['Direction', 'Role', 'Staffing', 'Activation'],
      settled: ['Direction', 'Role', 'Staffing'],
      open: ['Direction', 'Role', 'Staffing', 'Activation'],
    })
  })))))
