import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { applicableContract } from './contract.ts'
import { Project } from './records.ts'
import { taskAdmission } from './task-tree.ts'
import { ContractText, EventNumber, TaskKey, VersionNumber } from './values.ts'

const parentKey = TaskKey.make('task:sample')
const firstKey = TaskKey.make('task:draft-first')
const secondKey = TaskKey.make('task:draft-second')

const role = (name: 'host' | 'pipeline') => ({
  key: 'role:' + name,
  name,
  icon: `https://example.test/roles/${name}.svg`,
})

const directionValue = {
  _tag: 'Direction',
  source: { _tag: 'Local' },
  name: 'sample',
  summary: { lead: 'Deliver the work.', points: ['Check every part.'] },
  brief: 'Complete the task.',
  artifacts: [],
  labels: [],
  standards: [],
  stages: [{ name: 'Plan the change', role: 'role:host', brief: 'Plan the change.', where: { _tag: 'Project' } }],
  relations: [],
} as const

const responsibilityVersion = {
  number: 1,
  value: {
    summary: { lead: 'Own the work.', points: ['Check the result.'] },
    introduction: 'Start with the evidence.',
    duties: ['Check the result.'],
  },
} as const

const directionVersion = {
  number: 1,
  value: directionValue,
} as const

const leafTask = (key: string) => ({
  key,
  name: 'Part ' + key,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.',
  stage: 'Plan the change',
  reviewer: 'role:pipeline',
  responsibility: responsibilityVersion,
  direction: directionVersion,
  reviewerResponsibility: responsibilityVersion,
  labels: [],
  artifact: { _tag: 'None' },
  run: { _tag: 'None' },
  questions: [],
  retryCount: 0,
  automaticRetry: { _tag: 'Available' },
  changedIn: 2,
  work: { _tag: 'Leaf' },
  phase: {
    _tag: 'Sent',
    feedback: { _tag: 'None' },
    previous: { _tag: 'None' },
    lastAttempt: { _tag: 'None' },
  },
})

const v1Promises = [
  ContractText.make('v1: the earlier part supplies its result to the later part before integration.'),
] as const
const v2Promises = [
  ContractText.make('v2: the earlier part supplies its result to the later part before integration.'),
] as const

const projectWithAcceptedAndDraftingContract = (): Project => Schema.decodeUnknownSync(Project)({
  owner: { _tag: 'Human' },
  roles: { host: role('host'), pipeline: role('pipeline'), work: [], removed: [] },
  openedIn: 1,
  proposals: [
    {
      key: 'proposal:contract-v1',
      subject: {
        _tag: 'Contract',
        parent: parentKey,
        value: {
          _tag: 'Contract',
          promises: v1Promises,
          basis: { _tag: 'Present', partition: 2 },
        },
      },
      questions: [],
      basis: { _tag: 'None' },
      proposer: { _tag: 'Human' },
      retryCount: 0,
      returnedAfterMajor: { _tag: 'None' },
      phase: { _tag: 'Accepted', number: 1, acceptedIn: 5 },
      changedIn: 5,
    },
    {
      key: 'proposal:contract-v2',
      subject: {
        _tag: 'Contract',
        parent: parentKey,
        value: {
          _tag: 'Contract',
          promises: v2Promises,
          basis: { _tag: 'Present', partition: 2 },
        },
      },
      questions: [],
      basis: { _tag: 'None' },
      proposer: { _tag: 'Human' },
      retryCount: 0,
      returnedAfterMajor: { _tag: 'None' },
      phase: { _tag: 'Drafting', feedback: { _tag: 'None' } },
      changedIn: 6,
    },
  ],
  sessions: [],
  tasks: [
    {
      key: parentKey,
      name: 'Parent sample',
      summary: { lead: 'Deliver the parts.', points: ['Coordinate the parallel parts.'] },
      brief: 'Coordinate the parallel parts.',
      stage: 'Plan the change',
      reviewer: 'role:pipeline',
      responsibility: responsibilityVersion,
      direction: directionVersion,
      reviewerResponsibility: responsibilityVersion,
      labels: [],
      artifact: { _tag: 'None' },
      run: { _tag: 'None' },
      questions: [],
      retryCount: 0,
      automaticRetry: { _tag: 'Available' },
      changedIn: 2,
      work: {
        _tag: 'Parent',
        partition: {
          why: 'Run the parallel parts together.',
          reviewFit: 'The handoff fits one review.',
          parts: [
            { task: firstKey, order: { _tag: 'Parallel' }, why: 'Runs beside its sibling under the contract.' },
            { task: secondKey, order: { _tag: 'Parallel' }, why: 'Runs beside its sibling under the contract.' },
          ],
        },
        previous: [],
        acceptedIn: 2,
      },
      phase: { _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' } },
    },
    leafTask(firstKey),
    leafTask(secondKey),
  ],
  questions: [],
  acts: [],
  phase: { _tag: 'Started', approvedIn: 1, files: [], artifacts: [], startedIn: 1 },
  changedIn: 6,
  read: 6,
})

test('applicableContract returns the accepted contract while a newer version is Drafting', () => {
  const project = projectWithAcceptedAndDraftingContract()
  const parent = project.tasks.get(parentKey)!
  expect(applicableContract(project, parent, project.read)).toEqual({
    number: VersionNumber.make(1),
    acceptedIn: EventNumber.make(5),
    value: {
      _tag: 'Contract',
      promises: v1Promises,
      basis: { _tag: 'Present', partition: EventNumber.make(2) },
    },
  })
})

test('taskAdmission returns Ready for a Parallel part while a newer contract version is Drafting', () => {
  const project = projectWithAcceptedAndDraftingContract()
  const part = project.tasks.get(firstKey)!
  expect(taskAdmission(project, part)).toBe('Ready')
})
