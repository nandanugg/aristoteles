// The directions step: each host-drafted direction is a folded column the owner opens to read
// its owner-facing summary and its sequence thumbnail. Folding respects reduced motion, and a
// click on the thumbnail opens the sequence full screen. Every change goes through the host.
import { html } from 'htm/preact'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Direction, Role } from '../../../core/schema/project.ts'
import { directionSequence } from './onboarding-sequence.ts'

const prefersReducedMotion = (): boolean =>
  typeof globalThis.matchMedia === 'function' &&
  globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches

const sourceText = (source: Direction['source']): string =>
  source._tag === 'Local' ? 'Written for this project'
    : `Company: ${source.repository} @ ${source.commit}, ${source.folder}`

function DirectionColumn({ direction, directions, roles, open, onToggle }: {
  readonly direction: Direction
  readonly directions: readonly Direction[]
  readonly roles: readonly Role[]
  readonly open: boolean
  readonly onToggle: () => void
  readonly key: string
}) {
  const details = useRef<HTMLDetailsElement>(null)
  const animation = useRef<Animation | null>(null)

  useLayoutEffect(() => {
    const current = details.current
    if (current === null) return
    const prior = animation.current
    if (prior !== null) {
      prior.onfinish = null
      prior.cancel()
      animation.current = null
    }
    const body = current.querySelector<HTMLElement>('.foldbody')
    if (body === null || prefersReducedMotion() || typeof body.animate !== 'function') {
      current.open = open
      return
    }
    if (open) {
      current.open = true
      const height = body.scrollHeight
      const run = body.animate(
        [{ height: '0px', opacity: 0 }, { height: `${height}px`, opacity: 1 }],
        { duration: 240, easing: 'cubic-bezier(.2,.7,.2,1)' },
      )
      animation.current = run
      run.onfinish = () => {
        if (animation.current === run) animation.current = null
      }
    } else {
      if (!current.open) return
      const height = body.scrollHeight
      const run = body.animate(
        [{ height: `${height}px`, opacity: 1 }, { height: '0px', opacity: 0 }],
        { duration: 190, easing: 'ease-in' },
      )
      animation.current = run
      run.onfinish = () => {
        if (animation.current !== run) return
        current.open = false
        animation.current = null
      }
    }
    return () => {
      const running = animation.current
      if (running !== null) {
        running.onfinish = null
        running.cancel()
        animation.current = null
      }
    }
  }, [open])

  return html`<details class="col" ref=${details}>
    <summary onClick=${(event: Event) => {
      event.preventDefault()
      onToggle()
    }}><h3>${direction.name}</h3></summary>
    <div class="foldbody">
      <div class="colhd">
        <p class="lead">${direction.summary.lead}</p>
        <ul class="pts">${direction.summary.points.map((point, index) =>
          html`<li key=${index}>${point}</li>`)}</ul>
        <p class="src">${sourceText(direction.source)}</p>
      </div>
      <div class="sec">
        <h4>HOW THE WORK RUNS</h4>
        ${directionSequence({ direction, directions, roles })}
      </div>
    </div>
  </details>`
}

export const directionColumn = (props: Parameters<typeof DirectionColumn>[0]): ReturnType<typeof html> =>
  html`<${DirectionColumn} ...${props} />`

function OnboardingDirections({ directions, roles }: {
  readonly directions: readonly Direction[]
  readonly roles: readonly Role[]
}) {
  const [opened, setOpened] = useState<ReadonlySet<number>>(() => new Set())

  const setAll = (open: boolean) => {
    setOpened(open ? new Set(directions.map((_, index) => index)) : new Set())
  }
  const toggle = (index: number) => {
    setOpened((current) => {
      const next = new Set(current)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  return html`<section class="directions-step" aria-label="Directions">
    <p class="sintro">Directions are the principles that guide the work and every result it produces.</p>
    ${directions.length === 0
      ? html`<p class="muted" role="status">The host is drafting the directions.</p>`
      : html`<div class="foldbar">
          <button type="button" onClick=${() => setAll(true)}>Open all</button>
          <button type="button" onClick=${() => setAll(false)}>Fold all</button>
        </div>
        <div class="cols">${directions.map((direction, index) => directionColumn({
          key: `${direction.name}:${index}`,
          direction,
          directions,
          roles,
          open: opened.has(index),
          onToggle: () => toggle(index),
        }))}</div>`}
  </section>`
}

export const onboardingDirections = (props: Parameters<typeof OnboardingDirections>[0]): ReturnType<typeof html> =>
  html`<${OnboardingDirections} ...${props} />`
