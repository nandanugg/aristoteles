import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { programs } from './architecture-projects.probe.ts'
import { ceilingDigest, compareBaseline, keyOf, scan } from './architecture-scan.probe.ts'
import baseline from './domain-primitive-baseline.json' with { type: 'json' }
import ceiling from './domain-primitive-baseline-u0.json' with { type: 'json' }

const ROOT = resolve(import.meta.dir, '../..')

test('the surviving U0 findings are frozen and unique', () => {
  expect(ceilingDigest(ceiling)).toBe('aa758d9a1260ec31dffe11b4a7f814871c33c4fa9d38eea1f704d0a3daf50733')
  expect(new Set(ceiling).size).toBe(ceiling.length)
})

// The checker can print a readonly array element as either [] or <0>.
// Reconcile only the same declaration, source tokens, rule, and element path.
const baselineKeys = new Set(baseline.map(keyOf))

test('both project type graphs match the shrinking baseline exactly', () => {
  const { engine, browser } = programs(ROOT)
  const measured = new Map([engine, browser]
    .flatMap((program) => scan(program, ROOT))
    .map((finding) => [keyOf(finding), finding]))
  const normalized = [...measured.values()].map((finding) => {
    if (baselineKeys.has(keyOf(finding))) return finding
    const equivalent = { ...finding, path: finding.path.replaceAll('[]', '<0>') }
    return baselineKeys.has(keyOf(equivalent)) ? equivalent : finding
  })
  expect(new Set(normalized.map(keyOf)).size).toBe(measured.size)
  expect(compareBaseline(normalized, baseline, ceiling)).toEqual({
    newFindings: [], staleBaseline: [], outsideCeiling: [], duplicateEntries: 0,
  })
}, 120_000)

// The work page stylesheet is read as source here, with the other structure checks.
const workPageCss = readFileSync(resolve(ROOT, 'adapters/web/app/work-page.css'), 'utf8')

test('the work page reduces motion under the browser reduced-motion preference', () => {
  const section = workPageCss.slice(workPageCss.indexOf('@media (prefers-reduced-motion: reduce)'))
  expect(workPageCss).toContain('@media (prefers-reduced-motion: reduce)')
  expect(section).toContain('animation: none !important')
  expect(section).toContain('transition: none !important')
})

test('the work page turns off motion under the calm class', () => {
  expect(workPageCss).toContain('html.calm')
  expect(workPageCss).toContain('animation: none !important')
  expect(workPageCss).toContain('transition: none !important')
})

test('the work page stacks the staff panel under the drawing on narrow screens', () => {
  const section = workPageCss.slice(workPageCss.indexOf('@media (max-width: 1100px)'))
  expect(workPageCss).toContain('@media (max-width: 1100px)')
  expect(section).toContain('grid-template-columns: minmax(0, 1fr)')
  expect(section).toContain('.wk .side')
})

test('the work page scrolls normally on narrow screens', () => {
  const section = workPageCss.slice(workPageCss.indexOf('@media (max-width: 1100px)'))
  expect(section).toContain('body:has(.wk) { overflow: auto; }')
  expect(section).toContain('overflow: visible;')
})

test('the work page fades a removed role card with a dashed border', () => {
  expect(workPageCss).toContain('.wk .node.removed { opacity: 0.55; }')
  expect(workPageCss).toContain('.wk .node.removed rect.bg')
  expect(workPageCss).toContain('stroke-dasharray: 6 4;')
})
