import { describe, expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import { type VNode } from 'preact'
import { observeSession } from '../../core/actions/staff-session.ts'
import { open, ownerInput, session, withJournal } from '../../src/store/project.probe.ts'
import { taskKey, toWorking } from '../../src/store/task.probe.ts'
import { Rationale, refuse } from '../../core/schema/project.ts'
import { WaitsView } from './app/project-waits.ts'
import { dropFindingFromForm, dropRequiresFinding, taskNextWords } from './app/task.ts'

describe('drop finding form', () => {
  test('refuses a decimal line number beyond the shared safe-integer schema', () => {
    const parsed = dropFindingFromForm('NotStarted', 'src/main.ts', '9007199254740992', '9007199254740992', 'not present')

    expect(Result.isFailure(parsed)).toBe(true)
    if (Result.isFailure(parsed)) expect(parsed.failure).toMatchObject({ _tag: 'Refusal', code: 'InvalidInput' })
  })

  test('accepts a valid checked line range and refuses a reversed range', () => {
    const valid = dropFindingFromForm('Partly', 'src/main.ts', '1', '2', 'some work remains')
    const reversed = dropFindingFromForm('Partly', 'src/main.ts', '2', '1', 'some work remains')

    expect(Result.isSuccess(valid)).toBe(true)
    expect(Result.isFailure(reversed)).toBe(true)
  })
})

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
    const waits = WaitsView({
      project: dropped, history: new Map(), events: [],
      submit: () => Promise.resolve(Result.fail(refuse('InvalidInput', Rationale.make('unused')))),
      markerFiles: () => Promise.reject(new Error('unused')),
      openTerminal: () => {}, openDirection: () => {}, go: () => {},
    })
    expect(renderedText(waits)).toContain(
      'Attempt 1 has no reported result; its sender reports what it found to settle the drop.')
  })))),
)
