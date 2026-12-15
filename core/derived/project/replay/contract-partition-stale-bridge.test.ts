// Bridge for the registered `contractPartitionStale` model check:
// A contract proposal advances on submit or review only while its pinned partition basis
// matches the parent's current partition. Replacing the partition via `redistribute` makes
// earlier drafts and in-flight reviews stale: `submit` is refused with `Stale` and leaves
// the proposal `Drafting`, and `review` is refused with `Stale` and leaves it `Reviewing`.
// The mutant omits `checksBasis` and lets a stale contract advance; the real engine refuses.
import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { openPageProject, receiveProjectPayload } from '../../../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot } from '../../../../adapters/web/project.ts'
import { create, open, ownerInput, session, withJournal } from '../../../../src/store/project.probe.ts'
import { cliProposal, direction, evidence, minorRisk, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor } from '../../../../src/store/task.probe.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import {
  ContractText, Direction, ProposalKey, ReadPosition, TaskKey, acceptedContract,
  type EventNumber, type Of, type Project,
} from '../../../schema/project.ts'
import { journalGuidance, type Journal } from '../../../services/project.ts'
import { fold, readPosition } from '../../../state/project.ts'
import { expectConsistent } from './derivation.probe.ts'
import { integer, readTrace, record, registeredChecks } from './driver.ts'
import { picked, type Plain } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const check = 'contractPartitionStale'
const kinds = ['success', 'fault', 'mutant'] as const
const origin = ReadPosition.make(0)
const parentKey = TaskKey.make('task:sample')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const

type Slot = 'First' | 'Second'
type RefusalKind = 'StaleReview' | 'StaleSubmit'
type ModelProposal =
  | { readonly tag: 'Drafting'; readonly basis: number }
  | { readonly tag: 'ProposalReview'; readonly basis: number }
  | { readonly tag: 'Accepted'; readonly basis: number }
type ModelState = {
  readonly partition: number
  readonly proposals: ReadonlyMap<Slot, ModelProposal>
  readonly submittedOn: ReadonlyMap<Slot, number>
  readonly acceptedOn: ReadonlyMap<Slot, number>
  readonly refused: readonly RefusalKind[]
}

const traceOf = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

const toSlot = (value: Plain | null | undefined): Slot => {
  if (value === 'First' || value === 'Second') return value
  throw new Error('Unexpected contractPartitionStale slot: ' + String(value))
}

const toRefusal = (value: Plain): RefusalKind => {
  if (value === 'StaleSubmit' || value === 'StaleReview') return value
  throw new Error('Unexpected contractPartitionStale refusal: ' + String(value))
}

const decodeProposal = (value: Plain): ModelProposal => {
  const entry = record(value)
  if (entry.tag === 'Drafting') return { tag: 'Drafting', basis: integer(entry.value) }
  if (entry.tag === 'Accepted') return { tag: 'Accepted', basis: integer(entry.value) }
  if (entry.tag === 'ProposalReview') {
    const payload = record(entry.value!)
    const review = record(payload.review!)
    if (review.tag !== 'By' || integer(review.value) !== 1)
      throw new Error('Unexpected ProposalReview assignment: ' + JSON.stringify(payload.review))
    return { tag: 'ProposalReview', basis: integer(payload.draft) }
  }
  throw new Error('Unexpected contractPartitionStale proposal: ' + JSON.stringify(value))
}

const decodeSlotMap = <T>(raw: Plain | undefined, mapValue: (value: Plain) => T): ReadonlyMap<Slot, T> => {
  if (!(raw instanceof Map)) throw new Error('Expected map in contractPartitionStale state')
  const entries = [...raw.entries()].map(([slot, value]) => [toSlot(slot), mapValue(value)] as const)
  return new Map(entries)
}

const readModelState = (state: Readonly<Record<string, Plain>>): ModelState => {
  if (!Array.isArray(state.refused)) throw new Error('Expected refused set in contractPartitionStale state')
  return {
    partition: integer(state.partition),
    proposals: decodeSlotMap(state.proposals, decodeProposal),
    submittedOn: decodeSlotMap(state.submittedOn, integer),
    acceptedOn: decodeSlotMap(state.acceptedOn, integer),
    refused: state.refused.map(toRefusal).sort(),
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

const plan = (prefix: string) => ({
  why: 'Run the independent parts together.',
  reviewFit: 'The handoff fits one review.',
  parts: [part(prefix + '-first'), part(prefix + '-second')],
})

const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction,
    standards: [],
    ...stagesAndRelations(direction, stages.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  return yield* activateTasks(journal, opened.state, selected)
})

const openParent = (journal: Journal, project: Project, partition: ReturnType<typeof plan>) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, parentKey)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
})

const proposalKeyFor = (slot: Slot) => ProposalKey.make('proposal:contract-' + slot.toLowerCase())

const contractValueFor = (slot: Slot) => ({
  _tag: 'Contract' as const,
  promises: [
    ContractText.make(`${slot}: the earlier part supplies its result to the later part before integration.`),
    ContractText.make(`${slot}: the later part reports the integrated change to the parent review.`),
  ],
  basis: { _tag: 'None' as const },
})

const parentAcceptedIn = (project: Project): Of<typeof EventNumber> => {
  const parent = project.tasks.get(parentKey)
  if (parent?.work._tag !== 'Parent') throw new Error('Expected split parent task')
  return parent.work.acceptedIn
}

test('contractPartitionStale is registered with all three witness fixtures', () => {
  expect(registeredChecks(root)).toContain(check)
  const traces = kinds.map((kind) => traceOf(kind))
  expect(new Set(traces.map(({ modelRevision }) => modelRevision)).size).toBe(1)
  expect(traces.every(({ states }) => states.length > 1)).toBe(true)
})

for (const kind of kinds) test(`${check} witness — ${kind}`, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = traceOf(kind)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, plan('stale'))
    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))

    const partitionIdByEvent = new Map<number, number>([[Number(parentAcceptedIn(project)), 1]])
    const submittedOn = new Map<Slot, number>()
    const acceptedOn = new Map<Slot, number>()
    const refused = new Set<RefusalKind>()
    let blocked = false

    const partitionOfEvent = (eventNumber: Of<typeof EventNumber>): number => {
      const id = partitionIdByEvent.get(Number(eventNumber))
      if (id === undefined) throw new Error('Unknown partition event number: ' + String(eventNumber))
      return id
    }

    const observe = (current: Project): ModelState => {
      const proposals = new Map<Slot, ModelProposal>()
      for (const slot of ['First', 'Second'] as const) {
        const entry = current.proposals.get(proposalKeyFor(slot))
        if (!entry) continue
        if (entry.subject._tag !== 'Contract' || entry.subject.value.basis._tag !== 'Present')
          throw new Error('Expected contract proposal with pinned partition basis for ' + slot)
        const basis = partitionOfEvent(entry.subject.value.basis.partition)
        if (entry.phase._tag === 'Drafting') proposals.set(slot, { tag: 'Drafting', basis })
        else if (entry.phase._tag === 'Reviewing' && entry.phase.assignment._tag === 'Assigned')
          proposals.set(slot, { tag: 'ProposalReview', basis })
        else if (entry.phase._tag === 'Accepted') proposals.set(slot, { tag: 'Accepted', basis })
        else throw new Error('Unexpected proposal phase for ' + slot + ': ' + entry.phase._tag)
      }
      return {
        partition: partitionOfEvent(parentAcceptedIn(current)),
        proposals,
        submittedOn: new Map(submittedOn),
        acceptedOn: new Map(acceptedOn),
        refused: [...refused].sort(),
      }
    }

    expectConsistent(project)
    expect(observe(project)).toEqual(readModelState(trace.states[0]!.state))

    for (const step of trace.states.slice(1)) {
      const expected = readModelState(step.state)
      switch (step.action) {
        case '':
          break
        case 'draft': {
          const slot = toSlot(picked(step.picks.slot))
          const key = proposalKeyFor(slot)
          const drafted = yield* cliProposal(journal, project, {
            line: 'Proposal', key, move: 'open',
            input: { subject: { _tag: 'Contract', parent: parentKey }, previous: { _tag: 'None' }, value: contractValueFor(slot) },
          }, { _tag: 'Staff', session })
          project = drafted.state
          const pinned = project.proposals.get(key)
          expect(pinned?.phase._tag).toBe('Drafting')
          expect(pinned?.subject._tag === 'Contract' && pinned.subject.value.basis).toEqual({
            _tag: 'Present', partition: parentAcceptedIn(project),
          })
          break
        }
        case 'submitContract': {
          const slot = toSlot(picked(step.picks.slot))
          const key = proposalKeyFor(slot)
          const modelEntry = expected.proposals.get(slot)
          if (!modelEntry) throw new Error('Missing model proposal for submitContract ' + slot)
          const before = project.read
          const outcome = yield* Effect.result(cliProposal(journal, project, {
            line: 'Proposal', key, move: 'submit', input: { value: contractValueFor(slot) },
          }, { _tag: 'Staff', session }))
          if (modelEntry.tag === 'ProposalReview') {
            if (Result.isFailure(outcome)) {
              // The mutant submits a stale draft after redistribute; the real engine refuses with Stale.
              expect(kind).toBe('mutant')
              expect(outcome.failure.code).toBe('Stale')
              expect(yield* journal.eventsAfter(before)).toEqual([])
              expect(project.proposals.get(key)?.phase._tag).toBe('Drafting')
              blocked = true
              break
            }
            const submitted = outcome.success
            const recordEntry = submitted.state.proposals.get(key)
            if (!recordEntry) throw new Error('Missing submitted contract proposal ' + key)
            const assigned = yield* assignProposalReview(journal, recordEntry, session, submitted.state.read)
            project = assigned.state
            submittedOn.set(slot, partitionOfEvent(parentAcceptedIn(project)))
          } else {
            expect(modelEntry.tag).toBe('Drafting')
            expect(Result.getOrThrow(Result.flip(outcome)).code).toBe('Stale')
            expect(yield* journal.eventsAfter(before)).toEqual([])
            expect(project.proposals.get(key)?.phase._tag).toBe('Drafting')
            refused.add('StaleSubmit')
          }
          break
        }
        case 'reviewContract': {
          const slot = toSlot(picked(step.picks.slot))
          const key = proposalKeyFor(slot)
          const modelEntry = expected.proposals.get(slot)
          if (!modelEntry) throw new Error('Missing model proposal for reviewContract ' + slot)
          const current = project.proposals.get(key)
          if (current?.phase._tag !== 'Reviewing' || current.phase.assignment._tag !== 'Assigned')
            throw new Error('Expected assigned contract review for ' + key)
          const before = project.read
          const outcome = yield* Effect.result(cliProposal(journal, project, {
            line: 'Proposal', key, move: 'review',
            input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
          }, { _tag: 'Review', session, line: 'Proposal', key, queuedIn: current.phase.assignment.queuedIn }))
          if (modelEntry.tag === 'Accepted') {
            if (Result.isFailure(outcome)) {
              // The mutant accepts a stale review after redistribute; the real engine refuses with Stale.
              expect(kind).toBe('mutant')
              expect(outcome.failure.code).toBe('Stale')
              expect(yield* journal.eventsAfter(before)).toEqual([])
              expect(project.proposals.get(key)?.phase._tag).toBe('Reviewing')
              blocked = true
              break
            }
            project = outcome.success.state
            acceptedOn.set(slot, partitionOfEvent(parentAcceptedIn(project)))
          } else {
            expect(modelEntry.tag).toBe('ProposalReview')
            expect(Result.getOrThrow(Result.flip(outcome)).code).toBe('Stale')
            expect(yield* journal.eventsAfter(before)).toEqual([])
            expect(project.proposals.get(key)?.phase._tag).toBe('Reviewing')
            refused.add('StaleReview')
          }
          break
        }
        case 'redistribute': {
          project = (yield* ownerInput(journal, {
            line: 'Task', key: parentKey, read: project.read, move: 'redistribute', input: plan('revision'),
          })).state
          partitionIdByEvent.set(Number(parentAcceptedIn(project)), expected.partition)
          break
        }
        default:
          throw new Error('Unexpected contractPartitionStale action: ' + step.action)
      }

      expectConsistent(project)
      const events = yield* projectEvents(journal, readPosition(page.current()))
      expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => events.json())))).toEqual(project)
      expect(Result.getOrThrow(fold(yield* journal.eventsAfter(origin), null, journalGuidance(journal).snapshot()))).toEqual(project)
      if (blocked) {
        expect(observe(project)).not.toEqual(expected)
        break
      }
      expect(observe(project)).toEqual(expected)
    }

    if (kind === 'success') {
      expect(blocked).toBe(false)
      expect(refused.size).toBe(0)
      expect(acceptedContract(project, parentKey)).toBeDefined()
    }
    if (kind === 'fault') {
      expect(blocked).toBe(false)
      expect([...refused].sort()).toEqual(['StaleReview', 'StaleSubmit'])
      expect(acceptedContract(project, parentKey)).toBeUndefined()
      const phases = (['First', 'Second'] as const)
        .map((slot) => project.proposals.get(proposalKeyFor(slot))?.phase._tag)
        .sort()
      expect(phases).toEqual(['Drafting', 'Reviewing'])
    }
    if (kind === 'mutant') {
      expect(blocked).toBe(true)
      expect(acceptedContract(project, parentKey)).toBeUndefined()
    }
  }))),
))
