import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { assignProposalReview } from '../../actions/proposal.ts'
import { ContractText, Direction, ProposalKey, TaskKey, type Of, type Project } from '../../schema/project.ts'
import type { Journal } from '../../services/project.ts'
import { cliProposal, direction, evidence } from '../../../src/store/proposal.probe.ts'
import { create, open, ownerInput, session, withJournal } from '../../../src/store/project.probe.ts'
import { activateTasks, draftFor } from '../../../src/store/task.probe.ts'
import { startWork } from '../../../src/store/project-activation.probe.ts'
import { acceptedTaskContracts, rootTasks, taskChildren } from './task-tree.ts'

const parentKey = TaskKey.make('task:sample')

const stages = ['Plan the change', 'Make the change', 'Check the result'] as const

const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], stages: stages.map((name) => ({ ...direction.stages[0], name })),
  })
  const opened = yield* create(journal)
  const active = yield* activateTasks(journal, opened.state, selected)
  return (yield* startWork(journal, active)).state
})

const partition = {
  why: 'Run the two parts together.', reviewFit: 'One review reads the whole change.',
  parts: [
    { task: TaskKey.make('task:first'), name: 'First part', goal: 'Write the first part.', role: 'role:host', order: { _tag: 'Parallel' }, why: 'It can run beside the second.' },
    { task: TaskKey.make('task:second'), name: 'Second part', goal: 'Write the second part.', role: 'role:host', order: { _tag: 'Parallel' }, why: 'It can run beside the first.' },
  ],
} as const

const openParent = (journal: Journal, project: Project, key: Of<typeof TaskKey>) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, key)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
})

const acceptedContract = (journal: Journal, project: Project) => Effect.gen(function* () {
  const key = ProposalKey.make('proposal:contract-one')
  const line = { line: 'Proposal', key } as const
  const value = {
    _tag: 'Contract',
    promises: [ContractText.make('The parent reports the integrated change.')],
    basis: { _tag: 'None' },
  }
  const subject = { _tag: 'Contract', parent: parentKey } as const
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
  }, { _tag: 'Staff', session })
  const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value } },
    { _tag: 'Staff', session })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) throw new Error('Missing contract proposal')
  const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
  const phase = assigned.state.proposals.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
  return (yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { facts: evidence('Holds', 'Contract') },
  }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })).state
})

const withProject = (
  run: (journal: Journal, project: Project) => Effect.Effect<Project, unknown>,
) => withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(path)
  const project = yield* projectFor(journal)
  return yield* run(journal, project)
}))))

test('the task tree keeps roots in the journal and parts under their parent', () => withProject((journal, project) =>
  Effect.gen(function* () {
    const split = yield* openParent(journal, project, parentKey)
    const roots = rootTasks(split)
    expect(roots.map(({ key }) => key)).toEqual([parentKey])
    const parent = split.tasks.get(parentKey)
    if (!parent) throw new Error('Missing parent')
    expect(taskChildren(split, parent).map(({ key }) => String(key))).toEqual(['task:first', 'task:second'])
    return split
  })))

test('an accepted contract binds once for its current parent', () => withProject((journal, project) =>
  Effect.gen(function* () {
    const split = yield* openParent(journal, project, parentKey)
    const accepted = yield* acceptedContract(journal, split)
    const lines = acceptedTaskContracts(accepted)
    expect(lines.map(({ parent }) => parent.key)).toEqual([parentKey])
    expect(lines[0]?.contract.value.promises).toHaveLength(1)
    return accepted
  })))
