import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { openPageProject, receiveProjectPayload } from '../../../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot } from '../../../../adapters/web/project.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { reviewAs } from '../../../../src/store/task.probe.ts'
import { cliProposal, direction, evidence, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor } from '../../../../src/store/task.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { ContractText, Direction, ProposalKey, ReadPosition, TaskKey, acceptedContract, applicableContract, proposalText, taskAdmission, taskReviewCriteria, type Of, type Project } from '../../../schema/project.ts'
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
type Part = {
  readonly task: Of<typeof TaskKey>
  readonly name: string
  readonly summary: { readonly lead: string; readonly points: readonly string[] }
  readonly brief: string
  readonly stage: string
  readonly order: { readonly _tag: 'Parallel' } | {
    readonly _tag: 'Serial'; readonly after: readonly Of<typeof TaskKey>[]; readonly needs: 'Result'
  } | { readonly _tag: 'Independent' }
  readonly why: string
}
const base = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Plan the change',
  why: 'This part runs beside its sibling under the parent’s contract.',
})
const part = (key: string): Part => ({ ...base(key), order: { _tag: 'Parallel' } })
const independent = (key: string): Part => ({ ...base(key), order: { _tag: 'Independent' } })
const serial = (key: string, after: readonly Of<typeof TaskKey>[]): Part => ({
  ...base(key), order: { _tag: 'Serial', after, needs: 'Result' },
  why: 'This part waits for the named result.',
})
const plan = (...parts: readonly Part[]) => ({
  why: 'Run the independent parts together.', reviewFit: 'The handoff fits one review.', parts,
})
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], ...stagesAndRelations(direction, stages.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  const active = yield* activateTasks(journal, opened.state, selected)
  return (yield* startWork(journal, active)).state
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
    ...line, move: 'submit', input: { value, risk: { _tag: 'None' } },
  }, { _tag: 'Staff', session })
  const proposalRecord = submitted.state.proposals.get(proposal)
  if (!proposalRecord) throw new Error('Missing contract proposal')
  const assigned = yield* assignProposalReview(journal, proposalRecord, session, submitted.state.read)
  const phase = assigned.state.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
  return (yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { facts: evidence('Holds', 'Contract') },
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
  test('dependent parallel admission under an accepted contract — ' + kind, () => replayWitness(kind))

const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, file: string) =>
  Effect.gen(function* () {
    const working = project.tasks.get(key)?.phase._tag === 'Sent'
      ? (yield* beginPart(journal, project, key)).state : project
    const reported = yield* staffInput(journal, {
      line: 'Task', key, read: working.read, move: 'next',
      input: {
        attempt: 1, answer: 'Checked result',
        files: [{ path: file, image: { _tag: 'Present', contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }],
      },
    })
    const ready = yield* recordTaskCommands(journal, key, reported.state.read, [])
    const reviewer = yield* startChild(journal, ready.state, key, session, 'Review')
    const line = { line: 'Task', key } as const
    return (yield* submit(journal, {
      ...line, read: reviewer.state.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
    }).pipe(Effect.provideService(Authority, {
      actor: Effect.succeed(reviewAs(reviewer.state, line)),
    }))).state
  })

const admissionOf = (project: Project, key: Of<typeof TaskKey>) =>
  taskAdmission(project, project.tasks.get(key)!, project.read)

test('a missing, wrong-parent or stale promise set does not admit a dependent part', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, firstPartition('admit'))
    project = yield* openParent(journal, project, otherKey, firstPartition('elsewhere'))
    const dependent = TaskKey.make('task:admit-second')
    expect(admissionOf(project, dependent)).toBe('Contract')
    project = yield* acceptContract(journal, project, otherKey, ProposalKey.make('proposal:contract-other'), 'other')
    expect(admissionOf(project, dependent)).toBe('Contract')
    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1')
    expect(admissionOf(project, dependent)).toBe('Ready')
    project = (yield* ownerInput(journal, {
      line: 'Task', key: parentKey, read: project.read, move: 'redistribute',
      input: plan(part('revision-left'), part('revision-right')),
    })).state
    const revised = TaskKey.make('task:revision-right')
    expect(admissionOf(project, revised)).toBe('Contract')
    expect(applicableContract(project, project.tasks.get(parentKey)!, project.read)).toBeUndefined()
    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v2'), 'v2')
    expect(admissionOf(project, revised)).toBe('Ready')
    expect(Number(acceptedContract(project, parentKey)?.number)).toBe(2)
  })))))

test('independent parts start together without a contract', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey,
      plan(independent('free-left'), independent('free-right')))
    expect(admissionOf(project, TaskKey.make('task:free-left'))).toBe('Ready')
    expect(admissionOf(project, TaskKey.make('task:free-right'))).toBe('Ready')
    expect(acceptedContract(project, parentKey)).toBeUndefined()
    project = (yield* beginPart(journal, project, TaskKey.make('task:free-left'))).state
    project = (yield* beginPart(journal, project, TaskKey.make('task:free-right'))).state
    expect(project.tasks.get(TaskKey.make('task:free-left'))?.phase._tag).toBe('Working')
    expect(project.tasks.get(TaskKey.make('task:free-right'))?.phase._tag).toBe('Working')
  })))))

test('a serial part waits for its predecessor', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    const serialParent = TaskKey.make('task:serial')
    const left = TaskKey.make('task:waiting-left')
    project = yield* openParent(journal, project, serialParent,
      plan(independent('waiting-left'), serial('waiting-right', [left])))
    const waiting = TaskKey.make('task:waiting-right')
    expect(admissionOf(project, waiting)).toBe('Predecessor')
    const refused = yield* Effect.result(beginPart(journal, project, waiting))
    expect(Result.getOrThrow(Result.flip(refused)).code).toBe('WrongMove')
    project = yield* finishPart(journal, project, TaskKey.make('task:waiting-left'), 'waiting-left.txt')
    expect(admissionOf(project, waiting)).toBe('Ready')
    project = (yield* beginPart(journal, project, waiting)).state
    expect(project.tasks.get(waiting)?.phase._tag).toBe('Working')
  })))))

test('concurrent dependent starts share one read basis under the same promises', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, firstPartition('shared'))
    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1')
    const basis = project.read
    const firstStart = yield* staffInput(journal, {
      line: 'Task', key: TaskKey.make('task:shared-first'), read: basis, move: 'next', input: {},
    })
    const secondStart = yield* staffInput(journal, {
      line: 'Task', key: TaskKey.make('task:shared-second'), read: basis, move: 'next', input: {},
    })
    expect(firstStart.state.tasks.get(TaskKey.make('task:shared-first'))?.phase._tag).toBe('Working')
    expect(secondStart.state.tasks.get(TaskKey.make('task:shared-second'))?.phase._tag).toBe('Working')
    expect(Number(secondStart.state.tasks.get(TaskKey.make('task:shared-second'))?.changedIn))
      .toBeGreaterThan(Number(basis))
  })))))

test('the accepted contract keeps the exact reviewed promises as its version', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, firstPartition('promise'))
    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1')
    expect(JSON.stringify(acceptedContract(project, parentKey)?.value.promises)).toBe(JSON.stringify(promises('v1')))
    expect(Number(acceptedContract(project, parentKey)?.number)).toBe(1)
    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v2'), 'v2')
    expect(JSON.stringify(acceptedContract(project, parentKey)?.value.promises)).toBe(JSON.stringify(promises('v2')))
    expect(Number(acceptedContract(project, parentKey)?.number)).toBe(2)
    expect(JSON.stringify(applicableContract(project, project.tasks.get(parentKey)!, project.read)?.value.promises))
      .toBe(JSON.stringify(promises('v2')))
  })))))

test('a broken promise raises ContractWrong and the accepted replacement returns the cited part', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, firstPartition('break'))
    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1')
    const firstPart = TaskKey.make('task:break-first')
    const secondPart = TaskKey.make('task:break-second')
    project = yield* finishPart(journal, project, firstPart, 'break-first.txt')
    project = yield* finishPart(journal, project, secondPart, 'break-second.txt')
    expect(project.tasks.get(parentKey)?.phase._tag).toBe('Reviewing')

    const parentLine = { line: 'Task', key: parentKey } as const
    const assigned = yield* startChild(journal, project, parentKey, session, 'Review')
    const quote = { source: { _tag: 'None' as const }, observed: { _tag: 'Quote', file: 'break-second.txt', lines: { first: 1, last: 1 }, text: '7' } } as const
    const broken = promises('v1')[0]!
    // The parent checks every promise it was started under, and a broken promise is
    // itself the ContractWrong fact rather than a separate unpinned finding.
    const raised = yield* submit(journal, {
      ...parentLine, read: assigned.state.read, move: 'review', input: { facts: {
        outcomes: taskReviewCriteria(assigned.state, assigned.state.tasks.get(parentKey)!).map((criterion) =>
          criterion._tag === 'Contract'
            ? { _tag: criterion.text === broken ? 'Breaks' as const : 'Holds' as const, criterion, evidence: quote }
            : { _tag: 'Holds' as const, criterion, evidence: quote }),
        findings: [],
      } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, parentLine)) }))
    expect(raised.state.tasks.get(parentKey)?.phase).toMatchObject({
      _tag: 'Raised', cause: { _tag: 'Work', reason: 'ContractWrong' },
      retained: { _tag: 'Retained', feedback: { _tag: 'BrokenPromise', promises: [{ text: broken }] } },
    })

    const assessed = yield* staffInput(journal, {
      line: 'Task', key: parentKey, read: raised.state.read, move: 'assess',
      input: { missed: 'Guidance', why: 'The first promise was not kept.' },
    })
    const line = { line: 'Proposal', key: ProposalKey.make('proposal:contract-fix') } as const
    const replacement = promises('replacement')
    const submitted = yield* cliProposal(journal, assessed.state, {
      ...line, move: 'submit', input: {
        subject: { _tag: 'Contract', parent: parentKey }, value: { _tag: 'Contract', promises: replacement, basis: { _tag: 'None' } },
        risk: { _tag: 'None' },
      },
    }, { _tag: 'Staff', session })
    const proposal = submitted.state.proposals.get(line.key)
    if (!proposal) throw new Error('Missing replacement contract')
    const review = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
    const phase = review.state.proposals.get(line.key)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing review')
    const accepted = yield* cliProposal(journal, review.state, {
      ...line, move: 'review', input: { facts: evidence('Holds', 'Contract') },
    }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })

    // The contract replacement declares and requires its Raised -> Split applyFix edge.
    expect(accepted.following.map(({ line: eventLine, from, move }) => [eventLine, from, move]))
      .toContainEqual(['Task', 'Raised', 'applyFix'])
    expect(Result.getOrThrow(Result.flip(fold([accepted.event], review.state, journalGuidance(journal).snapshot()))))
      .toMatchObject({ code: 'WrongMove' })
    const parent = accepted.state.tasks.get(parentKey)!
    expect(parent.phase).toMatchObject({ _tag: 'Split', feedback: { _tag: 'BrokenPromise', promises: [{ text: broken }] } })
    expect(accepted.state.tasks.get(secondPart)?.phase).toMatchObject({
      _tag: 'Sent', feedback: { _tag: 'BrokenPromise', promises: [{ text: broken }] },
    })
    expect(accepted.state.tasks.get(firstPart)?.phase._tag).toBe('Done')
    expect(Number(acceptedContract(accepted.state, parentKey)?.number)).toBe(2)
    expect(JSON.stringify(acceptedContract(accepted.state, parentKey)?.value.promises)).toBe(JSON.stringify(replacement))
    expect(JSON.stringify(applicableContract(accepted.state, parent, accepted.state.read)?.value.promises)).toBe(JSON.stringify(replacement))
  })))))


const proposal = (key: string) => ({ line: 'Proposal', key: ProposalKey.make(key) } as const)

test('a contract draft pins its partition for review', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, firstPartition('basis'))
    const line = proposal('proposal:contract-basis')
    const value = { _tag: 'Contract', promises: promises('basis'), basis: { _tag: 'None' } } as const
    const draft = yield* cliProposal(journal, project, {
      ...line, move: 'open', input: { subject: { _tag: 'Contract', parent: parentKey }, previous: { _tag: 'None' }, value },
    }, { _tag: 'Staff', session })
    const pinned = draft.state.proposals.get(line.key)
    const parent = draft.state.tasks.get(parentKey)
    if (parent?.work._tag !== 'Parent' || pinned?.subject.value._tag !== 'Contract' ||
        pinned.subject.value.basis._tag !== 'Present')
      throw new Error('The contract draft must pin its basis')
    expect(pinned.subject.value.basis).toEqual({ _tag: 'Present', partition: parent.work.acceptedIn })
    // The reviewer reads the same draft text, including the partition basis.
    expect(proposalText(pinned.subject.value)).toContain('"partition"')
    expect(proposalText(pinned.subject.value)).toContain(String(Number(parent.work.acceptedIn)))
  })))))

test('a partition replacement after the contract draft is stale, not silently accepted', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const line = proposal('proposal:contract-stale')
    const value = { _tag: 'Contract', promises: promises('stale'), basis: { _tag: 'None' } } as const
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, firstPartition('stale'))
    const draft = yield* cliProposal(journal, project, {
      ...line, move: 'open', input: { subject: { _tag: 'Contract', parent: parentKey }, previous: { _tag: 'None' }, value },
    }, { _tag: 'Staff', session })
    const replaced = (yield* ownerInput(journal, {
      line: 'Task', key: parentKey, read: draft.state.read, move: 'redistribute', input: revision(),
    })).state
    const refused = yield* Effect.result(cliProposal(journal, replaced, {
      ...line, move: 'submit', input: { value, risk: { _tag: 'None' } },
    }, { _tag: 'Staff', session }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'Stale' } })
    expect(replaced.proposals.get(line.key)?.phase._tag).toBe('Drafting')
  })))))

test('a partition replacement after contract review submission is stale at acceptance', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const line = proposal('proposal:contract-review-stale')
    const value = { _tag: 'Contract', promises: promises('review-stale'), basis: { _tag: 'None' } } as const
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, firstPartition('review-stale'))
    const draft = yield* cliProposal(journal, project, {
      ...line, move: 'open', input: { subject: { _tag: 'Contract', parent: parentKey }, previous: { _tag: 'None' }, value },
    }, { _tag: 'Staff', session })
    const submitted = yield* cliProposal(journal, draft.state, {
      ...line, move: 'submit', input: { value, risk: { _tag: 'None' } },
    }, { _tag: 'Staff', session })
    const record = submitted.state.proposals.get(line.key)
    if (!record) throw new Error('Missing contract proposal')
    const assigned = yield* assignProposalReview(journal, record, session, submitted.state.read)
    const replaced = (yield* ownerInput(journal, {
      line: 'Task', key: parentKey, read: assigned.state.read, move: 'redistribute', input: revision(),
    })).state
    const refused = yield* Effect.result(cliProposal(journal, replaced, {
      ...line, move: 'review', input: { facts: evidence('Holds', 'Contract') },
    }, { _tag: 'Review', session, ...line, queuedIn: record.changedIn }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'Stale' } })
    expect(replaced.proposals.get(line.key)?.phase._tag).toBe('Reviewing')
  })))))

test('a dependent start pins the exact accepted contract and every promise is a review fact', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, firstPartition('pinned'))
    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-pinned'), 'pinned')
    const accepted = acceptedContract(project, parentKey)
    if (!accepted) throw new Error('Missing accepted contract')
    const firstPart = TaskKey.make('task:pinned-first')
    const secondPart = TaskKey.make('task:pinned-second')
    project = yield* finishPart(journal, project, firstPart, 'pinned-first.txt')
    project = yield* finishPart(journal, project, secondPart, 'pinned-second.txt')
    const second = project.tasks.get(secondPart)
    if (second?.phase._tag !== 'Done' || second.phase.result._tag !== 'Attempt')
      throw new Error('Expected the dependent part result')
    expect(second.phase.result.attempt.contract).toMatchObject({
      _tag: 'Present', version: { acceptedIn: accepted.acceptedIn },
    })
    const reviewer = yield* startChild(journal, project, parentKey, session, 'Review')
    const parentLine = { line: 'Task', key: parentKey } as const
    const missing = yield* Effect.result(submit(journal, {
      ...parentLine, read: reviewer.state.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer.state, parentLine)) })))
    expect(missing).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(reviewer.state.tasks.get(parentKey)?.phase._tag).toBe('Reviewing')
    const quote = { source: { _tag: 'None' as const }, observed: { _tag: 'Quote', file: 'pinned-second.txt', lines: { first: 1, last: 1 }, text: '7' } } as const
    const closed = yield* submit(journal, {
      ...parentLine, read: reviewer.state.read, move: 'review', input: { facts: {
        outcomes: taskReviewCriteria(reviewer.state, reviewer.state.tasks.get(parentKey)!).map((criterion) =>
          criterion._tag === 'Contract'
            ? { _tag: 'Holds' as const, criterion, evidence: quote }
            : { _tag: 'Holds' as const, criterion, evidence: quote }),
        findings: [],
      } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer.state, parentLine)) }))
    expect(closed.state.tasks.get(parentKey)?.phase._tag).toBe('Done')
  })))))

test('an assigned contract review is removed when the parent becomes terminal', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, firstPartition('terminal'))
    const line = proposal('proposal:contract-terminal')
    const value = { _tag: 'Contract', promises: promises('terminal'), basis: { _tag: 'None' } } as const
    const draft = yield* cliProposal(journal, project, {
      ...line, move: 'open', input: { subject: { _tag: 'Contract', parent: parentKey }, previous: { _tag: 'None' }, value },
    }, { _tag: 'Staff', session })
    const submitted = yield* cliProposal(journal, draft.state, { ...line, move: 'submit', input: { value, risk: { _tag: 'None' } } }, { _tag: 'Staff', session })
    const record = submitted.state.proposals.get(line.key)
    if (!record) throw new Error('Missing contract proposal')
    const assigned = yield* assignProposalReview(journal, record, session, submitted.state.read)
    expect(assigned.state.proposals.get(line.key)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
    let state = assigned.state
    for (const part of [TaskKey.make('task:terminal-first'), TaskKey.make('task:terminal-second')]) {
      state = (yield* staffInput(journal, {
        line: 'Task', key: part, read: state.read, move: 'drop', input: { why: 'The sender retired this part.' },
      })).state
    }
    const dropped = yield* ownerInput(journal, {
      line: 'Task', key: parentKey, read: state.read, move: 'drop', input: { why: 'The sender retired the parent.' },
    })
    expect(dropped.following.map(({ line: eventLine, move, input }) => [eventLine, move, input])).toContainEqual(
      ['Proposal', 'remove', {}])
    expect(dropped.state.tasks.get(parentKey)?.phase._tag).toBe('Dropped')
    expect(dropped.state.proposals.get(line.key)?.phase._tag).toBe('Removed')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(dropped.state)
  })))))

