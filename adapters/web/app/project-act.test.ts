/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test'
import {
  FilePath, Found, Goal, LineNumber, Lines, Name, Part, Partition, PartOrder, QuoteText,
  Rationale, RoleKey, TaskKey, TaskQuote, type ActTarget, type Of,
} from '../../../core/schema/project.ts'
import { dropEffectLines, splitEffectLines } from './project-act.ts'

const why = (text: string) => Rationale.make(text)

const partition = Partition.make({
  why: why('The brief names two separate chores.'),
  reviewFit: why('Each chore has its own rule to check.'),
  parts: [
    Part.make({
      task: TaskKey.make('task:draft'), name: Name.make('Draft the plan'),
      goal: Goal.make('Write the plan for the change.'), role: RoleKey.make('role:work'),
      order: PartOrder.make({ _tag: 'Independent' }), why: why('It needs no earlier part.'),
    }),
    Part.make({
      task: TaskKey.make('task:check'), name: Name.make('Check the plan'),
      goal: Goal.make('Check the plan against the guide.'), role: RoleKey.make('role:host'),
      order: PartOrder.make({
        _tag: 'Serial', after: [TaskKey.make('task:draft')], needs: 'Result',
      }),
      why: why('It reads the plan the first part writes.'),
    }),
  ],
})

describe('a split ask', () => {
  test('names every part with its own goal, role, order and why', () => {
    const lines = splitEffectLines(
      partition,
      (role) => role === 'role:host' ? 'Host' : 'Work',
      (task) => task === 'task:draft' ? 'Draft the plan' : task,
    )
    const text = lines.join('\n')

    expect(text).toContain('Why split: The brief names two separate chores.')
    expect(text).toContain('Fits the review: Each chore has its own rule to check.')
    expect(text).toContain('1. Draft the plan · Work · Independent · goal: Write the plan for the change. · why: It needs no earlier part.')
    expect(text).toContain('2. Check the plan · Host · Serial · after Draft the plan · needs Result · goal: Check the plan against the guide. · why: It reads the plan the first part writes.')
  })
})

const quote = TaskQuote.make({
  _tag: 'Quote', file: FilePath.make('src/board.ts'),
  lines: Lines.make({ first: LineNumber.make(4), last: LineNumber.make(5) }),
  text: QuoteText.make('export const done = true'),
})

describe('a drop ask', () => {
  test('names the finding and the evidence the drop rests on', () => {
    const target = {
      _tag: 'Drop', task: TaskKey.make('task:draft'), why: why('The work moved to another task.'),
      found: Found.make({ _tag: 'Partly', evidence: [quote] }),
    } satisfies Extract<Of<typeof ActTarget>, { readonly _tag: 'Drop' }>
    const text = dropEffectLines('Draft the plan', target).join('\n')

    expect(text).toContain('Drop Draft the plan: The work moved to another task.')
    expect(text).toContain('Found: Partly')
    expect(text).toContain('src/board.ts:4–5 · export const done = true')
  })

  test('says so when the drop reports no finding', () => {
    const target = {
      _tag: 'Drop', task: TaskKey.make('task:draft'), why: why('The task is no longer needed.'),
      found: { _tag: 'None' } as const,
    } satisfies Extract<Of<typeof ActTarget>, { readonly _tag: 'Drop' }>

    expect(dropEffectLines('Draft the plan', target).join('\n')).toContain('Found: no finding reported.')
  })
})
