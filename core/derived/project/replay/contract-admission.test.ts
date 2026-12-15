import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { openPageProject, receiveProjectPayload } from '../../../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot } from '../../../../adapters/web/project.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { minorRisk, cliProposal, direction, evidence, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor } from '../../../../src/store/task.probe.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { ContractText, Direction, ProposalKey, ReadPosition, TaskKey, acceptedContract, type Of, type Project } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold, readPosition } from '../../../state/project.ts'
import { readTrace, record } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'
import { picked } from './itf.probe.ts'

const check = 'contractAdmission'
const origin = ReadPosition.make(0)
const parentKey = TaskKey.make('task:sample')
const otherKey = TaskKey.make('task:other')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const

type Slot = 'First' | 'Second'
const part = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [] as const, artifact: { _tag: 'None' as const }, stage: 'Plan the change',
  order: { _tag: 'Parallel' as const },
  why: 'This part runs beside its sibling under the parent’s contract.',
})
type Part = ReturnType<typeof part>
const plan = (...parts: readonly Part[]) => ({
  why: 'Run the independent parts together.', reviewFit: 'The handoff fits one review.', parts,
})
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], ...stagesAndRelations(direction, stages.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  const active = yield* activateTasks(journal, opened.state, selected)
  return active
})
const openParent = (journal: Journal, project: Project, key: Of<typeof TaskKey>, partition: ReturnType<typeof plan>) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, key)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
})
const promises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
  ContractText.make(`${version}: the later part reports the integrated change to the parent review.`),
]
const acceptContract = (
  journal: Journal, project: Project, parent: Of<typeof TaskKey>, proposal: Of<typeof ProposalKey>, version: string,
) => Effect.gen(function* () {
  const line = { line: 'Proposal', key: proposal } as const
  const value = { _tag: 'Contract', promises: promises(version), basis: { _tag: 'None' } }
  const subject = { _tag: 'Contract', parent } as const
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
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
  return (yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })).state
})
const beginPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  staffInput(journal, { line: 'Task', key, move: 'next', read: project.read, input: {} })
const partitionOf = (project: Project) => {
  const parent = project.tasks.get(parentKey)
  if (parent?.work._tag !== 'Parent') throw new Error('The first parent must stay split')
  return parent.work.partition.parts
}
const slotKey = (project: Project, slot: Slot) => {
  const entry = partitionOf(project)[slot === 'First' ? 0 : 1]
  if (!entry) throw new Error('Missing partition slot ' + slot)
  return entry.task
}
const revision = () => plan(part('revision-first'), part('revision-second'))
const firstPartition = (prefix: string) => plan(
  part(prefix + '-first'),
  part(prefix + '-second'),
)

const replayWitness = (kind: 'success' | 'fault' | 'mutant') => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, firstPartition('work'))
    project = yield* openParent(journal, project, otherKey, firstPartition('other'))
    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))
    let blocked = false
    let wrongParent = false
    let stale = false
    let missing = false
    for (const step of trace.states.slice(1)) {
      const expected = record(step.state)
      const phases = expected.phase as ReadonlyMap<string, string>
      switch (step.action) {
        case '': break
        case 'accept': {
          const version = String(picked(step.picks.chosen))
          project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-' + version), version)
          break
        }
        case 'acceptElsewhere': {
          project = yield* acceptContract(journal, project, otherKey, ProposalKey.make('proposal:contract-other'), 'other')
          break
        }
        case 'repartition': {
          project = (yield* ownerInput(journal, {
            line: 'Task', key: parentKey, read: project.read, move: 'redistribute', input: revision(),
          })).state
          break
        }
        case 'start': {
          const slot = picked(step.picks.part) as Slot
          const admitted = phases.get(slot) === 'Working'
          const contract = acceptedContract(project, parentKey)
          const elsewhere = acceptedContract(project, otherKey)
          const parent = project.tasks.get(parentKey)
          const result = yield* Effect.result(beginPart(journal, project, slotKey(project, slot)))
          if (admitted) {
            if (Result.isFailure(result)) {
              // The mutant admits beside a stale or absent promise set; the engine refuses.
              expect(kind).toBe('mutant')
              blocked = true
              break
            }
            project = result.success.state
          } else {
            expect(Result.getOrThrow(Result.flip(result)).code).toBe('WrongMove')
            const partitionBasis = parent?.work._tag === 'Parent' ? Number(parent.work.acceptedIn) : 0
            if (!contract && elsewhere) wrongParent = true
            else if (contract && partitionBasis > contract.acceptedIn) stale = true
            else if (!contract) missing = true
          }
          break
        }
        default: throw new Error('Unexpected contract witness action: ' + step.action)
      }
      if (blocked) break
      expectConsistent(project)
      const events = yield* projectEvents(journal, readPosition(page.current()))
      expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => events.json())))).toEqual(project)
      expect(Result.getOrThrow(fold(yield* journal.eventsAfter(origin), null, journalGuidance(journal).snapshot()))).toEqual(project)
      const parts = partitionOf(project)
      expect<unknown>(parts.map((entry) => project.tasks.get(entry.task)?.phase._tag))
        .toEqual([phases.get('First'), phases.get('Second')])
      expect(parts.map((entry) => project.tasks.get(entry.task)!.direction.value.stages.map(({ name }) => String(name))))
        .toEqual([[...stages, 'Review'], [...stages, 'Review']])
    }
    if (kind === 'success') {
      expect(blocked).toBe(false)
      expect(partitionOf(project).map((entry) => project.tasks.get(entry.task)?.phase._tag))
        .toEqual(['Working', 'Working'])
      expect(acceptedContract(project, parentKey)?.value.promises.length).toBe(2)
    }
    if (kind === 'fault') {
      expect(blocked).toBe(false)
      expect({ missing, wrongParent, stale }).toEqual({ missing: true, wrongParent: true, stale: true })
    }
    if (kind === 'mutant') expect(blocked).toBe(true)
  }))))

for (const kind of ['success', 'fault', 'mutant'] as const)
  test('contract admission witness — ' + kind, () => replayWitness(kind))

