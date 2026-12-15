import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { dirname } from 'node:path'
import { chromium } from 'playwright'
import { type VNode } from 'preact'
import { readProjectWithHistory, observeSession, startChild } from '../../core/actions/staff-session.ts'
import { recordTaskCommands } from '../../core/actions/task.ts'
import { open, ownerInput, session, staffInput, startTestServer, withJournal } from '../../src/store/project.probe.ts'
import { settingsValue } from '../../src/store/proposal.probe.ts'
import { promptDirection, reportReview, resultInput, taskKey, toWorking } from '../../src/store/task.probe.ts'
import { Rationale, ReadPosition } from '../../core/schema/project.ts'
import { projectTaskWords } from '../words/project.ts'
import { waitsView } from './app/project-waits.ts'
import { dropRequiresFinding, taskNextWords, taskObservation, taskPanel } from './app/task.ts'

test('a Working stop request does not ask for the finding', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const task = working.state.tasks.get(taskKey)!
    expect(dropRequiresFinding(working.state, task)).toBe(false)
  })))),
)

// The text a VNode tree renders, including function components.
const renderedText = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(renderedText).join('')
  if (node !== null && typeof node === 'object') {
    const vnode = node as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function')
      return renderedText((vnode.type as (props: Record<string, unknown>) => unknown)(vnode.props))
    return renderedText(vnode.props?.children ?? '')
  }
  return ''
}
const renderedTags = (node: unknown, tags: string[] = []): string[] => {
  if (Array.isArray(node)) {
    for (const child of node) renderedTags(child, tags)
  } else if (node !== null && typeof node === 'object') {
    const vnode = node as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function')
      renderedTags((vnode.type as (props: Record<string, unknown>) => unknown)(vnode.props), tags)
    else {
      if (typeof vnode.type === 'string') tags.push(vnode.type)
      renderedTags(vnode.props?.children ?? '', tags)
    }
  }
  return tags
}

test('an owner-sent unsettled drop reports what was found and shows its reason on the waits page', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const requested = (yield* ownerInput(journal, {
      read: working.state.read, line: 'Task', key: taskKey, move: 'drop',
      input: { why: Rationale.make('The owner stopped it.'), found: { _tag: 'None' } },
    })).state
    const dropped = (yield* observeSession(journal, requested, session.key, 'Ended')).state
    const task = dropped.tasks.get(taskKey)!
    expect(taskNextWords(dropped, task)).toBe('you report what was found')
    const { history } = yield* readProjectWithHistory(journal)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const waits = waitsView({
      project: dropped,
      history,
      events,
      openDirection: () => {}, go: () => {},
    })
    expect(renderedText(waits)).toContain(
      'Attempt 1 has no reported result; its sender reports what it found to settle the drop.')
  })))),
)

// M1's one derivation on the page: a Sent task whose earlier attempt is settled by its
// carried result is not announced for observation again. The CLI words use the same
// attemptToObserve answer.
test('a settled Sent attempt is not announced on the page or in the words', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal, promptDirection, settingsValue(0))).state
    const reported = (yield* staffInput(journal, resultInput(working.read))).state
    const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
    const assigned = (yield* startChild(journal, ready, taskKey, session, 'Review')).state
    const raised = (yield* reportReview(journal, assigned, 'Breaks')).state
    const assessed = (yield* staffInput(journal, { line: 'Task', key: taskKey, read: raised.read, move: 'assess',
      input: { missed: 'MovingArtifact', why: 'The artifact changed after the attempt.' } })).state
    const retried = (yield* staffInput(journal, { line: 'Task', key: taskKey, read: assessed.read, move: 'tryAgain', input: {} })).state
    const task = retried.tasks.get(taskKey)!
    const observation = taskObservation(retried, task)
    expect(observation.ownNotice).toBeUndefined()
    expect(observation.inherited).toBeUndefined()
    expect(observation.waits).toEqual([])
    const words = projectTaskWords(retried, task)
    expect(words).not.toContain('Observe what attempt')
    expect(words).toContain('Previous result: Result')
  })))),
)

test('a raised task is shown read-only with tell-the-host wording and no owner controls', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal, promptDirection, settingsValue(0))).state
    const reported = (yield* staffInput(journal, resultInput(working.read))).state
    const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
    const assigned = (yield* startChild(journal, ready, taskKey, session, 'Review')).state
    const raised = (yield* reportReview(journal, assigned, 'Breaks')).state
    const task = raised.tasks.get(taskKey)!
    const { history } = yield* readProjectWithHistory(journal)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const panel = taskPanel({ task, project: raised, history, events, embedded: false })
    const text = renderedText(panel)
    expect(text).toContain('Raised')
    expect(text).toContain('Tell the host what you decide about this raise')
    expect(text).not.toContain('Why accept the finished result?')
    expect(text).not.toContain('Why drop this task?')
    expect(text).not.toContain('Tokens to add')
    expect(text).not.toContain('Minutes to add')
    const tags = renderedTags(panel)
    for (const control of ['form', 'input', 'select', 'textarea', 'button'])
      expect(tags).not.toContain(control)
  })))),
)

test('the task page shows its stage, worker and chosen reviewer', () =>
  withJournal(async (path) => {
    const dir = dirname(dirname(path))
    expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
    const working = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      return (yield* toWorking(journal)).state
    })))
    const task = working.tasks.get(taskKey)!
    const server = await startTestServer(path, {}, 0)
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage()
      await page.goto(new URL('#board', server.url).href)
      await page.waitForFunction((read) => Number(document.querySelector('[data-read]')?.getAttribute('data-read') ?? 0) >= read, Number(working.read))
      const card = page.getByRole('article', { name: 'First work', exact: true })
      await card.locator('.task-open').click()
      const forLine = await card.locator('p.for').innerText()
      expect(forLine).toContain(`stage ${task.stage}`)
      expect(forLine).toContain('for host')
      expect(forLine).toContain('reviewer pipeline')
      await card.getByText('Task brief', { exact: true }).click()
      const stages = card.getByRole('list', { name: 'Direction stages' })
      await stages.waitFor()
      const stagesText = await stages.innerText()
      expect(stagesText).toContain(task.stage)
      expect(stagesText).not.toContain('reviewer')
    } finally {
      await browser.close()
      server.stop()
    }
  }), 30_000)
