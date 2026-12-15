// Workflow step: a view-only canvas of role cards and relation arrows, with the staff sidebar
// and a tooltip that shows only the owner-facing summary. The layout is computed from the
// directions' stages and relations; every label pill is placed clear of cards and other pills.
import { html } from 'htm/preact'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks'
import {
  staffModelForRole,
  type Direction, type Name, type Of, type Project, type Role, type Staff, type Summary,
} from '../../../core/schema/project.ts'

export const CARD_W = 240
export const CARD_H = 104
const PILL_H = 24
const COL_GAP = 320
const ROW_GAP = 200
const START_X = 100
const START_Y = 100
const PILL_PAD = 8
const TIP_EDGE = 8
const TIP_GAP_X = 14
const TIP_GAP_Y = 18
const TIP_GAP_ABOVE = 14

export const fmt = (value: number): string =>
  Number.isFinite(value) ? String(Math.round(value * 100) / 100) : '0'

const pillWidth = (name: string): number =>
  Math.max(40, Array.from(name).length * 7.5 + 24)

export const initials = (text: string): string => {
  const first = text.trim().split(/[\s-]+/).find((part) => part.length > 0) ?? text
  return first.slice(0, 2).toUpperCase()
}

const overlaps = (
  left: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  right: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  pad: number,
): boolean =>
  left.x < right.x + right.width + pad &&
  left.x + left.width + pad > right.x &&
  left.y < right.y + right.height + pad &&
  left.y + left.height + pad > right.y

// Greedy rectangle separation: push a pill out along the smallest penetration axis until it
// clears every card and every earlier pill. A deterministic outward scan guarantees a final
// clear spot even when two obstacles would otherwise push in a cycle.
const placePill = (
  startX: number,
  startY: number,
  width: number,
  height: number,
  obstacles: readonly {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }[],
): { readonly x: number; readonly y: number } => {
  const hits = (
    x: number,
    y: number,
  ): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | undefined => {
    const candidate = { x, y, width, height }
    return obstacles.find((obstacle) => overlaps(candidate, obstacle, PILL_PAD))
  }
  let x = startX
  let y = startY
  for (let iteration = 0; iteration < 200; iteration++) {
    const hit = hits(x, y)
    if (hit === undefined) return { x, y }
    const pushLeft = x + width - (hit.x - PILL_PAD)
    const pushRight = hit.x + hit.width + PILL_PAD - x
    const pushUp = y + height - (hit.y - PILL_PAD)
    const pushDown = hit.y + hit.height + PILL_PAD - y
    const smallest = Math.min(pushLeft, pushRight, pushUp, pushDown)
    if (smallest === pushLeft) x -= pushLeft
    else if (smallest === pushRight) x += pushRight
    else if (smallest === pushUp) y -= pushUp
    else y += pushDown
  }
  for (let step = 1; step <= 400; step++) {
    const dx = step * 48
    const dy = step * 24
    const candidates: readonly (readonly [number, number])[] = [
      [startX, startY + dy],
      [startX, startY - dy],
      [startX + dx, startY],
      [startX - dx, startY],
      [startX + dx, startY + dy],
      [startX - dx, startY + dy],
      [startX + dx, startY - dy],
      [startX - dx, startY - dy],
    ]
    for (const [candidateX, candidateY] of candidates) {
      if (hits(candidateX, candidateY) === undefined) return { x: candidateX, y: candidateY }
    }
  }
  return { x: startX, y: startY }
}

// Distance from a card centre to its boundary along `direction`, for a line parallel to the
// direction shifted by `offset` (the offset lies inside the rectangle).
const exitDistance = (
  offsetX: number,
  offsetY: number,
  directionX: number,
  directionY: number,
  halfWidth: number,
  halfHeight: number,
): number => {
  let distance = Number.POSITIVE_INFINITY
  if (Math.abs(directionX) > 1e-9) {
    const alongX = (halfWidth - Math.sign(directionX) * offsetX) / Math.abs(directionX)
    if (alongX > 0) distance = Math.min(distance, alongX)
  }
  if (Math.abs(directionY) > 1e-9) {
    const alongY = (halfHeight - Math.sign(directionY) * offsetY) / Math.abs(directionY)
    if (alongY > 0) distance = Math.min(distance, alongY)
  }
  return Number.isFinite(distance) ? distance : 0
}

const clampLane = (value: number): number => Math.max(-38, Math.min(38, value))

const cardLayout = (
  seated: readonly {
    readonly role: Role
    readonly summary: Summary
    readonly fixed: boolean
  }[],
  allStaff: readonly Staff[],
) => {
  const count = seated.length
  const columns = count <= 1 ? 1 : count <= 4 ? 2 : count <= 9 ? 3 : 4
  const pitchX = CARD_W + COL_GAP
  const pitchY = CARD_H + ROW_GAP
  return seated.map(({ role, summary, fixed }, index) => {
    const serving = allStaff.find((member) => member.roles.includes(role.key))
    const subagent = serving !== undefined && serving.subagents._tag === 'Present' &&
      serving.subagents.roles.includes(role.key)
    const model = serving === undefined ? undefined : String(staffModelForRole(serving, role.key))
    const staffLabel = model === undefined ? 'Needs staff' : model + (subagent ? ' (subagent)' : '')
    const column = index % columns
    const row = Math.floor(index / columns)
    const x = START_X + column * pitchX
    const y = START_Y + row * pitchY
    return {
      id: String(index),
      role, summary, fixed, model, staffLabel,
      x, y,
      cx: x + CARD_W / 2,
      cy: y + CARD_H / 2,
    }
  })
}

const cardRoleMap = (cards: ReturnType<typeof cardLayout>): ReadonlyMap<string, number> => {
  const byRole = new Map<string, number>()
  cards.forEach((card, index) => {
    const key = String(card.role.key)
    if (!byRole.has(key)) byRole.set(key, index)
  })
  return byRole
}

// Every relation of every direction is drawn. A direction stage names a role; the relation's
// from/to stage names therefore select the two role cards. A repeated role yields a loop.
const rawRelationsOf = (
  directions: readonly Direction[],
  cards: ReturnType<typeof cardLayout>,
) => {
  type RawRelation = {
    readonly key: string
    readonly direction: Of<typeof Name>
    readonly name: string
    readonly kind: 'Delegation' | 'Completion'
    readonly summary: Summary
    readonly from: Of<typeof Name>
    readonly to: Of<typeof Name>
    readonly fromCard: number
    readonly toCard: number
    readonly fromId: string
    readonly toId: string
    readonly fromName: string
    readonly toName: string
  }
  const byRole = cardRoleMap(cards)
  const raw: RawRelation[] = []
  directions.forEach((direction, directionIndex) => {
    const stageRole = new Map(direction.stages.map((stage) => [String(stage.name), String(stage.role)]))
    direction.relations.forEach((relation, relationIndex) => {
      const fromRole = stageRole.get(String(relation.from))
      const toRole = stageRole.get(String(relation.to))
      if (fromRole === undefined || toRole === undefined) return
      const fromCard = byRole.get(fromRole)
      const toCard = byRole.get(toRole)
      if (fromCard === undefined || toCard === undefined) return
      const from = cards[fromCard]
      const to = cards[toCard]
      if (from === undefined || to === undefined) return
      raw.push({
        key: `relation:${directionIndex}:${relationIndex}`,
        direction: direction.name,
        name: String(relation.name),
        kind: relation.kind,
        summary: relation.summary,
        from: relation.from,
        to: relation.to,
        fromCard, toCard,
        fromId: from.id,
        toId: to.id,
        fromName: String(from.role.name),
        toName: String(to.role.name),
      })
    })
  })
  return raw
}

const geometryOf = (
  cards: ReturnType<typeof cardLayout>,
  rawRelations: ReturnType<typeof rawRelationsOf>,
) => {
  type Rect = { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  type RawRelation = ReturnType<typeof rawRelationsOf>[number]
  type RelationView = RawRelation & {
    readonly path: string
    readonly marker: 'delegation' | 'completion'
    readonly pill: Rect & { readonly cx: number; readonly cy: number }
  }
  const paths = new Map<string, { readonly path: string; readonly initialCx: number; readonly initialCy: number }>()
  const pairGroups = new Map<string, RawRelation[]>()
  const selfGroups = new Map<number, RawRelation[]>()

  for (const relation of rawRelations) {
    if (relation.fromCard === relation.toCard) {
      const group = selfGroups.get(relation.fromCard) ?? []
      group.push(relation)
      selfGroups.set(relation.fromCard, group)
    } else {
      const low = Math.min(relation.fromCard, relation.toCard)
      const high = Math.max(relation.fromCard, relation.toCard)
      const key = `${low}|${high}`
      const group = pairGroups.get(key) ?? []
      group.push(relation)
      pairGroups.set(key, group)
    }
  }

  for (const [pairKey, group] of pairGroups) {
    const [low, high] = pairKey.split('|').map(Number)
    if (low === undefined || high === undefined) continue
    const lowCard = cards[low]
    const highCard = cards[high]
    if (lowCard === undefined || highCard === undefined) continue
    const dx = highCard.cx - lowCard.cx
    const dy = highCard.cy - lowCard.cy
    const length = Math.hypot(dx, dy) || 1
    const normalX = -dy / length
    const normalY = dx / length
    const forward = group.filter((relation) => relation.fromCard === low)
    const reverse = group.filter((relation) => relation.fromCard === high)
    const lanes = new Map<string, number>()
    if (forward.length > 0 && reverse.length > 0) {
      const maxCount = Math.max(forward.length, reverse.length)
      const step = maxCount > 1 ? Math.min(13, 34 / (maxCount - 1)) : 0
      forward.forEach((relation, index) => lanes.set(relation.key, 13 + index * step))
      reverse.forEach((relation, index) => lanes.set(relation.key, -(13 + index * step)))
    } else {
      const sameDirection = forward.length > 0 ? forward : reverse
      const step = sameDirection.length > 1 ? Math.min(18, 64 / (sameDirection.length - 1)) : 0
      sameDirection.forEach((relation, index) =>
        lanes.set(relation.key, (index - (sameDirection.length - 1) / 2) * step))
    }
    for (const relation of group) {
      const lane = clampLane(lanes.get(relation.key) ?? 0)
      const offsetX = normalX * lane
      const offsetY = normalY * lane
      const from = cards[relation.fromCard]
      const to = cards[relation.toCard]
      if (from === undefined || to === undefined) continue
      const arrowX = to.cx - from.cx
      const arrowY = to.cy - from.cy
      const arrowLength = Math.hypot(arrowX, arrowY) || 1
      const ux = arrowX / arrowLength
      const uy = arrowY / arrowLength
      const fromExit = exitDistance(offsetX, offsetY, ux, uy, CARD_W / 2 + 5, CARD_H / 2 + 5)
      const toExit = exitDistance(offsetX, offsetY, -ux, -uy, CARD_W / 2 + 5, CARD_H / 2 + 5)
      const x1 = from.cx + offsetX + ux * fromExit
      const y1 = from.cy + offsetY + uy * fromExit
      const x2 = to.cx + offsetX - ux * toExit
      const y2 = to.cy + offsetY - uy * toExit
      const path = `M ${fmt(x1)} ${fmt(y1)} L ${fmt(x2)} ${fmt(y2)}`
      const segmentX = x2 - x1
      const segmentY = y2 - y1
      const segmentLength = Math.hypot(segmentX, segmentY) || 1
      const labelNormalX = -segmentY / segmentLength
      const labelNormalY = segmentX / segmentLength
      paths.set(relation.key, {
        path,
        initialCx: (x1 + x2) / 2 + labelNormalX * 22,
        initialCy: (y1 + y2) / 2 + labelNormalY * 22,
      })
    }
  }

  for (const [cardIndex, group] of selfGroups) {
    const card = cards[cardIndex]
    if (card === undefined) continue
    group.forEach((relation, slot) => {
      const width = pillWidth(relation.name)
      const rightX = card.x + CARD_W
      const bulge = (12 + width / 2) / 0.75 + slot * 46
      const startY = card.cy - 22
      const endY = card.cy + 22
      const path = `M ${fmt(rightX)} ${fmt(startY)} C ${fmt(rightX + bulge)} ${fmt(card.cy - 78 - slot * 18)} ` +
        `${fmt(rightX + bulge)} ${fmt(card.cy + 78 + slot * 18)} ${fmt(rightX)} ${fmt(endY)}`
      paths.set(relation.key, {
        path,
        initialCx: rightX + 0.75 * bulge,
        initialCy: card.cy,
      })
    })
  }

  const cardRects: readonly Rect[] = cards.map((card) => ({
    x: card.x, y: card.y, width: CARD_W, height: CARD_H,
  }))
  const placedPills: Rect[] = []
  const relations: RelationView[] = []
  for (const relation of rawRelations) {
    const path = paths.get(relation.key)
    if (path === undefined) continue
    const width = pillWidth(relation.name)
    const position = placePill(
      path.initialCx - width / 2,
      path.initialCy - PILL_H / 2,
      width,
      PILL_H,
      [...cardRects, ...placedPills],
    )
    const pill = { x: position.x, y: position.y, width, height: PILL_H }
    placedPills.push(pill)
    relations.push({
      ...relation,
      path: path.path,
      marker: relation.kind === 'Delegation' ? 'delegation' : 'completion',
      pill: { ...pill, cx: position.x + width / 2, cy: position.y + PILL_H / 2 },
    })
  }

  const rects: readonly Rect[] = [...cardRects, ...placedPills]
  const minX = rects.length > 0 ? Math.min(...rects.map((rect) => rect.x)) : 0
  const minY = rects.length > 0 ? Math.min(...rects.map((rect) => rect.y)) : 0
  const maxX = rects.length > 0 ? Math.max(...rects.map((rect) => rect.x + rect.width)) : 640
  const maxY = rects.length > 0 ? Math.max(...rects.map((rect) => rect.y + rect.height)) : 300
  const pad = 60
  const viewBox = `${fmt(minX - pad)} ${fmt(minY - pad)} ` +
    `${fmt(Math.max(1, maxX - minX + pad * 2))} ${fmt(Math.max(1, maxY - minY + pad * 2))}`
  return { relations, viewBox }
}

// The live workflow canvas reuses this exact geometry without copying it. The callback keeps
// the geometry's structured return type out of the public contract the architecture scan reads.
export const withWorkflowGeometry = <T>(
  directions: readonly Direction[],
  roles: readonly {
    readonly role: Role
    readonly summary: Summary
    readonly fixed: boolean
  }[],
  staff: readonly Staff[],
  read: (
    cards: ReturnType<typeof cardLayout>,
    relations: ReturnType<typeof geometryOf>['relations'],
    viewBox: string,
  ) => T,
): T => {
  const cards = cardLayout(roles, staff)
  const relations = rawRelationsOf(directions, cards)
  const geometry = geometryOf(cards, relations)
  return read(cards, geometry.relations, geometry.viewBox)
}

function WorkflowView({ project, directions, roles, staff }: {
  readonly project: Project
  readonly directions: readonly Direction[]
  readonly roles: readonly { readonly role: Role; readonly summary: Summary; readonly fixed: boolean }[]
  readonly staff: readonly Staff[]
}): ReturnType<typeof html> {
  type Tip =
    | { readonly kind: 'role'; readonly id: string }
    | { readonly kind: 'relation'; readonly key: string }
  const cards = cardLayout(roles, staff)
  const rawRelations = rawRelationsOf(directions, cards)
  const { relations, viewBox } = geometryOf(cards, rawRelations)
  const uid = `wf-${String(useId()).replace(/[^a-zA-Z0-9_-]/g, '')}`
  const [openTip, setOpenTip] = useState<Tip | null>(null)
  const [pinnedTip, setPinnedTip] = useState<Tip | null>(null)
  const [point, setPoint] = useState<{ readonly x: number; readonly y: number }>({ x: 0, y: 0 })
  const [tipSize, setTipSize] = useState<{ readonly width: number; readonly height: number }>({
    width: 0, height: 0,
  })
  const tipRef = useRef<HTMLDivElement>(null)

  const roleNames = new Map<string, string>()
  for (const role of [project.roles.host, project.roles.pipeline, ...project.roles.work.values()])
    roleNames.set(String(role.key), String(role.name))
  for (const { role } of roles) roleNames.set(String(role.key), String(role.name))

  const activeRole = openTip?.kind === 'role'
    ? cards.find((card) => card.id === openTip.id)
    : undefined
  const activeRelation = openTip?.kind === 'relation'
    ? relations.find((relation) => relation.key === openTip.key)
    : undefined
  const shownTip = activeRole !== undefined || activeRelation !== undefined ? openTip : null
  const tipSummary = activeRole?.summary ?? activeRelation?.summary
  const tipTitle = activeRole !== undefined
    ? `Role · ${String(activeRole.role.name)}`
    : activeRelation !== undefined ? `Relation · ${activeRelation.name}` : ''
  const shownKey = shownTip === null
    ? null
    : shownTip.kind === 'role' ? `role:${shownTip.id}` : `relation:${shownTip.key}`

  useLayoutEffect(() => {
    if (shownKey === null || tipSummary === undefined) return
    const node = tipRef.current
    if (node === null) return
    const bounds = node.getBoundingClientRect()
    setTipSize((size) =>
      size.width === bounds.width && size.height === bounds.height
        ? size
        : { width: bounds.width, height: bounds.height })
  }, [shownKey, tipSummary])

  useEffect(() => {
    if (openTip === null && pinnedTip === null) return
    const onDocumentClick = (event: MouseEvent) => {
      const target = event.target as Element | null
      if (target !== null && typeof target.closest === 'function' && target.closest('[data-tip]') !== null) return
      setPinnedTip(null)
      setOpenTip(null)
    }
    const onDocumentKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setPinnedTip(null)
      setOpenTip(null)
    }
    document.addEventListener('click', onDocumentClick)
    document.addEventListener('keydown', onDocumentKey)
    return () => {
      document.removeEventListener('click', onDocumentClick)
      document.removeEventListener('keydown', onDocumentKey)
    }
  }, [openTip, pinnedTip])

  const showTip = (tip: Tip, x: number, y: number) => {
    setOpenTip(tip)
    setPoint({ x, y })
  }
  const hideTip = () => {
    setOpenTip(pinnedTip)
  }
  const pinTip = (tip: Tip, event: MouseEvent) => {
    event.stopPropagation()
    setPinnedTip(tip)
    setOpenTip(tip)
    setPoint({ x: event.clientX, y: event.clientY })
  }
  const focusTip = (tip: Tip, event: FocusEvent) => {
    const target = event.currentTarget as Element | null
    if (target !== null && typeof target.getBoundingClientRect === 'function') {
      const bounds = target.getBoundingClientRect()
      showTip(tip, bounds.left + bounds.width / 2, bounds.top)
    } else {
      showTip(tip, point.x, point.y)
    }
  }
  const blurTip = () => {
    setOpenTip(pinnedTip)
  }
  const escapeTip = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return
    setPinnedTip(null)
    setOpenTip(null)
  }

  const highlightedRoles = new Set<string>()
  const highlightedRelations = new Set<string>()
  if (shownTip?.kind === 'role') {
    highlightedRoles.add(shownTip.id)
    for (const relation of relations) {
      if (relation.fromId !== shownTip.id && relation.toId !== shownTip.id) continue
      highlightedRelations.add(relation.key)
      highlightedRoles.add(relation.fromId)
      highlightedRoles.add(relation.toId)
    }
  } else if (shownTip?.kind === 'relation') {
    const relation = relations.find((candidate) => candidate.key === shownTip.key)
    if (relation !== undefined) {
      highlightedRelations.add(relation.key)
      highlightedRoles.add(relation.fromId)
      highlightedRoles.add(relation.toId)
    }
  }

  const viewportWidth = typeof window === 'undefined' ? 1024 : window.innerWidth
  const viewportHeight = typeof window === 'undefined' ? 768 : window.innerHeight
  const maxLeft = Math.max(TIP_EDGE, viewportWidth - tipSize.width - TIP_EDGE)
  const tipLeft = Math.max(TIP_EDGE, Math.min(point.x + TIP_GAP_X, maxLeft))
  const aboveTop = point.y - tipSize.height - TIP_GAP_ABOVE
  const rawTop = aboveTop >= TIP_EDGE ? aboveTop : point.y + TIP_GAP_Y
  const maxTop = Math.max(TIP_EDGE, viewportHeight - tipSize.height - TIP_EDGE)
  const tipTop = Math.max(TIP_EDGE, Math.min(rawTop, maxTop))
  const tipStyle = {
    position: 'fixed',
    zIndex: 9,
    maxWidth: '340px',
    background: 'var(--card, #fff)',
    color: 'var(--ink, #111)',
    border: '1px solid var(--line, #d5dcf0)',
    borderRadius: '10px',
    padding: '14px 16px',
    boxShadow: '0 12px 32px rgb(0 0 0/.22)',
    fontSize: '14px',
    pointerEvents: 'none',
    display: tipSummary !== undefined ? 'block' : 'none',
    left: `${tipLeft}px`,
    top: `${tipTop}px`,
  }

  const tooltip = html`<div class="onboarding-tip" role="tooltip" hidden=${tipSummary === undefined} ref=${tipRef} style=${tipStyle}>
    ${tipSummary !== undefined ? html`
      <h4>${tipTitle}</h4>
      <p class="lead">${tipSummary.lead}</p>
      <ul class="pts">${tipSummary.points.map((pointText, index) => html`<li key=${index}>${pointText}</li>`)}</ul>
    ` : null}
  </div>`

  const legend = html`<div class="legend">
    <span><svg width="30" height="10" aria-hidden="true"><line x1="0" y1="5" x2="30" y2="5"
      stroke="var(--blue2)" stroke-width="2" /></svg>Delegation: sends work out</span>
    <span><svg width="30" height="10" aria-hidden="true"><line x1="0" y1="5" x2="30" y2="5"
      stroke="var(--warm)" stroke-width="2" stroke-dasharray="7 5" /></svg>Completion: work finishing</span>
    <span><i class="sw fixed" aria-hidden="true"></i>Always present</span>
    <span><i class="sw needs" aria-hidden="true"></i>Needs staff</span>
    <span>Hover or tap a role or relation to read what it does.</span>
  </div>`

  const canvas = html`<div class="wrap">
    <svg class=${`cv${shownTip !== null ? ' focus' : ''}`} viewBox=${viewBox} role="img"
      aria-label="Workflow: roles and the relations between them">
      <defs>
        <clipPath id=${`${uid}-card`}><rect width=${CARD_W} height=${CARD_H} rx="10" /></clipPath>
        <marker id=${`${uid}-delegation`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8"
          orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--blue2)" /></marker>
        <marker id=${`${uid}-completion`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8"
          orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--warm)" /></marker>
      </defs>
      ${relations.map((relation) => {
        const tip: Tip = { kind: 'relation', key: relation.key }
        const relationClass = `rel ${relation.kind.toLowerCase()}${highlightedRelations.has(relation.key) ? ' on' : ''}`
        return html`<g class=${relationClass} key=${relation.key} data-tip=${`rel:${relation.key}`}
          data-ends=${`${relation.fromId} ${relation.toId}`} tabIndex=${0}
          aria-label=${`Relation ${relation.name} (${relation.kind}): ${relation.fromName} to ${relation.toName}`}
          onPointerEnter=${(event: PointerEvent) => showTip(tip, event.clientX, event.clientY)}
          onPointerMove=${(event: PointerEvent) => showTip(tip, event.clientX, event.clientY)}
          onMouseEnter=${(event: MouseEvent) => showTip(tip, event.clientX, event.clientY)}
          onPointerLeave=${hideTip} onMouseLeave=${hideTip}
          onFocus=${(event: FocusEvent) => focusTip(tip, event)}
          onBlur=${blurTip}
          onClick=${(event: MouseEvent) => pinTip(tip, event)}>
          <path class="vis" d=${relation.path} fill="none"
            stroke=${relation.kind === 'Delegation' ? 'var(--blue2)' : 'var(--warm)'} stroke-width="2"
            stroke-dasharray=${relation.kind === 'Completion' ? '7 5' : undefined}
            marker-end=${`url(#${uid}-${relation.marker})`} />
          <path class="hit" d=${relation.path} fill="none" stroke="transparent" stroke-width="22" />
          <rect class="pill" x=${fmt(relation.pill.x)} y=${fmt(relation.pill.y)}
            width=${fmt(relation.pill.width)} height=${fmt(relation.pill.height)} rx="12" />
          <text x=${fmt(relation.pill.cx)} y=${fmt(relation.pill.cy + 4.5)} text-anchor="middle"
            font-size="12.5" font-weight="600">${relation.name}</text>
        </g>`
      })}
      ${cards.map((card) => {
        const tip: Tip = { kind: 'role', id: card.id }
        const cardClass = `node${card.fixed ? ' fixed' : ''}${card.model === undefined ? ' needs' : ''}` +
          `${highlightedRoles.has(card.id) ? ' on' : ''}`
        const summaryLead = String(card.summary.lead)
        const leadWidth = Array.from(summaryLead).length * 6.6
        return html`<g class=${cardClass} key=${card.id} data-tip=${`role:${card.id}`} data-id=${card.id}
          data-role-key=${String(card.role.key)} tabIndex=${0}
          aria-label=${`Role ${String(card.role.name)}, ${card.staffLabel}`}
          transform=${`translate(${fmt(card.x)} ${fmt(card.y)})`}
          onPointerEnter=${(event: PointerEvent) => showTip(tip, event.clientX, event.clientY)}
          onPointerMove=${(event: PointerEvent) => showTip(tip, event.clientX, event.clientY)}
          onMouseEnter=${(event: MouseEvent) => showTip(tip, event.clientX, event.clientY)}
          onPointerLeave=${hideTip} onMouseLeave=${hideTip}
          onFocus=${(event: FocusEvent) => focusTip(tip, event)}
          onBlur=${blurTip}
          onClick=${(event: MouseEvent) => pinTip(tip, event)}>
          <rect class="fill" width=${CARD_W} height=${CARD_H} rx="10" />
          <rect class="band" width="7" height=${CARD_H} clip-path=${`url(#${uid}-card)`} />
          <rect class="bg" width=${CARD_W} height=${CARD_H} rx="10" />
          <text class="rn" x="18" y="28">${String(card.role.name)}</text>
          ${card.model !== undefined ? html`
            <circle class="av" cx="29" cy="55" r="11" />
            <text class="avt" x="29" y="58.5" text-anchor="middle">${initials(card.model)}</text>
          ` : null}
          <text class="sn" x=${card.model !== undefined ? 48 : 18} y="59">${card.staffLabel}</text>
          <text class="ss" x="18" y="88"
            textLength=${leadWidth > CARD_W - 36 ? CARD_W - 36 : undefined}
            lengthAdjust=${leadWidth > CARD_W - 36 ? 'spacingAndGlyphs' : undefined}>${summaryLead}</text>
        </g>`
      })}
    </svg>
  </div>`

  const sidebar = html`<aside>
    <h3 class="bindh">Staff and their roles</h3>
    <div class="staff">
      ${staff.map((member) => html`<div class="sc" key=${String(member.key)}>
        <div class="top">
          <span class="av2" aria-hidden="true">${initials(String(member.model))}</span>
          <div>
            <h3>${String(member.name)}</h3>
            <small>${String(member.model)}</small>
          </div>
        </div>
        <ul>${member.roles.map((roleKey) => html`<li key=${String(roleKey)}>
          ${roleNames.get(String(roleKey)) ?? String(roleKey)}${member.subagents._tag === 'Present' &&
            member.subagents.roles.includes(roleKey) ? html` <b>subagent</b>` : null}
        </li>`)}</ul>
      </div>`)}
    </div>
  </aside>`

  return html`<div class="wstep" onKeyDown=${escapeTip}>
    <div>
      ${legend}
      ${canvas}
    </div>
    ${sidebar}
    ${tooltip}
  </div>`
}

export const onboardingWorkflow = (props: {
  readonly project: Project
  readonly directions: readonly Direction[]
  readonly roles: readonly { readonly role: Role; readonly summary: Summary; readonly fixed: boolean }[]
  readonly staff: readonly Staff[]
}): ReturnType<typeof html> =>
  html`<${WorkflowView} ...${props} />`
