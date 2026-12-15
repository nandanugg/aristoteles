/// <reference types="bun-types" />
import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import {
  Direction, Project, Role, Task, TaskKey, type Task as TaskRecord,
} from '../../../core/schema/project.ts'
import { openTicketChips, shellRoute } from './work-shell.ts'

const role = (key: string, name: string) => Schema.decodeUnknownSync(Role)({
  key: 'role:' + key, name, icon: `https://example.test/roles/${key}.svg`,
})
const hostRole = role('host', 'Host')
const pipelineRole = role('pipeline', 'Pipeline')
const workerRole = role('worker', 'Worker')

const direction = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction', source: { _tag: 'Local' }, name: 'Delivery',
  summary: { lead: 'Ship the change.', points: ['Keep it small.'] },
  brief: 'Ship the change well.',
  stages: [{ name: 'Make', role: workerRole.key, brief: 'Do the work.', where: { _tag: 'Project' } }],
  relations: [], standards: [], artifacts: [],
})
const responsibility = {
  number: 1,
  value: {
    summary: { lead: 'Do the work.', points: ['Leave a clear result.'] },
    introduction: 'Work carefully.',
    duties: ['Do the work.'],
  },
}
const attempt = {
  number: 1,
  actor: { _tag: 'Session', key: 'session:' + '1'.repeat(32) },
  where: 'Session',
  feedback: { _tag: 'None' },
  contract: { _tag: 'None' },
  retryLimit: 1,
  operations: [],
}
const attemptResult = {
  _tag: 'Attempt', answer: 'Result', files: [], reportedIn: 2,
  attempt, found: { _tag: 'None' }, state: { _tag: 'None' },
}
const fields = (key: string, name: string) => ({
  key, name,
  summary: { lead: `${name} is open.`, points: ['It leaves a clear result.'] },
  brief: 'A brief only staff read.',
  stage: 'Make',
  reviewer: pipelineRole.key,
  responsibility,
  direction: { number: 1, value: direction },
  reviewerResponsibility: responsibility,
  labels: [],
  artifact: { _tag: 'None' },
  run: { _tag: 'None' },
  questions: [],
  retryCount: 0,
  automaticRetry: { _tag: 'Available' },
  changedIn: 1,
})
const sentLeaf = (key: string, name: string): TaskRecord =>
  Schema.decodeUnknownSync(Task)({
    ...fields(key, name),
    work: { _tag: 'Leaf' },
    phase: { _tag: 'Sent', feedback: { _tag: 'None' }, previous: { _tag: 'None' }, lastAttempt: { _tag: 'None' } },
  })
const doneLeaf = (key: string, name: string): TaskRecord =>
  Schema.decodeUnknownSync(Task)({
    ...fields(key, name),
    work: { _tag: 'Leaf' },
    phase: { _tag: 'Done', result: attemptResult, outcomes: [], accepted: { _tag: 'Reviewed' } },
  })

const encodeTask = Schema.encodeSync(Task)
const projectOf = (phase: unknown, tasks: readonly TaskRecord[] = []): Project =>
  Schema.decodeUnknownSync(Project)({
    owner: { _tag: 'Human' },
    roles: { host: hostRole, pipeline: pipelineRole, work: [workerRole], removed: [] },
    openedIn: 1,
    proposals: [], sessions: [],
    tasks: tasks.map((task) => encodeTask(task)),
    questions: [], acts: [],
    phase,
    changedIn: 200, read: 200,
  })
const onboarding = { _tag: 'Onboarding' }
const started = { _tag: 'Started', approvedIn: 1, files: [], artifacts: [], startedIn: 1 }

test('the shell route draws the projects page for the projects path or hash', () => {
  const project = projectOf(onboarding)
  expect(shellRoute(project, '/projects', '')).toBe('projects')
  expect(shellRoute(project, '/', '#projects')).toBe('projects')
})

test('the shell route draws onboarding for the onboarding phase or hash', () => {
  expect(shellRoute(projectOf(onboarding), '/', '')).toBe('onboarding')
  expect(shellRoute(projectOf(started), '/', '#onboarding')).toBe('onboarding')
})

test('the shell route draws the work view for a started project at the root', () => {
  expect(shellRoute(projectOf(started), '/', '')).toBe('work')
})

test('openTicketChips lists only current open root tasks by key and name', () => {
  const openKey = TaskKey.make('task:open')
  const open = sentLeaf(String(openKey), 'Open work')
  const finished = doneLeaf('task:done', 'Finished work')
  const chips = openTicketChips(projectOf(started, [open, finished]))
  expect(chips.map((chip) => [String(chip.key), String(chip.name)])).toEqual([
    [String(openKey), 'Open work'],
  ])
})
