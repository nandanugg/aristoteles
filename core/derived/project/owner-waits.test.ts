import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { Authority, submit } from '../../actions/project.ts'
import { ownerWaits } from './owner-waits.ts'
import { availableSteps, nextStep } from './next-step.ts'
import { boundHostSession, Markdown, Rationale, RelayedActKey, type Project } from '../../schema/project.ts'
import { create, open, session, withJournal } from '../../../src/store/project.probe.ts'
import { startWork } from '../../../src/store/project-activation.probe.ts'
import { activateTasks, promptDirection } from '../../../src/store/task.probe.ts'

test('owner waits list uses the engine due steps, including an asked relay', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, opened.state, promptDirection))).state
    const host = boundHostSession(active)
    expect(host?.key).toBe(session.key)
    const relayed = yield* submit(journal, { read: active.read, line: 'Act', key: RelayedActKey.make('act:waits-test'),
      move: 'relay', input: { words: Markdown.make('End the work.'), risk: { _tag: 'Risky', why: Rationale.make('The owner decides.') },
        target: { _tag: 'End' } } }).pipe(Effect.provideService(Authority, {
          actor: Effect.succeed({ _tag: 'Host', session: host! } as const),
        }))
    const project = relayed.state as Project
    const steps = availableSteps(project, project.owner)
    const waits = ownerWaits(project, project.owner)
    expect(waits.map(({ subject }) => subject._tag === 'Act' ? subject.act.key : undefined))
      .toContain(RelayedActKey.make('act:waits-test'))
    expect(waits.map(({ subject, for: duty }) => ({ subject: subject._tag, duty })))
      .toEqual(steps.map(({ subject, for: duty }) => ({ subject: subject._tag, duty })))
    expect(nextStep(project, project.owner, [])).toMatchObject({
      _tag: 'Available', subject: { _tag: steps[0]?.subject._tag }, for: steps[0]?.for,
    })
  })))))
