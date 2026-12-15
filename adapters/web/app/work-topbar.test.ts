/// <reference types="bun-types" />
import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { toChildArray, type VNode } from 'preact'
import { Name, TaskKey, type Of } from '../../../core/schema/project.ts'
import { TICKET_PALETTE, ticketColour } from './ticket-colour.ts'
import { workTopbar } from './work-topbar.ts'

const key = (value: string): Of<typeof TaskKey> => Schema.decodeUnknownSync(TaskKey)(value)
const name = (value: string): Of<typeof Name> => Schema.decodeUnknownSync(Name)(value)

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

const ticketAlpha = { key: key('task:alpha'), name: name('Alpha ticket') }
const ticketBeta = { key: key('task:beta'), name: name('Beta ticket') }

const baseProps = (
  over: Partial<Parameters<typeof workTopbar>[0]> = {},
): Parameters<typeof workTopbar>[0] => ({
  folder: 'my-app',
  project: 'behaviour-tickets',
  screen: 'work',
  sidebarOpen: false,
  onToggleSidebar: () => {},
  onShowProjects: () => {},
  tickets: [ticketAlpha, ticketBeta],
  selectedTicket: null,
  onSelectTicket: () => {},
  ...over,
})

const buttons = (view: unknown) =>
  findNodes(view, (type) => type === 'button')

const buttonLabel = (found: Found): string => renderedText(found.props.children)

test('the top bar shows the folder, separator and project name after onboarding', () => {
  const view = workTopbar(baseProps())
  expect(findNodes(view, (type, props) => type === 'header' && props.class === 'lean wp-topbar')).toHaveLength(1)
  const text = renderedText(view)
  expect(text).toContain('my-app')
  expect(text).toContain('/')
  expect(text).toContain('behaviour-tickets')
})

test('the onboarding top bar reads Onboarding and shows no ticket chips', () => {
  const view = workTopbar(baseProps({ screen: 'onboarding' }))
  const text = renderedText(view)
  expect(text).toContain('Onboarding')
  expect(text).not.toContain('behaviour-tickets')
  expect(text).not.toContain('All tickets')
  expect(text).not.toContain('Alpha ticket')
  expect(findNodes(view, (_type, props) => props.id === 'tbar')).toEqual([])
  expect(findNodes(view, (_type, props) => props.class === 'tickets')).toEqual([])
})

test('the projects screen marks the folder crumb current', () => {
  const view = workTopbar(baseProps({ screen: 'projects' }))
  const crumb = findNodes(view, (type, props) => type === 'button' && props.class === 'crumb')
  expect(crumb).toHaveLength(1)
  expect(crumb[0]!.props['aria-current']).toBe('page')
})

test('the projects screen shows no project title or ticket chips', () => {
  const view = workTopbar(baseProps({ screen: 'projects' }))
  expect(findNodes(view, (type) => type === 'h1')).toEqual([])
  expect(renderedText(view)).not.toContain('behaviour-tickets')
  expect(findNodes(view, (_type, props) => props.id === 'tbar')).toEqual([])
})

test('the panel button shows the sidebar state and reports toggles', () => {
  let toggles = 0
  const closed = workTopbar(baseProps({ sidebarOpen: false, onToggleSidebar: () => { toggles += 1 } }))
  const closedButton = findNodes(closed, (type, props) => type === 'button' && props['aria-controls'] === 'prefs')[0]!
  expect(closedButton.props['aria-expanded']).toBe(false)
  expect(closedButton.props['aria-label']).toBe('Show the sidebar: finished tasks and display')
  ;(closedButton.props.onClick as () => void)()
  expect(toggles).toBe(1)
  const open = workTopbar(baseProps({ sidebarOpen: true }))
  const openButton = findNodes(open, (type, props) => type === 'button' && props['aria-controls'] === 'prefs')[0]!
  expect(openButton.props['aria-expanded']).toBe(true)
  expect(openButton.props['aria-label']).toBe('Hide the sidebar: finished tasks and display')
})

test('the folder crumb opens the projects page when clicked', () => {
  let opened = 0
  const view = workTopbar(baseProps({ onShowProjects: () => { opened += 1 } }))
  const crumb = findNodes(view, (type, props) => type === 'button' && props.class === 'crumb')[0]!
  expect(crumb.props['aria-label']).toBe('Browse the projects in my-app')
  expect(crumb.props['aria-current']).toBeUndefined()
  ;(crumb.props.onClick as () => void)()
  expect(opened).toBe(1)
})

test('each ticket chip carries its palette colour, dot and pressed state', () => {
  const view = workTopbar(baseProps({ selectedTicket: key('task:beta') }))
  const chipAlpha = buttons(view).find((found) => buttonLabel(found) === 'Alpha ticket')!
  const chipBeta = buttons(view).find((found) => buttonLabel(found) === 'Beta ticket')!
  const colour = ticketColour(key('task:alpha'))
  expect(TICKET_PALETTE).toContain(colour)
  expect(chipAlpha.props.style).toEqual({ '--tk': colour })
  expect(chipBeta.props.style).toEqual({ '--tk': ticketColour(key('task:beta')) })
  expect(chipAlpha.props['aria-pressed']).toBe(false)
  expect(chipBeta.props['aria-pressed']).toBe(true)
  expect(findNodes(view, (type, props) => type === 'i' && props['aria-hidden'] === 'true')).toHaveLength(2)
  const group = findNodes(view, (type, props) => type === 'div' && props.class === 'tickets')[0]!
  expect(group.props.role).toBe('group')
  expect(group.props['aria-label']).toBe('Show one ticket')
})

test('a ticket chip reports its key when clicked', () => {
  const chosen: Array<Of<typeof TaskKey> | null> = []
  const view = workTopbar(baseProps({ onSelectTicket: (value) => chosen.push(value) }))
  const chip = buttons(view).find((found) => buttonLabel(found) === 'Alpha ticket')!
  ;(chip.props.onClick as () => void)()
  expect(chosen).toEqual([key('task:alpha')])
})

test('clicking the selected ticket clears the ticket filter', () => {
  const chosen: Array<Of<typeof TaskKey> | null> = []
  const view = workTopbar(baseProps({
    selectedTicket: key('task:alpha'), onSelectTicket: (value) => chosen.push(value),
  }))
  const chip = buttons(view).find((found) => buttonLabel(found) === 'Alpha ticket')!
  ;(chip.props.onClick as () => void)()
  expect(chosen).toEqual([null])
})

test('All tickets is pressed when nothing is selected and clears the filter when clicked', () => {
  const chosen: Array<Of<typeof TaskKey> | null> = []
  const view = workTopbar(baseProps({
    selectedTicket: key('task:alpha'), onSelectTicket: (value) => chosen.push(value),
  }))
  const all = buttons(view).find((found) => buttonLabel(found) === 'All tickets')!
  expect(all.props['aria-pressed']).toBe(false)
  ;(all.props.onClick as () => void)()
  expect(chosen).toEqual([null])
  const none = workTopbar(baseProps({ selectedTicket: null }))
  const pressed = buttons(none).find((found) => buttonLabel(found) === 'All tickets')!
  expect(pressed.props['aria-pressed']).toBe(true)
})
