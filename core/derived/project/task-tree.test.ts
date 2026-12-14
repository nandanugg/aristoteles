import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { assignProposalReview } from '../../actions/proposal.ts'
import { ContractText, Direction, ProposalKey, ReadPosition, TaskKey, acceptedContract, applicableContract, basisPartition, taskReviewCriteria, type Of, type Project } from '../../schema/project.ts'
import type { Journal } from '../../services/project.ts'
import { cliProposal, direction, evidence, stagesAndRelations } from '../../../src/store/proposal.probe.ts'
import { create, open, ownerInput, session, withJournal } from '../../../src/store/project.probe.ts'
import { activateTasks, draftFor } from '../../../src/store/task.probe.ts'
import { startWork } from '../../../src/store/project-activation.probe.ts'
import { acceptEffectLines } from '../../../adapters/web/app/project-act.ts'
import { contractBasisWords, projectTaskWords, taskCriterionWords } from '../../../adapters/words/project.ts'
import { acceptedTaskContracts, rootTasks, taskChildren } from './task-tree.ts'

const parentKey = TaskKey.make('task:sample')

const stages = ['Plan the change', 'Make the change', 'Check the result'] as const

const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [],
    ...stagesAndRelations(direction, stages.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  const active = yield* activateTasks(journal, opened.state, selected)
  return (yield* startWork(journal, active)).state
})

const firstPart = {
  task: TaskKey.make('task:first'), name: 'First part', summary: { lead: 'Write the first part.', points: ['Write the first part.'] }, brief: 'Write the first part.',
  stage: 'Plan the change', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' }, order: { _tag: 'Parallel' }, why: 'It can run beside its sibling.',
} as const

const partition = {
  why: 'Run the two parts together.', reviewFit: 'One review reads the whole change.',
  parts: [
    firstPart,
    { task: TaskKey.make('task:second'), name: 'Second part', summary: { lead: 'Write the second part.', points: ['Write the second part.'] }, brief: 'Write the second part.', stage: 'Make the change', reviewer: 'role:pipeline',
    labels: [], artifact: { _tag: 'None' }, order: { _tag: 'Parallel' }, why: 'It can run beside the first.' },
  ],
} as const

const openParent = (journal: Journal, project: Project, key: Of<typeof TaskKey>) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, key)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
})

const repartition = {
  why: 'Run the first part beside a new third part.', reviewFit: 'One review reads the whole change.',
  parts: [
    firstPart,
    { task: TaskKey.make('task:third'), name: 'Third part', summary: { lead: 'Write the third part.', points: ['Write the third part.'] }, brief: 'Write the third part.', stage: 'Check the result', reviewer: 'role:pipeline',
    labels: [], artifact: { _tag: 'None' }, order: { _tag: 'Parallel' }, why: 'It can run beside the first.' },
  ],
} as const

const splitParent = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  Effect.gen(function* () {
    return (yield* ownerInput(journal, {
      line: 'Task', key, read: project.read, move: 'split', input: repartition,
    })).state
  })

const acceptContract = (journal: Journal, project: Project) => Effect.gen(function* () {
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
  const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value, risk: { _tag: 'None' } } },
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
    const accepted = yield* acceptContract(journal, split)
    const lines = acceptedTaskContracts(accepted)
    expect(lines.map(({ parent }) => parent.key)).toEqual([parentKey])
    expect(lines[0]?.contract.value.promises).toHaveLength(1)
    return accepted
  })))

test('a contract criterion stores its text and derives its display label', () => withProject((journal, project) =>
  Effect.gen(function* () {
    const split = yield* openParent(journal, project, parentKey)
    const accepted = yield* acceptContract(journal, split)
    const parent = accepted.tasks.get(parentKey)
    if (parent?.work._tag !== 'Parent') throw new Error('Missing parent')
    const contract = acceptedContract(accepted, parentKey)
    if (!contract || contract.value.basis._tag !== 'Present') throw new Error('Missing contract')
    const criteria = taskReviewCriteria(accepted, parent).filter(({ _tag }) => _tag === 'Contract')
    expect(criteria).toEqual([{ _tag: 'Contract', text: contract.value.promises[0]! }])
    expect(criteria[0]).not.toHaveProperty('name')
    expect(taskCriterionWords(accepted, parent, criteria[0]!)).toBe('Contract 1 promise 1')
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    expect(JSON.stringify(events)).not.toContain('Contract 1 promise')
    return accepted
  })))

test('a contract basis resolves its current partition and goes stale after redistribute', () =>
  withProject((journal, project) =>
    Effect.gen(function* () {
      const split = yield* openParent(journal, project, parentKey)
      const accepted = yield* acceptContract(journal, split)
      const parent = accepted.tasks.get(parentKey)
      if (parent?.work._tag !== 'Parent') throw new Error('Missing parent')
      const contract = acceptedContract(accepted, parentKey)
      if (!contract || contract.value.basis._tag !== 'Present') throw new Error('Missing contract')
      const resolved = basisPartition(accepted, contract.value.basis)
      expect(resolved?.parts.map(({ task }) => task)).toEqual([firstPart.task, TaskKey.make('task:second')])
      const resplit = yield* splitParent(journal, accepted, parentKey)
      expect(basisPartition(resplit, contract.value.basis)).toBeUndefined()
      return resplit
    })))

test('the CLI and page resolve a contract basis to the partition parts, not raw JSON', () =>
  withProject((journal, project) =>
    Effect.gen(function* () {
      const split = yield* openParent(journal, project, parentKey)
      const accepted = yield* acceptContract(journal, split)
      const parent = accepted.tasks.get(parentKey)
      if (parent?.work._tag !== 'Parent') throw new Error('Missing parent')
      const part = accepted.tasks.get(firstPart.task)
      if (!part) throw new Error('Missing part')
      const contract = acceptedContract(accepted, parentKey)
      if (!contract || contract.value.basis._tag !== 'Present') throw new Error('Missing contract')
      const basis = contractBasisWords(accepted, contract.value.basis)
      expect(basis).toBe(`partition ${contract.value.basis.partition} · First part Parallel, Second part Parallel`)
      const cli = projectTaskWords(accepted, part)
      const page = acceptEffectLines(accepted, { _tag: 'Accept', proposal: ProposalKey.make('proposal:contract-one') })
        .map(String).join('\n')
      expect(cli).toContain(`Partition basis: ${basis}`)
      expect(page).toContain(`Pinned basis: ${basis}`)
      expect(cli).not.toContain('{"_tag":"Present"')
      expect(page).not.toContain('{"_tag":"Present"')
      return accepted
    })))

test('a re-split makes the accepted contract history, so no contract still binds', () =>
  withProject((journal, project) =>
    Effect.gen(function* () {
      const split = yield* openParent(journal, project, parentKey)
      const accepted = yield* acceptContract(journal, split)
      expect(acceptedTaskContracts(accepted).map(({ parent }) => parent.key)).toEqual([parentKey])

      const resplit = yield* splitParent(journal, accepted, parentKey)
      const parent = resplit.tasks.get(parentKey)
      if (!parent) throw new Error('Missing parent')
      // The accepted version stays addressable as history, but its pinned basis is no longer
      // the current partition: nothing binds and no review checks its promises.
      expect(acceptedContract(resplit, parentKey)?.value.promises).toHaveLength(1)
      expect(applicableContract(resplit, parent, resplit.read)).toBeUndefined()
      expect(acceptedTaskContracts(resplit)).toEqual([])
      expect(taskReviewCriteria(resplit, parent).filter(({ _tag }) => _tag === 'Contract')).toEqual([])
      expect(taskChildren(resplit, parent).map(({ key }) => String(key))).toEqual(['task:first', 'task:third'])
      return resplit
    })))
