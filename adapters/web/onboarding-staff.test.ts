import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { toChildArray, type VNode } from 'preact'
import { onboardingStaff } from './app/onboarding-staff.ts'
import { recordStaffCheck } from '../../core/actions/staff-session.ts'
import { projectStaff, ReadPosition, Staff, staffCheckOrder, staffedIn } from '../../core/schema/project.ts'
import { staffInstructionLabel, staffInstructionWords } from '../words/project.ts'
import { create, open, session, startSession, withJournal } from '../../src/store/project.probe.ts'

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

// One labelled .sf field's visible text on a staff card, or undefined when absent.
const fieldText = (node: unknown, label: string): string | undefined => {
  let found: string | undefined
  const walk = (current: unknown): void => {
    if (found !== undefined) return
    if (Array.isArray(current)) { for (const item of current) walk(item); return }
    if (current === null || typeof current !== 'object') return
    const vnode = current as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function') {
      walk((vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props))
      return
    }
    const props = vnode.props ?? {}
    const classes = typeof props.class === 'string' ? props.class : ''
    if (classes.split(/\s+/).includes('sf')) {
      const children = toChildArray(props.children ?? [])
      if (renderedText(children[0]).trim() === label) {
        found = renderedText(children.slice(1)).trim()
        return
      }
    }
    walk(toChildArray(props.children ?? []))
  }
  walk(node)
  return found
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
      classes: 'chip staff-check staff-check-state partial',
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
      classes: 'chip staff-check staff-check-state ready',
      text: 'Ready',
      title: `All ${total} checks recorded`,
    }])

    const malformed = { ...member, checks: [] } as unknown as Staff
    const broken = onboardingStaff({ project, events, staff: [malformed] })
    expect(renderedText(broken)).not.toContain(`0 of ${total}`)
    expect(statePills(broken)).toEqual([])
  })))))

test('an onboarding staff pill updates when a live Session check event is recorded', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startSession(journal, opened.state, {
      key: session.key, staff: session.staff, address: session.address, staffedIn: staffedIn(opened.state),
    })
    const total = staffCheckOrder.length
    const openingOf = (project: typeof live.state) => {
      const member = projectStaff(project)[0]
      if (member === undefined) throw new Error('Expected the opening staff member')
      return member
    }
    let project = live.state
    const initial = onboardingStaff({
      project, events: yield* journal.eventsAfter(ReadPosition.make(0)), staff: [openingOf(project)],
    })
    expect(statePills(initial).map(({ text }) => text)).toEqual([`2 of ${total} checks`])

    const answered = yield* recordStaffCheck(journal, project, session.key, { _tag: 'Answered' })
    if (answered === null) throw new Error('Expected a new staff check fact')
    project = answered.state
    const partial = onboardingStaff({
      project, events: yield* journal.eventsAfter(ReadPosition.make(0)), staff: [openingOf(project)],
    })
    expect(statePills(partial)).toEqual([{
      classes: 'chip staff-check staff-check-state partial',
      text: `3 of ${total} checks`,
      title: 'Open checks: Stopped, Metered',
    }])

    for (const tag of ['Stopped', 'Metered'] as const) {
      const checked = yield* recordStaffCheck(journal, project, session.key, { _tag: tag })
      if (checked === null) throw new Error('Expected a new staff check fact')
      project = checked.state
    }
    const ready = onboardingStaff({
      project, events: yield* journal.eventsAfter(ReadPosition.make(0)), staff: [openingOf(project)],
    })
    expect(statePills(ready)).toEqual([{
      classes: 'chip staff-check staff-check-state ready',
      text: 'Ready',
      title: `All ${total} checks recorded`,
    }])
  })))))

test('onboarding staff cards show a Present custom instruction and None otherwise', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: project } = yield* create(journal)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const member = projectStaff(project)[0]
    if (member === undefined) throw new Error('Expected the opening staff member')
    expect(member.brief).toEqual({ _tag: 'None' })
    const noneWords = staffInstructionWords(member)
    expect(noneWords).toBe('None')
    const noneView = onboardingStaff({ project, events, staff: [member] })
    expect(fieldText(noneView, staffInstructionLabel)).toBe(noneWords)
    expect(renderedText(noneView)).toContain(`${staffInstructionLabel}: keep each answer under 200 lines.`)

    const withBrief = Schema.decodeUnknownSync(Staff)({
      ...member,
      brief: { _tag: 'Present', text: 'Keep the answer brief.' },
    })
    const presentWords = staffInstructionWords(withBrief)
    expect(presentWords).toBe('Keep the answer brief.')
    const presentView = onboardingStaff({ project, events, staff: [withBrief] })
    expect(fieldText(presentView, staffInstructionLabel)).toBe(presentWords)
    expect(renderedText(presentView)).not.toContain(noneWords)
  })))))
