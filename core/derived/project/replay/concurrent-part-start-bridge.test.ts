// Real engine bridge for registered model check `concurrentPartStart`:
// two Parallel sibling parts can concurrently start (`Task.next`) using the same shared
// read basis under the same accepted contract without the second failing as stale, while
// truly stale reads (before `task.changedIn` or before `contract.acceptedIn`) are refused.
// The mutant drops `perTaskRead`, requires `read == head`, and falsely refuses the second
// sibling (`FalseStale`); the real engine admits that start and catches the drift.
import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { openPageProject, receiveProjectPayload } from '../../../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot } from '../../../../adapters/web/project.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { cliProposal, direction, evidence, minorRisk, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor } from '../../../../src/store/task.probe.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import {
  ContractText, Direction, ProposalKey, ReadPosition, TaskKey, acceptedContract,
  type Of, type Project,
} from '../../../schema/project.ts'
import { journalGuidance, type Journal } from '../../../services/project.ts'
import { fold, readPosition } from '../../../state/project.ts'
import { expectConsistent } from './derivation.probe.ts'
import { readTrace, record, registeredChecks } from './driver.ts'
import { picked, type Plain } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const check = 'concurrentPartStart'
const kinds = ['success', 'fault', 'mutant'] as const
const origin = ReadPosition.make(0)
const parentKey = TaskKey.make('task:sample')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const

type Slot = 'First' | 'Second'
type Phase = 'Sent' | 'Working'
type ContractTag = 'V1' | 'V2'
type PinTag = 'Unpinned' | ContractTag
type Refusal = 'TaskStale' | 'ContractStale' | 'FalseStale'
type ModelState = {
  readonly contract: ContractTag
  readonly phase: Readonly<Record<Slot, Phase>>
  readonly pinned: Readonly<Record<Slot, PinTag>>
  readonly shared: boolean
  readonly refused: readonly Refusal[]
}

const fixture = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

const toSlot = (value: Plain | null | undefined): Slot => {
  if (value === 'First' || value === 'Second') return value
  throw new Error('Unexpected concurrentPartStart slot: ' + JSON.stringify(value))
}

const toPhase = (value: Plain | undefined): Phase => {
  if (value === 'Sent' || value === 'Working') return value
  throw new Error('Unexpected concurrentPartStart phase: ' + JSON.stringify(value))
}

const toContract = (value: Plain | undefined): ContractTag => {
  if (value === 'V1' || value === 'V2') return value
  throw new Error('Unexpected concurrentPartStart contract: ' + JSON.stringify(value))
}

const toPin = (value: Plain | undefined): PinTag => {
  if (value === 'Unpinned') return 'Unpinned'
  const tagged = record(value!)
  if (tagged.tag === 'Pinned') return toContract(tagged.value)
  throw new Error('Unexpected concurrentPartStart pin: ' + JSON.stringify(value))
}

const toRefusal = (value: Plain): Refusal => {
  if (value === 'TaskStale' || value === 'ContractStale' || value === 'FalseStale') return value
  throw new Error('Unexpected concurrentPartStart refusal: ' + JSON.stringify(value))
}

const readModelState = (raw: Readonly<Record<string, Plain>>): ModelState => {
  const phaseMap = raw.phase
  const pinnedMap = raw.pinned
  if (!(phaseMap instanceof Map) || !(pinnedMap instanceof Map))
    throw new Error('Expected phase and pinned maps in concurrentPartStart state')
  if (typeof raw.shared !== 'boolean' || !Array.isArray(raw.refused))
    throw new Error('Expected shared boolean and refused set in concurrentPartStart state')
  return {
    contract: toContract(raw.contract),
    phase: { First: toPhase(phaseMap.get('First')), Second: toPhase(phaseMap.get('Second')) },
    pinned: { First: toPin(pinnedMap.get('First')), Second: toPin(pinnedMap.get('Second')) },
    shared: raw.shared,
    refused: raw.refused.map(toRefusal).sort(),
  }
}

const part = (key: string) => ({
  task: TaskKey.make('task:' + key),
  name: 'Part ' + key,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.',
  reviewer: 'role:pipeline',
  labels: [],
  artifact: { _tag: 'None' as const },
  stage: 'Plan the change',
  order: { _tag: 'Parallel' as const },
  why: 'This part runs beside its sibling under the parent’s contract.',
})

const promises = (version: string) => [
  ContractText.make(`${version}: the first part supplies its output contract to the second part.`),
  ContractText.make(`${version}: the second part reports the integrated result to the parent review.`),
]

const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction,
    standards: [],
    ...stagesAndRelations(direction, stages.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  return yield* activateTasks(journal, opened.state, selected)
})

const openParent = (journal: Journal, project: Project) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, parentKey)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: {
      _tag: 'Partition',
      ...draft,
      partition: {
        why: 'Run the two sibling parts in parallel under one contract.',
        reviewFit: 'The handoff fits one review.',
        parts: [part('shared-first'), part('shared-second')],
      },
    },
  })).state
})

const acceptContract = (
  journal: Journal, project: Project, proposal: Of<typeof ProposalKey>, version: string,
) => Effect.gen(function* () {
  const line = { line: 'Proposal', key: proposal } as const
  const value = { _tag: 'Contract', promises: promises(version), basis: { _tag: 'None' } }
  const subject = { _tag: 'Contract', parent: parentKey } as const
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
  }, { _tag: 'Staff', session })
  const submitted = yield* cliProposal(journal, drafted.state, {
    ...line, move: 'submit', input: { value },
  }, { _tag: 'Staff', session })
  const proposalRecord = submitted.state.proposals.get(proposal)
  if (!proposalRecord) throw new Error('Missing contract proposal')
  const assigned = yield* assignProposalReview(journal, proposalRecord, session, submitted.state.read)
  const phase = assigned.state.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Missing contract review assignment')
  return (yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })).state
})

const slotKey = (project: Project, slot: Slot): Of<typeof TaskKey> => {
  const parent = project.tasks.get(parentKey)
  if (parent?.work._tag !== 'Parent') throw new Error('Expected split parent')
  const entry = parent.work.partition.parts[slot === 'First' ? 0 : 1]
  if (!entry) throw new Error('Missing partition slot ' + slot)
  return entry.task
}

const contractTagOf = (number: number): ContractTag => {
  if (number === 1) return 'V1'
  if (number === 2) return 'V2'
  throw new Error('Unexpected accepted contract version number: ' + String(number))
}

const slotPhaseOf = (project: Project, slot: Slot): Phase => {
  const phase = project.tasks.get(slotKey(project, slot))?.phase._tag
  if (phase === 'Sent' || phase === 'Working') return phase
  throw new Error('Unexpected part phase for ' + slot + ': ' + String(phase))
}

const slotPinOf = (project: Project, slot: Slot): PinTag => {
  const phase = project.tasks.get(slotKey(project, slot))?.phase
  if (phase?._tag !== 'Working') return 'Unpinned'
  if (phase.attempt.contract._tag !== 'Present') throw new Error('Expected pinned contract on Working part ' + slot)
  return contractTagOf(Number(phase.attempt.contract.version.number))
}

test('concurrentPartStart is registered with all three witness fixtures', () => {
  expect(registeredChecks(root)).toContain(check)
  const traces = kinds.map((kind) => fixture(kind))
  expect(new Set(traces.map(({ modelRevision }) => modelRevision)).size).toBe(1)
  expect(traces.every(({ states }) => states.length > 1)).toBe(true)
})

for (const kind of kinds) test(`${check} witness — ${kind}`, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = fixture(kind)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project)
    project = yield* acceptContract(journal, project, ProposalKey.make('proposal:contract-v1'), 'v1')
    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))

    const basis = new Map<Slot, Of<typeof ReadPosition>>()
    const refused = new Set<Refusal>()
    let shared = false
    let caughtMutantDrift = false

    const observe = (current: Project): ModelState => {
      const accepted = acceptedContract(current, parentKey)
      if (!accepted) throw new Error('Expected accepted contract for parent')
      return {
        contract: contractTagOf(Number(accepted.number)),
        phase: { First: slotPhaseOf(current, 'First'), Second: slotPhaseOf(current, 'Second') },
        pinned: { First: slotPinOf(current, 'First'), Second: slotPinOf(current, 'Second') },
        shared,
        refused: [...refused].sort(),
      }
    }

    const checkParity = (current: Project) => Effect.gen(function* () {
      expectConsistent(current)
      const events = yield* projectEvents(journal, readPosition(page.current()))
      expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => events.json())))).toEqual(current)
      expect(Result.getOrThrow(fold(yield* journal.eventsAfter(origin), null, journalGuidance(journal).snapshot())))
        .toEqual(current)
    })

    yield* checkParity(project)
    expect(observe(project)).toEqual(readModelState(trace.states[0]!.state))

    for (const step of trace.states.slice(1)) {
      const expected = readModelState(step.state)
      switch (step.action) {
        case '':
          break
        case 'readBasis': {
          const slot = toSlot(picked(step.picks.part))
          basis.set(slot, project.read)
          break
        }
        case 'acceptContract': {
          project = yield* acceptContract(journal, project, ProposalKey.make('proposal:contract-v2'), 'v2')
          break
        }
        case 'start': {
          const slot = toSlot(picked(step.picks.part))
          const read = basis.get(slot)
          if (read === undefined) throw new Error('Missing readBasis snapshot before start for ' + slot)
          const key = slotKey(project, slot)
          const beforeRead = project.read
          const beforeTask = project.tasks.get(key)
          const contractBefore = acceptedContract(project, parentKey)
          if (!beforeTask || !contractBefore) throw new Error('Missing task or accepted contract before start')

          const outcome = yield* Effect.result(staffInput(journal, {
            line: 'Task', key, read, move: 'next', input: {},
          }))

          if (Result.isSuccess(outcome)) {
            project = outcome.success.state
            const afterTask = project.tasks.get(key)
            expect(afterTask?.phase._tag).toBe('Working')
            expect(Number(afterTask?.changedIn)).toBeGreaterThan(Number(read))
            if (afterTask?.phase._tag !== 'Working' || afterTask.phase.attempt.contract._tag !== 'Present')
              throw new Error('Expected Working part with pinned contract after start')
            expect(afterTask.phase.attempt.contract.version.acceptedIn).toBe(contractBefore.acceptedIn)
            if (Number(read) < Number(beforeRead)) shared = true

            if (expected.refused.includes('FalseStale')) {
              // The mutant required `read == head` and falsely refused the second sibling;
              // the real engine admits the shared read basis and catches the drift.
              expect(kind).toBe('mutant')
              yield* checkParity(project)
              const actual = observe(project)
              expect(expected.phase[slot]).toBe('Sent')
              expect(actual.phase[slot]).toBe('Working')
              expect(expected.shared).toBe(false)
              expect(actual.shared).toBe(true)
              expect(actual.refused).not.toContain('FalseStale')
              expect(actual).not.toEqual(expected)
              caughtMutantDrift = true
              break
            }
          } else {
            expect(yield* journal.eventsAfter(beforeRead)).toEqual([])
            if (beforeTask.phase._tag === 'Working' && Number(beforeTask.changedIn) > Number(read)) {
              expect(outcome.failure.code).toBe('Stale')
              refused.add('TaskStale')
            } else if (Number(contractBefore.acceptedIn) > Number(read)) {
              expect(outcome.failure.code).toBe('WrongMove')
              refused.add('ContractStale')
            } else {
              throw new Error('Unexpected refusal on valid start: ' + JSON.stringify(outcome.failure))
            }
          }
          break
        }
        default:
          throw new Error('Unexpected concurrentPartStart witness action: ' + step.action)
      }

      if (caughtMutantDrift) break
      yield* checkParity(project)
      expect(observe(project)).toEqual(expected)
    }

    if (kind === 'success') {
      expect(caughtMutantDrift).toBe(false)
      expect(observe(project)).toMatchObject({
        phase: { First: 'Working', Second: 'Working' },
        shared: false,
        refused: [],
      })
    }
    if (kind === 'fault') {
      expect(caughtMutantDrift).toBe(false)
      const finalState = observe(project)
      expect(finalState).toMatchObject({
        phase: { First: 'Working', Second: 'Working' },
        shared: true,
        refused: ['ContractStale', 'TaskStale'],
      })
      expect(finalState.pinned.First).toBe(finalState.pinned.Second)
      expect(finalState.pinned.First).not.toBe('Unpinned')
    }
    if (kind === 'mutant') {
      expect(caughtMutantDrift).toBe(true)
    }
  }))),
))
