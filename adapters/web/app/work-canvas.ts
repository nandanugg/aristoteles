// The live workflow canvas (WP2b): the onboarding drawing with its roles and relations, plus
// the tasks currently on roles, queued along relation lines and stacked at role cards. The
// canvas is a view over the fold and shared guidance: placement comes from workPlacement, the
// drawing geometry from onboarding-workflow, ticket colours from the root TaskKey and every
// shown word from adapters/words. Zoom, pan and ticket filtering are browser state only.
import { html } from 'htm/preact'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { History } from '../../../core/state/history.ts'
import {
  Name, acceptedDirections, projectStaff, responsibilityOf, roleOf, runRoot, staffModelForRole,
  staffOf, taskRole,
  type Direction, type Of, type Project, type Role, type RoleKey, type Staff, type StoredEvent,
  type Summary, type Task, type TaskKey,
} from '../../../core/schema/project.ts'
import { raisedWaiter } from '../../../core/derived/project/raises.ts'
import {
  filterPlacement, raisedPhase, workPlacement, type WorkLine,
} from '../../../core/derived/project/work-layout.ts'
import {
  CARD_H, CARD_W, fmt, initials, withWorkflowGeometry,
} from './onboarding-workflow.ts'
import { ticketColour } from './ticket-colour.ts'
import {
  taskStateWords, workCanvasDiagramLabel, workCanvasFitLabel, workCanvasFitText,
  workCanvasLineQueuedWords, workCanvasNeedsStaffWords, workCanvasQueuedMoreWords,
  workCanvasQueuedStackAriaWords, workCanvasRaisedStateWords, workCanvasRelationAriaWords,
  workCanvasRelationTipTitleWords, workCanvasRemovedRoleWords, workCanvasRoleAriaWords,
  workCanvasRoleFallbackSummary, workCanvasRoleHereWords, workCanvasRoleTipTitleWords,
  workCanvasStackTipItemWords, workCanvasStackTipTitleWords, workCanvasStaffLabelWords,
  workCanvasTaskAriaWords, workCanvasTaskTipMetaWords, workCanvasTaskTipTitleWords,
  workCanvasTruncateWords, workCanvasWaitingStackAriaWords, workCanvasWaitingStackWords,
  workCanvasWaitsForWords, workCanvasWorkingStackAriaWords, workCanvasWorkingStackWords,
  workCanvasZoomGroupLabel, workCanvasZoomInLabel, workCanvasZoomInText, workCanvasZoomOutLabel,
  workCanvasZoomOutText, recheckingWords,
} from '../../words/project.ts'

const TASK_W = CARD_W - 20
const TASK_H = 62
const ROLE_TASK_OFFSET_Y = 40
const ROLE_WAIT_STACK_H = 34
const MIN_VIEW_WIDTH = 300
const MAX_ZOOM_OUT = 1.6
const QUEUE_EDGE_GAP = 15
const QUEUE_STEP_GAP = 10
const QUEUE_LABEL_GAP = 16
const DRAG_THRESHOLD = 5
const TIP_EDGE = 8
const TIP_GAP_X = 14
const TIP_GAP_Y = 18
const TIP_GAP_ABOVE = 14

// One callback into the onboarding drawing's geometry. The geometry carries each relation's
// direction, stages and both role keys so local work lines match the drawn relation exactly.
const layoutOf = (
  directions: readonly Direction[],
  seated: readonly {
    readonly role: Role
    readonly summary: Summary
    readonly fixed: boolean
  }[],
  staff: readonly Staff[],
) => withWorkflowGeometry(directions, seated, staff, (cards, geometryRelations, viewBox) => ({
  cards,
  relations: geometryRelations.flatMap((relation) => {
    const from = cards[relation.fromCard]
    const to = cards[relation.toCard]
    if (from === undefined || to === undefined) return []
    return [{
      ...relation,
      fromRole: from.role.key,
      toRole: to.role.key,
    }]
  }),
  viewBox,
}))

// ---- view box math
const parseViewBox = (viewBox: string) => {
  const parts = viewBox.trim().split(/\s+/u).map(Number)
  const [x, y, width, height] = parts
  if (x === undefined || y === undefined || width === undefined || height === undefined ||
      ![x, y, width, height].every(Number.isFinite))
    return { x: 0, y: 0, width: 1, height: 1 }
  return { x, y, width: Math.max(1, width), height: Math.max(1, height) }
}

const viewBoxString = (
  box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
): string => `${fmt(box.x)} ${fmt(box.y)} ${fmt(box.width)} ${fmt(box.height)}`

const fitViewBox = (
  base: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
) => ({ x: base.x, y: base.y, width: base.width, height: base.height })

const viewScale = (
  box: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
): number => {
  const sx = viewport.width > 0 ? viewport.width / Math.max(box.width, 1e-9) : 1
  const sy = viewport.height > 0 ? viewport.height / Math.max(box.height, 1e-9) : 1
  return Math.max(1e-9, Math.min(sx, sy))
}

const clientToViewBoxPoint = (
  box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  viewport: { readonly left: number; readonly top: number; readonly width: number; readonly height: number },
  point: { readonly x: number; readonly y: number },
) => {
  const scale = viewScale(box, viewport)
  const offsetX = viewport.left + (viewport.width - box.width * scale) / 2
  const offsetY = viewport.top + (viewport.height - box.height * scale) / 2
  return {
    x: box.x + (point.x - offsetX) / scale,
    y: box.y + (point.y - offsetY) / scale,
  }
}

const zoomViewBox = (
  box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  base: { readonly width: number },
  factor: number,
  point: { readonly x: number; readonly y: number },
  viewport: { readonly left: number; readonly top: number; readonly width: number; readonly height: number },
) => {
  const nextWidth = Math.min(
    base.width * MAX_ZOOM_OUT,
    Math.max(Math.min(MIN_VIEW_WIDTH, base.width), box.width * factor),
  )
  const scale = nextWidth / box.width
  const focus = clientToViewBoxPoint(box, viewport, point)
  return {
    x: focus.x - (focus.x - box.x) * scale,
    y: focus.y - (focus.y - box.y) * scale,
    width: nextWidth,
    height: box.height * scale,
  }
}

const panViewBox = (
  box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  dx: number, dy: number,
) => ({ x: box.x + dx, y: box.y + dy, width: box.width, height: box.height })

const panByClientDelta = (
  box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  viewport: { readonly left: number; readonly top: number; readonly width: number; readonly height: number },
  dx: number, dy: number,
) => {
  const scale = viewScale(box, viewport)
  return panViewBox(box, -dx / scale, -dy / scale)
}

// ---- placement over workPlacement
const matchWorkLine = (
  line: WorkLine,
  relations: readonly ReturnType<typeof layoutOf>['relations'][number][],
) => relations.find((relation) =>
  relation.direction === line.direction &&
  relation.name === String(line.relation) &&
  relation.kind === line.kind &&
  relation.from === line.from &&
  relation.to === line.to &&
  relation.fromRole === line.fromRole &&
  relation.toRole === line.toRole)

const placeLineQueue = (
  tasks: readonly Task[],
  from: { readonly x: number; readonly y: number },
  to: { readonly x: number; readonly y: number },
  pill?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
) => {
  if (tasks.length === 0) return { cards: [], stack: null }
  const dx = to.x - from.x
  const dy = to.y - from.y
  const length = Math.hypot(dx, dy)
  const ux = length > 1e-9 ? dx / length : 1
  const uy = length > 1e-9 ? dy / length : 0
  const half = Math.min(
    Math.abs(ux) > 1e-6 ? (TASK_W / 2) / Math.abs(ux) : Number.POSITIVE_INFINITY,
    Math.abs(uy) > 1e-6 ? (TASK_H / 2) / Math.abs(uy) : Number.POSITIVE_INFINITY,
  )
  const safeHalf = Number.isFinite(half) ? half : TASK_W / 2
  const step = 2 * safeHalf + QUEUE_STEP_GAP
  const pillHalf = pill === undefined ? 0
    : Math.abs(ux) * pill.width / 2 + Math.abs(uy) * pill.height / 2
  const reserve = pill === undefined ? 0 : 2 * pillHalf + QUEUE_LABEL_GAP
  const usable = length - QUEUE_EDGE_GAP - reserve
  const capacity = Math.max(1, Math.floor((usable + QUEUE_STEP_GAP) / step))
  const at = (index: number) => {
    const distance = QUEUE_EDGE_GAP + safeHalf + index * step
    return {
      x: to.x - ux * distance - TASK_W / 2,
      y: to.y - uy * distance - TASK_H / 2,
    }
  }
  if (tasks.length <= capacity) return {
    cards: tasks.map((task, index) => ({ task, ...at(index) })),
    stack: null,
  }
  const full = Math.max(0, capacity - 1)
  return {
    cards: tasks.slice(0, full).map((task, index) => ({ task, ...at(index) })),
    stack: {
      tasks: tasks.slice(full),
      ...at(full),
    },
  }
}

const parseLinePath = (path: string) => {
  const match = /^M\s+(-?[\d.eE+]+)\s+(-?[\d.eE+]+)\s+L\s+(-?[\d.eE+]+)\s+(-?[\d.eE+]+)$/u.exec(path.trim())
  if (match === null) return null
  const parts = match.slice(1).map(Number)
  const [x1, y1, x2, y2] = parts
  if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined ||
      ![x1, y1, x2, y2].every(Number.isFinite)) return null
  return { from: { x: x1, y: y1 }, to: { x: x2, y: y2 } }
}

const relationSegment = (
  relation: ReturnType<typeof layoutOf>['relations'][number],
  cards: ReturnType<typeof layoutOf>['cards'],
) => {
  if (relation.fromCard !== relation.toCard) {
    const parsed = parseLinePath(relation.path)
    if (parsed !== null) return parsed
  }
  const fromCard = cards[relation.fromCard]
  const toCard = cards[relation.toCard]
  if (fromCard === undefined || toCard === undefined) return null
  if (relation.fromCard === relation.toCard) return {
    from: { x: fromCard.x + CARD_W + 260, y: fromCard.cy },
    to: { x: fromCard.x + CARD_W + 16, y: fromCard.cy },
  }
  return { from: { x: fromCard.cx, y: fromCard.cy }, to: { x: toCard.cx, y: toCard.cy } }
}

// ---- task card facts
const isBusyTask = (task: Task): boolean =>
  task.phase._tag === 'Working' || task.phase._tag === 'Reviewing'

// The one call site for the P29 card label; moving its wording into adapters/words swaps here.
const recheckingCardLabel = (project: Project, task: Task): string | undefined =>
  recheckingWords(project, task)

const raisedWaitLabel = (project: Project, task: Task): string | undefined => {
  if (raisedPhase(task) === undefined) return undefined
  const waiter = raisedWaiter(project, task)
  if (waiter === null) return undefined
  return workCanvasWaitsForWords(
    waiter._tag === 'Human' ? null : String(roleOf(project.roles, waiter.key)?.name ?? waiter.key),
  )
}

const taskDisplayState = (task: Task): string => {
  const state = taskStateWords(task.phase)
  return raisedPhase(task) === undefined ? state : workCanvasRaisedStateWords(state)
}

type HitTip =
  | Readonly<{ readonly _tag: 'role'; readonly roleKey: Of<typeof RoleKey> }>
  | Readonly<{ readonly _tag: 'relation'; readonly key: Of<typeof Name> }>
  | Readonly<{ readonly _tag: 'task'; readonly task: Task }>
  | Readonly<{ readonly _tag: 'stack'; readonly stackKind: 'working' | 'waiting' | 'queued'; readonly tasks: readonly Task[] }>

type Hit = Readonly<{
  readonly tip: HitTip
  readonly action: (() => void) | null
}>

const emptyHits = (): Map<string, Hit> => new Map()

export interface WorkCanvasProps {
  readonly project: Project
  readonly history: History
  readonly events: readonly StoredEvent[]
  readonly ticketFilter: Of<typeof TaskKey> | null
  readonly openTask: (key: Of<typeof TaskKey>) => void
  readonly openStack: (keys: readonly Of<typeof TaskKey>[]) => void
}

function WorkCanvasView(props: WorkCanvasProps): ReturnType<typeof html> {
  const { project, history, ticketFilter, openTask, openStack } = props
  const uid = `wc-${String(useId()).replace(/[^a-zA-Z0-9_-]/g, '')}`

  const directions = acceptedDirections(project, history.guidance).map(({ value }) => value)
  const hostKey = project.roles.host.key
  const pipelineKey = project.roles.pipeline.key
  const allStaff = projectStaff(project, history.guidance)
  const placement = workPlacement(project, history.guidance)
  const placed = filterPlacement(project, placement, ticketFilter)
  const rolePlacementByKey = new Map(placed.roles.map((entry) => [String(entry.role.key), entry]))
  const seated = placed.roles.map(({ _tag, role }) => ({
    role,
    summary: responsibilityOf(project, role.key, history.guidance)?.value.summary ?? workCanvasRoleFallbackSummary(),
    fixed: _tag === 'Active' && (role.key === hostKey || role.key === pipelineKey),
  }))
  const { cards, relations, viewBox: viewBoxText } = layoutOf(directions, seated, allStaff)
  const baseBox = parseViewBox(viewBoxText)
  const baseKey = viewBoxString(baseBox)

  const [box, setBox] = useState(() => fitViewBox(baseBox))
  const [openTipId, setOpenTipId] = useState<string | null>(null)
  const [pinnedTipId, setPinnedTipId] = useState<string | null>(null)
  const [point, setPoint] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [tipSize, setTipSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 })
  const [panning, setPanning] = useState(false)
  const svgRef = useRef<SVGSVGElement>(null)
  const tipRef = useRef<HTMLDivElement>(null)
  const boxRef = useRef(box)
  const baseBoxRef = useRef(baseBox)
  const baseKeyRef = useRef(baseKey)
  const openTipIdRef = useRef<string | null>(null)
  const pinnedTipIdRef = useRef<string | null>(null)
  const suppressClickRef = useRef(false)
  const suppressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastPointerTypeRef = useRef('mouse')
  const pointersRef = useRef(new Map<number, {
    readonly id: number
    x: number
    y: number
    readonly pointerType: string
    readonly targetId: string | null
  }>())
  const gestureRef = useRef<
    | {
      readonly kind: 'pan'
      readonly pointerId: number
      readonly pointerType: string
      readonly targetId: string | null
      readonly startX: number
      readonly startY: number
      readonly startBox: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
      readonly viewport: { readonly left: number; readonly top: number; readonly width: number; readonly height: number }
      moved: boolean
    }
    | {
      readonly kind: 'pinch'
      readonly startBox: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
      readonly viewport: { readonly left: number; readonly top: number; readonly width: number; readonly height: number }
      readonly startDistance: number
      readonly startMid: { readonly x: number; readonly y: number }
      moved: boolean
    }
  >(null)
  const hitsRef = useRef(emptyHits())

  boxRef.current = box
  baseBoxRef.current = baseBox
  openTipIdRef.current = openTipId
  pinnedTipIdRef.current = pinnedTipId

  const suppressNextClick = () => {
    suppressClickRef.current = true
    if (suppressTimerRef.current !== null) clearTimeout(suppressTimerRef.current)
    suppressTimerRef.current = setTimeout(() => {
      suppressClickRef.current = false
      suppressTimerRef.current = null
    }, 0)
  }

  useEffect(() => {
    if (baseKeyRef.current === baseKey) return
    baseKeyRef.current = baseKey
    setBox(fitViewBox(baseBox))
  }, [baseKey, baseBox])

  useEffect(() => () => {
    if (suppressTimerRef.current !== null) clearTimeout(suppressTimerRef.current)
  }, [])

  const roleStaff = new Map<string, { readonly model: string | undefined; readonly label: string }>()
  for (const card of cards) {
    const staff = staffOf(project, card.role.key, history.guidance)
    const subagent = staff !== undefined && staff.subagents._tag === 'Present' &&
      staff.subagents.roles.includes(card.role.key)
    const model = staff === undefined ? undefined : String(staffModelForRole(staff, card.role.key))
    roleStaff.set(String(card.role.key), {
      model,
      label: model === undefined ? workCanvasNeedsStaffWords : workCanvasStaffLabelWords(model, subagent),
    })
  }

  // workPlacement already stacked any task whose line no accepted direction draws, so each
  // queue here matches one drawn relation; an unmatched queue is skipped rather than re-placed.
  const queueViews = placed.lineQueues.flatMap((queue) => {
    const relation = matchWorkLine(queue.line, relations)
    if (relation === undefined) return []
    const segment = relationSegment(relation, cards)
    if (segment === null) return []
    return [{
      relation,
      tasks: queue.tasks,
      placement: placeLineQueue(queue.tasks, segment.from, segment.to, relation.pill),
    }]
  })
  const queueByRelation = new Map(queueViews.map((entry) => [entry.relation.key, entry]))

  const busyRoleKeys = new Set<string>()
  for (const role of placed.roles)
    if (role.active.some(isBusyTask)) busyRoleKeys.add(String(role.role.key))

  const roleTasksFor = new Map<string, Task[]>()
  for (const role of placed.roles)
    roleTasksFor.set(String(role.role.key), [...role.active, ...role.stacked])
  for (const queue of queueViews) {
    const list = roleTasksFor.get(String(queue.relation.toRole))
    if (list !== undefined) list.push(...queue.tasks)
  }

  const hits = emptyHits()
  hitsRef.current = hits
  const registerHit = (id: string, tip: HitTip, action: (() => void) | null) => {
    hits.set(id, { tip, action })
  }

  for (const relation of relations) {
    registerHit(`relation:${relation.key}`, { _tag: 'relation', key: Name.make(relation.key) }, null)
  }
  for (const card of cards) {
    const roleKey = String(card.role.key)
    const roleTasks = roleTasksFor.get(roleKey) ?? []
    registerHit(`role:${roleKey}`, { _tag: 'role', roleKey: card.role.key },
      roleTasks.length > 0 ? () => openStack(roleTasks.map((task) => task.key)) : null)
  }

  const hideTip = () => {
    setPinnedTipId(null)
    setOpenTipId(null)
  }
  const leaveTip = () => {
    setOpenTipId(pinnedTipIdRef.current)
  }
  const hoverTip = (id: string, x: number, y: number) => {
    setOpenTipId(id)
    setPoint({ x, y })
  }
  const focusTip = (id: string, event: FocusEvent) => {
    const target = event.currentTarget as Element | null
    if (target !== null && typeof target.getBoundingClientRect === 'function') {
      const bounds = target.getBoundingClientRect()
      setOpenTipId(id)
      setPoint({ x: bounds.left + bounds.width / 2, y: bounds.top })
    } else {
      setOpenTipId(id)
    }
  }
  const tapTip = (id: string | null, x: number, y: number) => {
    if (id === null) {
      hideTip()
      return
    }
    if (pinnedTipIdRef.current === id) {
      const hit = hitsRef.current.get(id)
      if (hit !== undefined && hit.action !== null) {
        hideTip()
        hit.action()
        return
      }
      setOpenTipId(id)
      setPinnedTipId(id)
      setPoint({ x, y })
      return
    }
    setPinnedTipId(id)
    setOpenTipId(id)
    setPoint({ x, y })
  }
  const activateNode = (id: string, x: number, y: number) => {
    const hit = hitsRef.current.get(id)
    if (hit === undefined) return
    if (hit.action !== null) {
      hideTip()
      hit.action()
      return
    }
    setPinnedTipId(id)
    setOpenTipId(id)
    setPoint({ x, y })
  }
  const nodeClick = (id: string, event: MouseEvent) => {
    if (suppressClickRef.current || lastPointerTypeRef.current === 'touch') return
    activateNode(id, event.clientX, event.clientY)
  }
  const pinAtElement = (id: string, target: Element | null) => {
    if (target !== null && typeof target.getBoundingClientRect === 'function') {
      const bounds = target.getBoundingClientRect()
      setPoint({ x: bounds.left + bounds.width / 2, y: bounds.top })
    }
    setPinnedTipId(id)
    setOpenTipId(id)
  }
  const nodeKey = (id: string, event: KeyboardEvent) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    event.stopPropagation()
    const hit = hitsRef.current.get(id)
    if (hit === undefined) return
    if (hit.action !== null) {
      hideTip()
      hit.action()
      return
    }
    pinAtElement(id, event.currentTarget as Element | null)
  }
  const nodeHandlers = (id: string) => ({
    onPointerEnter: (event: PointerEvent) => {
      if (event.pointerType === 'mouse' && gestureRef.current?.moved !== true)
        hoverTip(id, event.clientX, event.clientY)
    },
    onPointerMove: (event: PointerEvent) => {
      if (event.pointerType === 'mouse' && gestureRef.current?.moved !== true)
        hoverTip(id, event.clientX, event.clientY)
    },
    onPointerLeave: (event: PointerEvent) => {
      if (event.pointerType === 'mouse') leaveTip()
    },
    onFocus: (event: FocusEvent) => focusTip(id, event),
    onBlur: () => leaveTip(),
    onClick: (event: MouseEvent) => nodeClick(id, event),
    onKeyDown: (event: KeyboardEvent) => nodeKey(id, event),
  })

  const zoomAtPoint = (factor: number, clientX: number, clientY: number) => {
    const svg = svgRef.current
    if (svg === null) return
    const rect = svg.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const viewport = { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
    setBox((current) => zoomViewBox(current, baseBoxRef.current, factor, { x: clientX, y: clientY }, viewport))
    hideTip()
  }
  const zoomAtCenter = (factor: number) => {
    const svg = svgRef.current
    if (svg === null) return
    const rect = svg.getBoundingClientRect()
    zoomAtPoint(factor, rect.left + rect.width / 2, rect.top + rect.height / 2)
  }

  useEffect(() => {
    const svg = svgRef.current
    if (svg === null) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      if (event.deltaY === 0) return
      const rect = svg.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const factor = event.deltaY > 0 ? 1.12 : 1 / 1.12
      const viewport = { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
      setBox((current) => zoomViewBox(current, baseBoxRef.current, factor, { x: event.clientX, y: event.clientY }, viewport))
      hideTip()
    }
    svg.addEventListener('wheel', onWheel, { passive: false })
    return () => svg.removeEventListener('wheel', onWheel)
  }, [])

  const onPointerDown = (event: PointerEvent) => {
    const svg = svgRef.current
    if (svg === null) return
    const pointerType = event.pointerType === '' ? 'mouse' : event.pointerType
    if (pointerType === 'mouse' && event.button !== 0) return
    if (pointerType === 'touch' && event.cancelable) event.preventDefault()
    lastPointerTypeRef.current = pointerType
    suppressClickRef.current = false
    const targetElement = event.target instanceof Element ? event.target.closest('[data-tip]') : null
    const targetId = targetElement?.getAttribute('data-tip') ?? null
    pointersRef.current.set(event.pointerId, {
      id: event.pointerId, x: event.clientX, y: event.clientY, pointerType, targetId,
    })
    try { svg.setPointerCapture(event.pointerId) } catch { /* synthetic or older pointer capture */ }
    const rect = svg.getBoundingClientRect()
    const viewport = { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
    if (pointersRef.current.size === 1) {
      gestureRef.current = {
        kind: 'pan', pointerId: event.pointerId, pointerType, targetId,
        startX: event.clientX, startY: event.clientY, startBox: boxRef.current, viewport, moved: false,
      }
      return
    }
    if (pointersRef.current.size === 2) {
      const [first, second] = [...pointersRef.current.values()]
      if (first === undefined || second === undefined) return
      gestureRef.current = {
        kind: 'pinch',
        startBox: boxRef.current,
        viewport,
        startDistance: Math.hypot(second.x - first.x, second.y - first.y),
        startMid: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 },
        moved: false,
      }
      hideTip()
    }
  }

  const onPointerMove = (event: PointerEvent) => {
    const pointer = pointersRef.current.get(event.pointerId)
    const gesture = gestureRef.current
    if (pointer === undefined || gesture === null) return
    pointer.x = event.clientX
    pointer.y = event.clientY
    if (gesture.kind === 'pinch') {
      const active = [...pointersRef.current.values()]
      if (active.length < 2) return
      const first = active[0]
      const second = active[1]
      if (first === undefined || second === undefined) return
      const distance = Math.hypot(second.x - first.x, second.y - first.y)
      if (gesture.startDistance <= 0 || distance <= 0) return
      if (event.cancelable) event.preventDefault()
      gesture.moved = true
      const factor = gesture.startDistance / distance
      const zoomed = zoomViewBox(gesture.startBox, baseBoxRef.current, factor, gesture.startMid, gesture.viewport)
      const scale = viewScale(zoomed, gesture.viewport)
      const midX = (first.x + second.x) / 2
      const midY = (first.y + second.y) / 2
      setBox(panViewBox(zoomed, -(midX - gesture.startMid.x) / scale, -(midY - gesture.startMid.y) / scale))
      return
    }
    if (gesture.pointerId !== event.pointerId) return
    const dx = event.clientX - gesture.startX
    const dy = event.clientY - gesture.startY
    if (!gesture.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return
    if (event.cancelable) event.preventDefault()
    if (!gesture.moved) {
      gesture.moved = true
      setPanning(true)
      hideTip()
    }
    setBox(panByClientDelta(gesture.startBox, gesture.viewport, dx, dy))
  }

  const onPointerUp = (event: PointerEvent) => {
    const pointer = pointersRef.current.get(event.pointerId)
    if (pointer === undefined) return
    pointersRef.current.delete(event.pointerId)
    const svg = svgRef.current
    if (svg !== null) { try { svg.releasePointerCapture(event.pointerId) } catch { /* already released */ } }
    const gesture = gestureRef.current
    if (gesture !== null && gesture.kind === 'pinch') {
      if (pointersRef.current.size >= 2) return
      if (pointersRef.current.size === 1) {
        const remaining = [...pointersRef.current.values()][0]
        if (remaining === undefined) return
        const rect = svg?.getBoundingClientRect()
        gestureRef.current = {
          kind: 'pan', pointerId: remaining.id, pointerType: remaining.pointerType, targetId: remaining.targetId,
          startX: remaining.x, startY: remaining.y, startBox: boxRef.current,
          viewport: rect === undefined
            ? gesture.viewport
            : { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
          moved: true,
        }
        return
      }
      gestureRef.current = null
      setPanning(false)
      suppressNextClick()
      return
    }
    if (gesture === null || gesture.kind !== 'pan' || gesture.pointerId !== event.pointerId) return
    gestureRef.current = null
    setPanning(false)
    if (gesture.moved) {
      suppressNextClick()
      return
    }
    if (gesture.pointerType === 'touch') {
      suppressNextClick()
      tapTip(gesture.targetId, event.clientX, event.clientY)
      return
    }
    if (gesture.targetId !== null) {
      activateNode(gesture.targetId, event.clientX, event.clientY)
      suppressNextClick()
    }
  }

  const onPointerCancel = (event: PointerEvent) => {
    const pointer = pointersRef.current.get(event.pointerId)
    if (pointer === undefined) return
    pointersRef.current.delete(event.pointerId)
    const svg = svgRef.current
    if (svg !== null) { try { svg.releasePointerCapture(event.pointerId) } catch { /* already released */ } }
    if (pointersRef.current.size === 0) {
      gestureRef.current = null
      setPanning(false)
      suppressNextClick()
      return
    }
    if (gestureRef.current?.kind === 'pinch') {
      const remaining = [...pointersRef.current.values()][0]
      if (remaining !== undefined) {
        const rect = svg?.getBoundingClientRect()
        gestureRef.current = {
          kind: 'pan', pointerId: remaining.id, pointerType: remaining.pointerType, targetId: remaining.targetId,
          startX: remaining.x, startY: remaining.y, startBox: boxRef.current,
          viewport: rect === undefined
            ? { left: 0, top: 0, width: 1, height: 1 }
            : { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
          moved: true,
        }
      }
    }
  }

  const onCanvasKeyDown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const key = event.key
    if (key === '+' || key === '=') {
      event.preventDefault()
      zoomAtCenter(1 / 1.25)
      return
    }
    if (key === '-') {
      event.preventDefault()
      zoomAtCenter(1.25)
      return
    }
    if (!key.startsWith('Arrow')) return
    const step = boxRef.current.width * 0.08
    const delta = key === 'ArrowLeft' ? { x: -step, y: 0 }
      : key === 'ArrowRight' ? { x: step, y: 0 }
        : key === 'ArrowUp' ? { x: 0, y: -step }
          : key === 'ArrowDown' ? { x: 0, y: step } : null
    if (delta === null) return
    event.preventDefault()
    setBox((current) => panViewBox(current, delta.x, delta.y))
  }

  const stackNode = (
    stackKind: 'working' | 'waiting' | 'queued',
    tasks: readonly Task[],
    x: number,
    y: number,
    width: number,
    height: number,
    label: string,
    aria: string,
  ): ReturnType<typeof html> => {
    const keys = tasks.map((task) => task.key)
    const id = `stack:${stackKind}:${keys.map(String).join(',')}`
    registerHit(id, { _tag: 'stack', stackKind, tasks }, () => openStack(keys))
    return html`<g class="tstack" key=${id} data-tip=${id} data-stack-kind=${stackKind} tabIndex=${0}
      role="button" aria-label=${aria} transform=${`translate(${fmt(x)} ${fmt(y)})`} ...${nodeHandlers(id)}>
      <rect x="6" y="-4" width=${fmt(width)} height=${fmt(height)} rx="8" />
      <rect x="3" y="-2" width=${fmt(width)} height=${fmt(height)} rx="8" />
      <rect class="top" width=${fmt(width)} height=${fmt(height)} rx="8" />
      <text x=${fmt(width / 2)} y=${fmt(height / 2 + 5)} text-anchor="middle">${label}</text>
    </g>`
  }

  const taskCard = (
    task: Task, x: number, y: number, onTop: boolean,
  ): ReturnType<typeof html> => {
    const id = `task:${String(task.key)}`
    registerHit(id, { _tag: 'task', task }, () => openTask(task.key))
    const state = taskDisplayState(task)
    const phase = task.phase._tag
    const raised = raisedPhase(task) !== undefined
    const root = runRoot(project, task)
    const colour = ticketColour(root.key)
    const busy = isBusyTask(task)
    const raisedLabel = raisedWaitLabel(project, task)
    const recheck = recheckingCardLabel(project, task)
    const extra = raisedLabel ?? recheck
    const title = workCanvasTruncateWords(String(task.name), 21)
    const stateChars = Array.from(state).length
    const ticketMax = Math.max(4, Math.floor((TASK_W - 27 - 10 - stateChars * 8 - 8) / 6.8))
    const ticket = workCanvasTruncateWords(String(root.name), ticketMax)
    const extraStyle = raisedLabel !== undefined
      ? { fontSize: '11px', fill: 'var(--amber)', fontWeight: 700 }
      : { fontSize: '11px' }
    return html`<g class=${`tcard ph-${phase}${raised ? ' warn' : ''}${onTop ? ' ontop' : ''}`}
      key=${id} data-tip=${id} data-task-key=${String(task.key)} tabIndex=${0} role="button"
      aria-label=${workCanvasTaskAriaWords(String(task.name), state)}
      transform=${`translate(${fmt(x)} ${fmt(y)})`} ...${nodeHandlers(id)}>
      <rect class="c" width=${TASK_W} height=${TASK_H} rx="8" />
      ${busy ? html`<line class="busybar" x1="10" y1=${TASK_H - 3} x2=${TASK_W - 6} y2=${TASK_H - 3} />` : null}
      <text class="tt" x="14" y="20">${title}</text>
      <circle cx="16" cy="36" r="5" fill=${colour} />
      <text class="tm" x="27" y="40">${ticket}</text>
      <text class=${`st ${raised ? 'Raised' : phase}`} x=${TASK_W - 10} y="40" text-anchor="end">${state}</text>
      ${extra === undefined ? null : html`<text class="tm" x="14" y="53" style=${extraStyle}>${workCanvasTruncateWords(extra, 34)}</text>`}
    </g>`
  }

  const taskNodes: ReturnType<typeof html>[] = []
  for (const card of cards) {
    const entry = rolePlacementByKey.get(String(card.role.key))
    const active = entry?.active ?? []
    const waiting = entry?.stacked ?? []
    const slotX = card.x + (CARD_W - TASK_W) / 2
    if (active.length === 1) {
      const task = active[0]
      if (task !== undefined) taskNodes.push(taskCard(task, slotX, card.y + ROLE_TASK_OFFSET_Y, true))
    } else if (active.length > 1) {
      taskNodes.push(stackNode(
        'working', active, slotX, card.y + ROLE_TASK_OFFSET_Y, TASK_W, TASK_H,
        workCanvasWorkingStackWords(active.length), workCanvasWorkingStackAriaWords(active.length),
      ))
    }
    if (waiting.length > 0) {
      const belowActive = active.length > 0
      taskNodes.push(stackNode(
        'waiting', waiting, slotX,
        belowActive ? card.y + CARD_H : card.y + ROLE_TASK_OFFSET_Y,
        TASK_W, belowActive ? ROLE_WAIT_STACK_H : TASK_H,
        workCanvasWaitingStackWords(waiting.length), workCanvasWaitingStackAriaWords(waiting.length),
      ))
    }
  }
  for (const queue of queueViews) {
    for (const placedCard of queue.placement.cards)
      taskNodes.push(taskCard(placedCard.task, placedCard.x, placedCard.y, false))
    if (queue.placement.stack !== null) {
      const stack = queue.placement.stack
      taskNodes.push(stackNode(
        'queued', stack.tasks, stack.x, stack.y, TASK_W, TASK_H,
        workCanvasQueuedMoreWords(stack.tasks.length), workCanvasQueuedStackAriaWords(stack.tasks.length),
      ))
    }
  }

  const shownHit = openTipId === null ? undefined : hits.get(openTipId)
  const shownTip = shownHit?.tip

  const tipNode = (tip: HitTip): ReturnType<typeof html> => {
    switch (tip._tag) {
      case 'role': {
        const roleKey = String(tip.roleKey)
        const card = cards.find((candidate) => String(candidate.role.key) === roleKey)
        if (card === undefined) return html``
        const entry = rolePlacementByKey.get(roleKey)
        const removedLabel = entry?._tag === 'Removed'
          ? workCanvasRemovedRoleWords(entry.finishing.length) : undefined
        const roleTasks = roleTasksFor.get(roleKey) ?? []
        return html`<h4>${workCanvasRoleTipTitleWords(String(card.role.name))}</h4>
          <p class="lead">${card.summary.lead}</p>
          <ul class="pts">${card.summary.points.map((pointText, index) =>
            html`<li key=${index}>${pointText}</li>`)}</ul>
          ${removedLabel === undefined ? null : html`<p class="ro">${removedLabel}</p>`}
          <p class="ro">${workCanvasRoleHereWords(roleTasks.length)}</p>`
      }
      case 'relation': {
        const key = String(tip.key)
        const relation = relations.find((candidate) => candidate.key === key)
        if (relation === undefined) return html``
        const queuedTasks = queueByRelation.get(key)?.tasks ?? []
        const queued = workCanvasLineQueuedWords(queuedTasks.length)
        return html`<h4>${workCanvasRelationTipTitleWords(relation.name)}</h4>
          <p class="lead">${relation.summary.lead}</p>
          <ul class="pts">${relation.summary.points.map((pointText, index) =>
            html`<li key=${index}>${pointText}</li>`)}</ul>
          ${queued === undefined ? null : html`<p class="ro">${queued}</p>
            <ul>${queuedTasks.map((task) => html`<li key=${task.key}>${workCanvasStackTipItemWords(
              String(task.name), String(runRoot(project, task).name))}</li>`)}</ul>`}`
      }
      case 'task': {
        const state = taskDisplayState(tip.task)
        const root = runRoot(project, tip.task)
        const roleName = String(roleOf(project.roles, taskRole(tip.task))?.name ?? taskRole(tip.task))
        const raised = raisedWaitLabel(project, tip.task)
        const recheck = recheckingCardLabel(project, tip.task)
        return html`<h4>${workCanvasTaskTipTitleWords(state)}</h4>
          <p class="lead">${String(tip.task.name)}</p>
          <p class="ro">${workCanvasTaskTipMetaWords(String(root.name), roleName)}</p>
          ${raised === undefined ? null : html`<p class="ro">${raised}</p>`}
          ${recheck === undefined ? null : html`<p class="ro">${recheck}</p>`}`
      }
      case 'stack':
        return html`<h4>${workCanvasStackTipTitleWords(tip.stackKind, tip.tasks.length)}</h4>
          <ul>${tip.tasks.map((task) =>
            html`<li key=${task.key}>${workCanvasStackTipItemWords(
              String(task.name), String(runRoot(project, task).name))}</li>`)}</ul>`
    }
  }

  const highlightedRoles = new Set<string>()
  const highlightedRelations = new Set<string>()
  if (shownTip?._tag === 'role') {
    const roleKey = String(shownTip.roleKey)
    highlightedRoles.add(roleKey)
    for (const relation of relations) {
      if (String(relation.fromRole) !== roleKey && String(relation.toRole) !== roleKey) continue
      highlightedRelations.add(relation.key)
      highlightedRoles.add(String(relation.fromRole))
      highlightedRoles.add(String(relation.toRole))
    }
  } else if (shownTip?._tag === 'relation') {
    const relation = relations.find((candidate) => candidate.key === String(shownTip.key))
    if (relation !== undefined) {
      highlightedRelations.add(relation.key)
      highlightedRoles.add(String(relation.fromRole))
      highlightedRoles.add(String(relation.toRole))
    }
  }
  const focused = shownTip?._tag === 'role' || shownTip?._tag === 'relation'

  useLayoutEffect(() => {
    if (shownTip === undefined) return
    const node = tipRef.current
    if (node === null) return
    const bounds = node.getBoundingClientRect()
    setTipSize((size) => size.width === bounds.width && size.height === bounds.height
      ? size : { width: bounds.width, height: bounds.height })
  }, [openTipId, shownTip])

  useEffect(() => {
    if (openTipId === null && pinnedTipId === null) return
    const onDocumentClick = (event: MouseEvent) => {
      if (suppressClickRef.current) return
      const target = event.target as Element | null
      if (target !== null && typeof target.closest === 'function' && target.closest('[data-tip]') !== null) return
      setPinnedTipId(null)
      setOpenTipId(null)
    }
    const onDocumentKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setPinnedTipId(null)
      setOpenTipId(null)
    }
    document.addEventListener('click', onDocumentClick)
    document.addEventListener('keydown', onDocumentKey)
    return () => {
      document.removeEventListener('click', onDocumentClick)
      document.removeEventListener('keydown', onDocumentKey)
    }
  }, [openTipId, pinnedTipId])

  const relationPathNodes = relations.map((relation) => {
    const id = `relation:${relation.key}`
    const queued = queueByRelation.get(relation.key)?.tasks.length ?? 0
    const flowing = queued > 0 || busyRoleKeys.has(String(relation.toRole))
    const className = `rel ${relation.kind.toLowerCase()}${flowing ? ' flowing' : ''}${highlightedRelations.has(relation.key) ? ' on' : ''}`
    return html`<g class=${className} key=${`line-${relation.key}`} data-tip=${id}
      data-ends=${`${relation.fromId} ${relation.toId}`} tabIndex=${0} role="button"
      aria-label=${workCanvasRelationAriaWords(
        relation.name, relation.kind, relation.fromName, relation.toName)}
      ...${nodeHandlers(id)}>
      <path class="vis" d=${relation.path} fill="none" marker-end=${`url(#${uid}-${relation.marker})`} />
      <path class="hit" d=${relation.path} fill="none" stroke="transparent" stroke-width="22" />
    </g>`
  })

  const roleCardNodes = cards.map((card) => {
    const roleKey = String(card.role.key)
    const entry = rolePlacementByKey.get(roleKey)
    const removed = entry?._tag === 'Removed' ? entry : undefined
    const display = roleStaff.get(roleKey)
    const model = removed === undefined ? display?.model : undefined
    const staffLabel = removed === undefined
      ? display?.label ?? workCanvasNeedsStaffWords
      : workCanvasRemovedRoleWords(removed.finishing.length)
    const id = `role:${roleKey}`
    const className = `node${card.fixed ? ' fixed' : ''}` +
      `${removed === undefined && model === undefined ? ' needs' : ''}` +
      `${removed === undefined ? '' : ' removed'}` +
      `${busyRoleKeys.has(roleKey) ? ' busy' : ''}${highlightedRoles.has(roleKey) ? ' on' : ''}`
    const lead = String(card.summary.lead)
    const leadWidth = Array.from(lead).length * 6.6
    const maxLead = CARD_W - 36
    const pillWidth = Math.min(
      CARD_W - 20,
      Math.max(52, Array.from(String(card.role.name)).length * 10 + 24),
    )
    return html`<g class=${className} key=${card.id} data-tip=${id} data-id=${card.id}
      data-role-key=${roleKey} tabIndex=${0} role="button"
      aria-label=${workCanvasRoleAriaWords(String(card.role.name), staffLabel)}
      transform=${`translate(${fmt(card.x)} ${fmt(card.y)})`} ...${nodeHandlers(id)}>
      <rect class="fill" width=${CARD_W} height=${CARD_H} rx="10" />
      <rect class="bg" width=${CARD_W} height=${CARD_H} rx="10" />
      <rect class="rpill" x="10" y="9" width=${fmt(pillWidth)} height="26" rx="13" />
      <text class="rn" x="22" y="27">${String(card.role.name)}</text>
      ${model === undefined ? null : html`<circle class="av" cx="29" cy="58" r="11" />
        <text class="avt" x="29" y="61.5" text-anchor="middle">${initials(model)}</text>`}
      <text class="sn" x=${model === undefined ? 18 : 47} y="62">${staffLabel}</text>
      <text class="ss" x="18" y="88"
        textLength=${leadWidth > maxLead ? maxLead : undefined}
        lengthAdjust=${leadWidth > maxLead ? 'spacingAndGlyphs' : undefined}>${lead}</text>
    </g>`
  })

  const relationLabelNodes = relations.map((relation) => {
    const id = `relation:${relation.key}`
    const className = `rel lab ${relation.kind.toLowerCase()}${highlightedRelations.has(relation.key) ? ' on' : ''}`
    return html`<g class=${className} key=${`label-${relation.key}`} data-tip=${id}
      data-ends=${`${relation.fromId} ${relation.toId}`} aria-hidden="true" ...${nodeHandlers(id)}>
      <rect class="pill" x=${fmt(relation.pill.x)} y=${fmt(relation.pill.y)}
        width=${fmt(relation.pill.width)} height=${fmt(relation.pill.height)} rx="12" />
      <text x=${fmt(relation.pill.cx)} y=${fmt(relation.pill.cy + 4.5)} text-anchor="middle"
        font-size="12.5" font-weight="600">${relation.name}</text>
    </g>`
  })

  const viewportWidth = typeof window === 'undefined' ? 1024 : window.innerWidth
  const viewportHeight = typeof window === 'undefined' ? 768 : window.innerHeight
  const maxLeft = Math.max(TIP_EDGE, viewportWidth - tipSize.width - TIP_EDGE)
  const tipLeft = Math.max(TIP_EDGE, Math.min(point.x + TIP_GAP_X, maxLeft))
  const aboveTop = point.y - tipSize.height - TIP_GAP_ABOVE
  const rawTop = aboveTop >= TIP_EDGE ? aboveTop : point.y + TIP_GAP_Y
  const maxTop = Math.max(TIP_EDGE, viewportHeight - tipSize.height - TIP_EDGE)
  const tipTop = Math.max(TIP_EDGE, Math.min(rawTop, maxTop))
  const tipStyle = {
    display: shownTip === undefined ? 'none' : 'block',
    left: `${tipLeft}px`,
    top: `${tipTop}px`,
  }

  return html`<div class="wrap zoom" onKeyDown=${onCanvasKeyDown}>
    <div class="zbar" role="group" aria-label=${workCanvasZoomGroupLabel}>
      <button class="zb" type="button" aria-label=${workCanvasZoomInLabel}
        onClick=${() => zoomAtCenter(1 / 1.25)}>${workCanvasZoomInText}</button>
      <button class="zb" type="button" aria-label=${workCanvasZoomOutLabel}
        onClick=${() => zoomAtCenter(1.25)}>${workCanvasZoomOutText}</button>
      <button class="zb" type="button" aria-label=${workCanvasFitLabel}
        onClick=${() => { setBox(fitViewBox(baseBoxRef.current)); hideTip() }}>${workCanvasFitText}</button>
    </div>
    <svg class=${`cv${focused ? ' focus' : ''}${panning ? ' panning' : ''}`} ref=${svgRef}
      viewBox=${viewBoxString(box)} preserveAspectRatio="xMidYMid meet" role="img"
      aria-label=${workCanvasDiagramLabel} tabIndex=${0}
      onPointerDown=${onPointerDown} onPointerMove=${onPointerMove}
      onPointerUp=${onPointerUp} onPointerCancel=${onPointerCancel}
      onLostPointerCapture=${onPointerCancel}>
      <defs>
        <marker id=${`${uid}-delegation`} viewBox="0 0 10 10" refX="9" refY="5"
          markerWidth="8" markerHeight="8" orient="auto-start-reverse">
          <path d="M0 0L10 5L0 10z" fill="var(--blue)" />
        </marker>
        <marker id=${`${uid}-completion`} viewBox="0 0 10 10" refX="9" refY="5"
          markerWidth="8" markerHeight="8" orient="auto-start-reverse">
          <path d="M0 0L10 5L0 10z" fill="var(--amber)" />
        </marker>
      </defs>
      ${relationPathNodes}
      ${roleCardNodes}
      ${taskNodes}
      ${relationLabelNodes}
    </svg>
    <div class="wp-tip" role="tooltip" hidden=${shownTip === undefined} ref=${tipRef} style=${tipStyle}>
      ${shownTip === undefined ? null : tipNode(shownTip)}
    </div>
  </div>`
}

export const workCanvas = (props: WorkCanvasProps, key?: string | number): ReturnType<typeof html> =>
  html`<${WorkCanvasView} ...${props} key=${key} />`
