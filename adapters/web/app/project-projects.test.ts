/// <reference types="bun-types" />
import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { toChildArray, type VNode } from 'preact'
import type { ProjectCard } from '../../../core/derived/project/folder-projects.ts'
import type { OwnerWait } from '../../../core/derived/project/owner-waits.ts'
import {
  Direction, EventNumber, Name, ProjectName, Proposal, ProposalValue, Question, Task,
  type Of,
} from '../../../core/schema/project.ts'
import { projectProjects } from './project-projects.ts'

const name = (value: string): Of<typeof Name> => Schema.decodeUnknownSync(Name)(value)
const project = (value: string): Of<typeof ProjectName> => Schema.decodeUnknownSync(ProjectName)(value)

const summary = { lead: 'Do the work.', points: ['Leave a clear result.'] }
const direction = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction',
  source: { _tag: 'Local' },
  name: 'Delivery',
  summary,
  brief: 'Ship the change.',
  stages: [{ name: 'Make', role: 'role:worker', brief: 'Do the work.', where: { _tag: 'Project' } }],
  relations: [],
  standards: [],
})
const responsibility = {
  number: 1,
  value: { summary, introduction: 'Work carefully.', duties: ['Do the work.'] },
}
const raised = {
  _tag: 'Raised',
  attempt: { _tag: 'None' },
  cause: { _tag: 'Brief', why: 'The part is too big.' },
  fix: { _tag: 'Unassessed' },
  found: { _tag: 'None' },
  retained: { _tag: 'NoResult' },
}
const raisedTask = Schema.decodeUnknownSync(Task)({
  key: 'task:first',
  name: 'First work',
  summary,
  brief: 'A brief only staff read.',
  stage: 'Make',
  reviewer: 'role:worker',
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
  work: { _tag: 'Leaf' },
  phase: raised,
})

const question = Schema.decodeUnknownSync(Question)({
  key: 'question:platform',
  from: { _tag: 'Human' },
  to: { _tag: 'Human' },
  text: 'Which platform should ship first?',
  expects: { _tag: 'OneChoice', options: ['Web', 'CLI'] },
  changedIn: 3,
  state: { _tag: 'Open' },
})

const proposalOf = (key: string, value: Of<typeof ProposalValue>, changedIn: number): Of<typeof Proposal> =>
  Schema.decodeUnknownSync(Proposal)({
    key,
    subject: { _tag: 'Onboarding', value: Schema.encodeSync(ProposalValue)(value) },
    questions: [],
    basis: { _tag: 'None' },
    proposer: { _tag: 'Human' },
    retryCount: 0,
    returnedAfterMajor: { _tag: 'None' },
    phase: { _tag: 'WaitingForOwner', queuedIn: changedIn, review: { _tag: 'None' } },
    changedIn,
  })

const proposalValue = Schema.decodeUnknownSync(ProposalValue)({
  _tag: 'Direction',
  source: { _tag: 'Local' },
  name: 'Release plan',
  summary,
  brief: 'Plan releases.',
  stages: [{ name: 'Make', role: 'role:worker', brief: 'Do the work.', where: { _tag: 'Project' } }],
  relations: [],
  standards: [],
})
const proposal = proposalOf('proposal:plan', proposalValue, 4)

const roleValue = Schema.decodeUnknownSync(ProposalValue)({
  _tag: 'Role',
  change: {
    _tag: 'Added',
    name: 'Writer',
    icon: 'https://example.test/roles/writer.svg',
    summary,
    introduction: 'Write the notes.',
    duties: ['Write the notes.'],
  },
})
const roleProposal = proposalOf('proposal:writer', roleValue, 5)

const taskWait: OwnerWait = {
  subject: { _tag: 'Task', task: raisedTask }, for: 'Split', changedIn: raisedTask.changedIn,
}
const questionWait: OwnerWait = {
  subject: { _tag: 'Question', question, owner: { _tag: 'Project' } },
  for: 'Answer', changedIn: question.changedIn,
}
const proposalWait: OwnerWait = {
  subject: { _tag: 'Proposal', proposal }, for: 'Choose', changedIn: proposal.changedIn,
}
const roleWait: OwnerWait = {
  subject: { _tag: 'Proposal', proposal: roleProposal }, for: 'Choose', changedIn: roleProposal.changedIn,
}
const projectWait: OwnerWait = {
  subject: { _tag: 'Project' }, for: 'Choose', changedIn: EventNumber.make(1),
}

const card = (projectName: string, tickets: readonly string[], waits: readonly OwnerWait[]): ProjectCard => ({
  name: project(projectName),
  tickets: tickets.map(name),
  waits,
})

const renderedText = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(renderedText).join('')
  if (node !== null && typeof node === 'object') {
    const vnode = node as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function')
      return renderedText((vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props))
    return renderedText(vnode.props?.children ?? '')
  }
  return ''
}

interface Found {
  readonly type: unknown
  readonly props: Record<string, unknown>
}

const findNodes = (
  node: unknown, match: (type: unknown, props: Record<string, unknown>) => boolean,
): readonly Found[] => {
  const found: Found[] = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item)
      return
    }
    if (value === null || typeof value !== 'object') return
    const vnode = value as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function') {
      walk((vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props))
      return
    }
    const props = vnode.props ?? {}
    if (match(vnode.type, props)) found.push({ type: vnode.type, props })
    walk(toChildArray(props.children ?? []))
  }
  walk(node)
  return found
}

const anchors = (view: unknown) => findNodes(view, (type) => type === 'a')
const anchorFor = (view: unknown, projectName: string): Found | undefined =>
  anchors(view).find(({ props }) => props.href === `/open?project=${projectName}`)

const baseProps = (
  over: Partial<Parameters<typeof projectProjects>[0]> = {},
): Parameters<typeof projectProjects>[0] => ({
  folder: 'my-app',
  projects: [
    card('alpha', ['First work', 'Second work', 'Third work'], [taskWait, questionWait]),
    card('beta', [], []),
  ],
  current: project('alpha'),
  state: { _tag: 'Ready' },
  ...over,
})

test('the projects page names the folder in its heading and intro', () => {
  const view = projectProjects(baseProps())
  const heading = findNodes(view, (type) => type === 'h2')[0]!
  expect(renderedText(heading.props.children)).toBe('Projects in my-app')
  expect(heading.props.tabIndex).toBe(-1)
  expect(renderedText(view)).toContain(
    'Every project here follows the same directions, roles and staff. Open one to see its work.',
  )
  expect(findNodes(view, (type, props) => type === 'section' && props.class === 'folder')).toHaveLength(1)
})

test('a project card lists the first open ticket titles and counts the rest', () => {
  const view = projectProjects(baseProps({
    projects: [card('alpha', ['First work', 'Second work', 'Third work', 'Fourth work'], [])],
  }))
  const text = renderedText(anchorFor(view, 'alpha')!.props.children)
  expect(text).toContain('First work, Second work, and 2 more')
  expect(text).not.toContain('Third work')
  expect(text).not.toContain('Fourth work')
})

test('a project with no open tickets reads Nothing in progress', () => {
  const view = projectProjects(baseProps({ projects: [card('beta', [], [])] }))
  expect(renderedText(anchorFor(view, 'beta')!.props.children)).toContain('Nothing in progress')
})

test('a project card describes each owner wait with its kind and subject name', () => {
  const view = projectProjects(baseProps({
    projects: [
      card('alpha', [], [taskWait]),
      card('beta', [], [questionWait]),
      card('gamma', [], [proposalWait]),
      card('delta', [], [roleWait]),
      card('epsilon', [], [projectWait]),
    ],
  }))
  const text = renderedText(view)
  expect(text).toContain('guidance problem · First work')
  expect(text).toContain('question · Which platform should ship first? (one choice)')
  expect(text).toContain('proposal · Direction · Release plan')
  expect(text).toContain('proposal · Role · Writer')
  expect(text).toContain('activation · Accept and activate the onboarding drafts')
})

test('a project card truncates owner waits after the first few and counts the rest', () => {
  const view = projectProjects(baseProps({
    projects: [card('alpha', [], [taskWait, questionWait, proposalWait])],
  }))
  const text = renderedText(anchorFor(view, 'alpha')!.props.children)
  expect(text).toContain('guidance problem · First work')
  expect(text).toContain('question · Which platform should ship first? (one choice)')
  expect(text).toContain('and 1 more')
  expect(text).not.toContain('proposal · Direction · Release plan')
})

test('a project with no owner waits reads Nothing needs you', () => {
  const view = projectProjects(baseProps({ projects: [card('alpha', [], [])] }))
  expect(renderedText(anchorFor(view, 'alpha')!.props.children)).toContain('Nothing needs you')
  expect(findNodes(view, (type, props) => type === 'span' && props.class === 'ok')).toHaveLength(1)
})

test('the current project card is marked current', () => {
  const view = projectProjects(baseProps({
    current: project('alpha'),
    projects: [card('alpha', [], []), card('beta', [], [])],
  }))
  const here = anchorFor(view, 'alpha')!
  const other = anchorFor(view, 'beta')!
  expect(here.props.class).toBe('pcard here')
  expect(here.props['aria-current']).toBe('page')
  expect(here.props['aria-label']).toBe('Current project alpha')
  expect(other.props.class).toBe('pcard')
  expect(other.props['aria-current']).toBeUndefined()
  expect(other.props['aria-label']).toBe('Open project beta')
})

test('each project card links to the open route for its project', () => {
  const view = projectProjects(baseProps({
    projects: [card('alpha', [], []), card('beta', [], [])],
  }))
  expect(anchors(view).map(({ props }) => props.href)).toEqual(['/open?project=alpha', '/open?project=beta'])
})

test('the projects page shows its loading line while the folder is read', () => {
  const view = projectProjects(baseProps({ state: { _tag: 'Loading' } }))
  expect(renderedText(view)).toContain('Reading the projects in this folder…')
  expect(anchors(view)).toEqual([])
})

test('the projects page shows the unavailable words and the problem', () => {
  const view = projectProjects(baseProps({
    state: { _tag: 'Unavailable', problem: 'Permission was denied.' },
  }))
  expect(renderedText(view)).toContain('The projects in this folder could not be read. Permission was denied.')
})

test('the projects page says when the folder has no projects', () => {
  const view = projectProjects(baseProps({ projects: [], state: { _tag: 'Ready' } }))
  expect(renderedText(view)).toContain('No projects are in this folder.')
  expect(anchors(view)).toEqual([])
})
