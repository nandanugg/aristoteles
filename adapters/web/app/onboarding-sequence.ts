// The sequence thumbnail of one direction: role lifelines, stage bands and relation arrows
// derived from the direction's own stages and relations. Other directions that share a role
// appear faded as context. Clicking the thumbnail opens the same diagram full screen.
import { html } from 'htm/preact'
import { useId, useState } from 'preact/hooks'
import { Name, type Direction, type Role } from '../../../core/schema/project.ts'
import { modal } from './modal.ts'

type LaneKey = Direction['stages'][number]['role']

// One stage is one band; the relations leaving that stage follow its band in declared order.
const stepsOf = (direction: Direction, faded: boolean, prefix: string | undefined) => {
  type Step =
    | { readonly t: 'band'; readonly label: string; readonly faded: boolean }
    | {
      readonly t: 'arrow'
      readonly from: LaneKey
      readonly to: LaneKey
      readonly label: string
      readonly kind: 'go' | 'back'
      readonly faded: boolean
    }
  const roleByStage = new Map<string, LaneKey>()
  for (const stage of direction.stages) roleByStage.set(stage.name, stage.role)
  const label = (text: string) => prefix === undefined ? text : `${prefix} · ${text}`
  const steps: Step[] = []
  for (const stage of direction.stages) {
    steps.push({ t: 'band', label: label(stage.name), faded })
    for (const relation of direction.relations) {
      if (relation.from !== stage.name) continue
      const to = roleByStage.get(relation.to)
      if (to === undefined) continue
      steps.push({
        t: 'arrow',
        from: stage.role,
        to,
        label: label(relation.name),
        kind: relation.kind === 'Completion' ? 'back' : 'go',
        faded,
      })
    }
  }
  return steps
}

// A direction provides faded context only when it shares a role participant with this one.
const contextDirections = (direction: Direction, directions: readonly Direction[]): readonly Direction[] => {
  const currentRoles = new Set<LaneKey>(direction.stages.map((stage) => stage.role))
  const seen = new Set<string>([direction.name])
  const context: Direction[] = []
  for (const other of directions) {
    if (seen.has(other.name)) continue
    if (!other.stages.some((stage) => currentRoles.has(stage.role))) continue
    seen.add(other.name)
    context.push(other)
  }
  return context
}

function SequenceSvg({ direction, directions, roles }: {
  readonly direction: Direction
  readonly directions: readonly Direction[]
  readonly roles: readonly Role[]
}) {
  const rawId = useId()
  const uid = rawId.replace(/[^a-zA-Z0-9_-]/g, '')
  const roleName = (key: LaneKey): string => roles.find((role) => role.key === key)?.name ?? key
  const context = contextDirections(direction, directions)
  const currentRoles = new Set<LaneKey>(direction.stages.map((stage) => stage.role))
  const laneKeys: LaneKey[] = []
  const seenRoles = new Set<LaneKey>()
  const addLane = (key: LaneKey) => {
    if (seenRoles.has(key)) return
    seenRoles.add(key)
    laneKeys.push(key)
  }
  for (const stage of direction.stages) addLane(stage.role)
  for (const other of context) for (const stage of other.stages) addLane(stage.role)

  const maxChars = Math.max(1, ...laneKeys.map((key) => roleName(key).length))
  const boxWidth = Math.max(124, maxChars * 7.8 + 28)
  const gap = Math.max(160, boxWidth + 28)
  const left = boxWidth / 2 + 16
  const laneX = new Map<LaneKey, number>()
  laneKeys.forEach((key, index) => laneX.set(key, left + index * gap))
  const contentWidth = left * 2 + Math.max(0, laneKeys.length - 1) * gap
  const bandX = left - boxWidth / 2
  const bandWidth = Math.max(0, laneKeys.length - 1) * gap + boxWidth

  const steps = [
    ...context.flatMap((other) => stepsOf(other, true, other.name)),
    ...stepsOf(direction, false, undefined),
  ]

  let lo = 0
  let hi = contentWidth
  let y = 62
  let scopeTop: number | null = null
  let lastCurrentBottom: number | null = null
  let previousFaded = false
  const body: ReturnType<typeof html>[] = []
  let order = 0

  for (const step of steps) {
    if (!step.faded && previousFaded) y += 16
    if (step.t === 'band') {
      if (!step.faded && scopeTop === null) scopeTop = y - 8
      const top = y
      const bandBoxWidth = Math.max(bandWidth, step.label.length * 6.5 + 20)
      hi = Math.max(hi, bandX + bandBoxWidth + 8)
      body.push(html`<g class=${`band${step.faded ? ' out' : ''}`} key=${`band-${order++}`}>
        <rect x=${bandX} y=${top} width=${bandBoxWidth} height="24" rx="6" />
        <text x=${bandX + 10} y=${top + 16.5}>${step.label}</text>
      </g>`)
      y = top + 24 + 14
      if (!step.faded) lastCurrentBottom = top + 24
    } else {
      if (!step.faded && scopeTop === null) scopeTop = y - 8
      const lineY = y + 28
      const x1 = laneX.get(step.from) ?? left
      const x2 = laneX.get(step.to) ?? left
      const cls = `m ${step.kind}${step.faded ? ' out' : ''}`
      const marker = `url(#${uid}-${step.kind})`
      const half = step.label.length * 3.7 + 8
      if (x1 === x2) {
        const loopWidth = Math.min(64, Math.max(34, step.label.length * 3.7 + 10))
        const labelX = x1 + loopWidth / 2
        lo = Math.min(lo, labelX - half)
        hi = Math.max(hi, x1 + loopWidth + 4, labelX + half)
        body.push(html`<g class=${cls} key=${`arrow-${order++}`}>
          <path d=${`M ${x1} ${lineY - 10} h ${loopWidth} v 20 h -${loopWidth - 6}`}
            marker-end=${marker} />
          <text x=${labelX} y=${lineY - 16}>${step.label}</text>
        </g>`)
      } else {
        const dir = Math.sign(x2 - x1)
        const mid = (x1 + x2) / 2
        lo = Math.min(lo, mid - half)
        hi = Math.max(hi, mid + half)
        body.push(html`<g class=${cls} key=${`arrow-${order++}`}>
          <line x1=${x1} y1=${lineY} x2=${x2 - dir * 6} y2=${lineY} marker-end=${marker} />
          <text x=${mid} y=${lineY - 8}>${step.label}</text>
        </g>`)
      }
      y = lineY + 20
      if (!step.faded) lastCurrentBottom = lineY
    }
    previousFaded = step.faded
  }

  const scopeLabel = `Scope of ${direction.name}`
  const scopeNeeded = scopeLabel.length * 7.2 + 28
  const x0 = Math.min(0, lo - 6)
  let x1 = Math.max(contentWidth, hi + 6)
  if (x1 - x0 < scopeNeeded) x1 = x0 + scopeNeeded
  const viewWidth = x1 - x0
  const scopeBottom = lastCurrentBottom === null ? y + 24 : lastCurrentBottom + 30
  const height = Math.max(y + 26, scopeBottom + 18, 140)

  let scope: ReturnType<typeof html> | null = null
  if (scopeTop !== null && lastCurrentBottom !== null) {
    const s0 = scopeTop
    const s1 = lastCurrentBottom + 30
    scope = html`<g class="scope">
      <rect x=${x0 + 4} y=${s0} width=${viewWidth - 8} height=${s1 - s0} rx="10" />
      <text x=${x1 - 14} y=${s1 - 9} text-anchor="end">${scopeLabel}</text>
    </g>`
  }

  const heads = laneKeys.map((key) => {
    const x = laneX.get(key) ?? left
    const faded = !currentRoles.has(key)
    return html`<g key=${`lane-${key}`}>
      <g class=${`ph${faded ? ' out' : ''}`}>
        <rect x=${x - boxWidth / 2} y="8" width=${boxWidth} height="34" rx="8" />
        <text x=${x} y="30">${roleName(key)}</text>
      </g>
      <line class="life" x1=${x} y1="42" x2=${x} y2=${height - 8} />
    </g>`
  })

  return html`<svg class="seq" viewBox=${`${x0} 0 ${viewWidth} ${height}`} role="img"
      aria-label=${`Sequence of ${direction.name}`}>
    <defs>
      <marker id=${`${uid}-go`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7"
        markerHeight="7" orient="auto-start-reverse">
        <path d="M0 0L10 5L0 10z" fill="var(--blue2)" />
      </marker>
      <marker id=${`${uid}-back`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7"
        markerHeight="7" orient="auto-start-reverse">
        <path d="M0 0L10 5L0 10z" fill="var(--warm)" />
      </marker>
    </defs>
    ${scope}
    ${heads}
    ${body}
  </svg>`
}

export const sequenceSvg = (props: Parameters<typeof SequenceSvg>[0]): ReturnType<typeof html> =>
  html`<${SequenceSvg} ...${props} />`

function DirectionSequence({ direction, directions, roles }: {
  readonly direction: Direction
  readonly directions: readonly Direction[]
  readonly roles: readonly Role[]
}) {
  const [open, setOpen] = useState(false)
  return [
    html`<button type="button" class="seqbtn" aria-label=${`Enlarge the sequence of ${direction.name}`}
      onClick=${() => setOpen(true)}>
      ${sequenceSvg({ direction, directions, roles })}
    </button>`,
    open ? modal({
      title: Name.make('How the work runs'),
      kind: Name.make('full'),
      headingAside: html`<span class="seq-direction">${direction.name}</span>`,
      onClose: () => setOpen(false),
      children: html`${sequenceSvg({ direction, directions, roles })}
        <p class="note">Inside the dashed area is what this direction covers; faded steps belong to the direction named beside them. Blue sends work on, orange brings it back.</p>`,
    }) : null,
  ]
}

export const directionSequence = (props: Parameters<typeof DirectionSequence>[0]): ReturnType<typeof html> =>
  html`<${DirectionSequence} ...${props} />`
