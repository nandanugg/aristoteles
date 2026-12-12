import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { join } from 'node:path'
import { Effect, Result } from 'effect'
import { commitProjectMove } from '../../../actions/project.ts'
import { ProposalKey, settingsOf, settingsVersion, type Of, type Project } from '../../../schema/project.ts'
import { create, open, withJournal } from '../../../../src/store/project.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { activateTasks, promptDirection } from '../../../../src/store/task.probe.ts'
import { cliProposal, proposeSettings, settingsValue } from '../../../../src/store/proposal.probe.ts'
import { readTrace } from './driver.ts'

// A Settings proposal is the only way a setting changes: a reviewed, accepted proposal
// carries the new value; a hidden change with no accepted proposal is refused. The pin
// claim is its own check (`settingsPin`).

const check = 'settingsProposal'
const kinds = ['success', 'fault', 'mutant'] as const
const hiddenKey = ProposalKey.make('proposal:settings-hidden')

const traceOf = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

for (const kind of kinds) test('settings proposal witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, opened.state, promptDirection))).state
    let state: Project = active
    const trace = traceOf(kind)
    let acceptedKey: Of<typeof ProposalKey> | undefined
    let hiddenOpened = false
    for (const step of trace.states.slice(1)) {
      if (!step.action) continue
      switch (step.action) {
        case 'propose': {
          const proposed = yield* proposeSettings(journal, state, settingsValue(0, 5))
          expect(proposed.state.proposals.get(proposed.key)?.phase._tag).toBe('WaitingForOwner')
          // A reviewed proposal alone changes nothing.
          expect(Number(settingsOf(proposed.state, journalGuidance(journal).snapshot()).retryLimit)).toBe(1)
          acceptedKey = proposed.key
          state = proposed.state
          break
        }
        case 'accept': {
          if (acceptedKey === undefined) throw new Error('Accept without a proposal')
          const line = { line: 'Proposal', key: acceptedKey } as const
          const accepted = yield* cliProposal(journal, state, { ...line, move: 'accept', input: {} })
          expect(settingsOf(accepted.state, journalGuidance(journal).snapshot())).toMatchObject({ retryLimit: 0 })
          acceptedKey = undefined
          state = accepted.state
          break
        }
        case 'changeHidden': {
          if (!hiddenOpened) {
            const line = { line: 'Proposal', key: hiddenKey } as const
            const drafted = yield* cliProposal(journal, state, { ...line, move: 'open', input: {
              subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: settingsValue(3, 5),
            } })
            state = drafted.state
            hiddenOpened = true
          }
          const line = { line: 'Proposal', key: hiddenKey } as const
          // An unsubmitted draft cannot be accepted...
          const acceptedDraft = yield* Effect.result(cliProposal(journal, state, { ...line, move: 'accept', input: {} }))
          expect(Result.isFailure(acceptedDraft) && acceptedDraft.failure.code).toBe('WrongMove')
          // ...and a proposal that is not accepted cannot be applied to the project directly.
          const applied = yield* Effect.result(commitProjectMove(journal, { _tag: 'Human' }, state.read, () =>
            Result.succeed({ line: 'Project' as const, from: state.phase._tag === 'Started' ? 'Started' as const : 'Active' as const, move: 'apply' as const,
              input: { _tag: 'Proposal' as const, proposal: hiddenKey } })))
          expect(Result.isFailure(applied) && applied.failure.code).toBe('Stale')
          break
        }
        default: throw new Error('Unexpected witness action: ' + step.action)
      }
    }
    // The hidden change is refused in production whatever the model allows.
    expect(settingsVersion(state, journalGuidance(journal).snapshot()) ? 'Version' : 'None').toBe(kind === 'success' ? 'Version' : 'None')
    if (kind === 'success') expect(Number(settingsOf(state, journalGuidance(journal).snapshot()).retryLimit)).toBe(0)
  }))),
), 30_000)
