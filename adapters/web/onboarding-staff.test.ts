import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { toChildArray, type VNode } from 'preact'
import { onboardingStaff } from './app/onboarding-staff.ts'
import { projectStaff, ReadPosition, Staff, staffCheckOrder } from '../../core/schema/project.ts'
import { create, open, withJournal } from '../../src/store/project.probe.ts'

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

// The state pills an onboarding staff view draws: their classes, visible words and hover title.
const statePills = (node: unknown): ReadonlyArray<{
  readonly classes: string
  readonly text: string
  readonly title: string
}> => {
  const found: Array<{ classes: string; text: string; title: string }> = []
  const walk = (current: unknown): void => {
    if (Array.isArray(current)) { for (const item of current) walk(item); return }
    if (current === null || typeof current !== 'object') return
    const vnode = current as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function') {
      walk((vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props))
      return
    }
    const props = vnode.props ?? {}
    const classes = typeof props.class === 'string' ? props.class
      : typeof props.className === 'string' ? props.className : ''
    if (classes.split(/\s+/).includes('staff-check')) {
      found.push({
        classes,
        text: renderedText(vnode).trim(),
        title: typeof props.title === 'string' ? props.title : '',
      })
    }
    walk(toChildArray(props.children ?? []))
  }
  walk(node)
  return found
}

test('onboarding staff pills show the derived check count, Ready when every check is recorded, and no pill when checks are empty', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: project } = yield* create(journal)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const member = projectStaff(project)[0]
    if (member === undefined) throw new Error('Expected the opening staff member')
    const total = staffCheckOrder.length
    expect(member.checks.map(({ _tag }) => _tag)).toEqual(['Started', 'Watched'])

    const partial = onboardingStaff({ project, events, staff: [member] })
    expect(statePills(partial)).toEqual([{
      classes: 'chip staff-check state partial',
      text: `2 of ${total} checks`,
      title: 'Open checks: Answered, Stopped, Metered',
    }])
    expect(renderedText(partial)).toContain(`2 of ${total} checks`)

    const readyStaff = Schema.decodeUnknownSync(Staff)({
      ...member,
      checks: [...staffCheckOrder],
    })
    const ready = onboardingStaff({ project, events, staff: [readyStaff] })
    expect(statePills(ready)).toEqual([{
      classes: 'chip staff-check state ready',
      text: 'Ready',
      title: `All ${total} checks recorded`,
    }])

    const malformed = { ...member, checks: [] } as unknown as Staff
    const broken = onboardingStaff({ project, events, staff: [malformed] })
    expect(renderedText(broken)).not.toContain(`0 of ${total}`)
    expect(statePills(broken)).toEqual([])
  })))))

test('onboarding staff cards show a Present custom instruction and None otherwise', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: project } = yield* create(journal)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const member = projectStaff(project)[0]
    if (member === undefined) throw new Error('Expected the opening staff member')
    expect(member.brief).toEqual({ _tag: 'None' })
    const noneText = renderedText(onboardingStaff({ project, events, staff: [member] }))
    expect(noneText).toContain('Custom instruction')
    expect(noneText).toContain('None')

    const withBrief = Schema.decodeUnknownSync(Staff)({
      ...member,
      brief: { _tag: 'Present', text: 'Keep the answer brief.' },
    })
    const presentText = renderedText(onboardingStaff({ project, events, staff: [withBrief] }))
    expect(presentText).toContain('Custom instruction')
    expect(presentText).toContain('Keep the answer brief.')
    expect(presentText).not.toContain('None')
  })))))
