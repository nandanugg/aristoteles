/// <reference types="bun-types" />
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const css = readFileSync(new URL('./work-page.css', import.meta.url), 'utf8')

test('the work page reduces motion under the browser reduced-motion preference', () => {
  const section = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))
  expect(css).toContain('@media (prefers-reduced-motion: reduce)')
  expect(section).toContain('animation: none !important')
  expect(section).toContain('transition: none !important')
})

test('the work page turns off motion under the calm class', () => {
  expect(css).toContain('html.calm')
  expect(css).toContain('animation: none !important')
  expect(css).toContain('transition: none !important')
})

test('the work page stacks the staff panel under the drawing on narrow screens', () => {
  const section = css.slice(css.indexOf('@media (max-width: 1100px)'))
  expect(css).toContain('@media (max-width: 1100px)')
  expect(section).toContain('grid-template-columns: minmax(0, 1fr)')
  expect(section).toContain('.wk .side')
})

test('the work page scrolls normally on narrow screens', () => {
  const section = css.slice(css.indexOf('@media (max-width: 1100px)'))
  expect(section).toContain('body:has(.wk) { overflow: auto; }')
  expect(section).toContain('overflow: visible;')
})

test('the work page fades a removed role card with a dashed border', () => {
  expect(css).toContain('.wk .node.removed { opacity: 0.55; }')
  expect(css).toContain('.wk .node.removed rect.bg')
  expect(css).toContain('stroke-dasharray: 6 4;')
})
