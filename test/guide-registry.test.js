// B39: the registry is the only source of guidance. Long topics are referenced by a command
// or by the docs; every short guide is referenced by code; and the narrow scans below catch
// command pointers, refusal hints, and review questions written inline again.
import { expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import {
  COMMANDS, LONG_GUIDES, REFUSAL_HINTS, REVIEW_QUESTIONS, SHORT_GUIDES,
} from '../guides/registry.ts'

const ROOT = resolve(import.meta.dir, '..')
const files = (dir, filter) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name)
  return entry.isDirectory() ? files(path, filter) : filter(path) ? [path] : []
})
const sourceFiles = ['adapters', 'core', 'src', 'bin']
  .flatMap((folder) => files(join(ROOT, folder), (path) => /\.(ts|js)$/u.test(path)))
const source = sourceFiles.map((path) => readFileSync(path, 'utf8')).join('\n')
const docs = [
  ...files(join(ROOT, 'guides'), (path) => path.endsWith('.md')),
  join(ROOT, 'README.md'), join(ROOT, 'skills/aristoteles/SKILL.md'),
].map((path) => readFileSync(path, 'utf8')).join('\n')

test('every registered long guide is referenced by a command or by the docs', () => {
  const commandTopics = new Set(COMMANDS.flatMap((command) => command.guides))
  for (const id of Object.keys(LONG_GUIDES)) {
    const documented = new RegExp('work guide ' + id + '\\b', 'u').test(docs)
    expect(commandTopics.has(id) || documented, id).toBe(true)
  }
})

test('every short guide and review question is referenced by code by id', () => {
  const hints = new Set(Object.values(REFUSAL_HINTS))
  for (const id of Object.keys(SHORT_GUIDES)) {
    const used = source.includes(`'${id}'`) || source.includes(`"${id}"`) || hints.has(id)
    expect(used, id).toBe(true)
  }
  for (const id of Object.keys(REVIEW_QUESTIONS)) {
    expect(source, id).toContain(`reviewQuestion('${id}')`)
    expect(source, id).not.toContain(REVIEW_QUESTIONS[id])
  }
  for (const id of Object.values(REFUSAL_HINTS))
    expect(source, id).not.toContain(SHORT_GUIDES[id])
})

// Collect the literal text of strings and template literals, ignoring comments.
const literals = (path) => {
  const text = readFileSync(path, 'utf8')
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const found = []
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) found.push(node.text)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

test('command pointers are shown only through the guide registry', () => {
  const pointers = [
    'adapters/cli/guide.ts', 'adapters/cli/project.ts', 'adapters/words/project.ts',
    'adapters/live/bootstrap.ts', 'adapters/live/project-runs.ts',
  ]
  const command = /\bwork (guide|wait|ping|report|review|split|join-parts|redistribute|send-back|assess|try-again|take-as-is|drop|stopped|question|answer|onboard|project|session|usage|send|brief|act|status|doctor|start|stop|help|skill)\b/u
  for (const file of pointers) {
    const inline = literals(join(ROOT, file)).filter((value) => command.test(value))
    expect(inline, file).toEqual([])
  }
})

test('no guide tells the owner to run a setup or session command', () => {
  const guideText = files(join(ROOT, 'guides'), (path) => path.endsWith('.md'))
    .map((path) => readFileSync(path, 'utf8')).join('\n')
  const imperative = /owner[^\n]{0,120}(run|runs|must run|should run|then run|execute)[^\n]{0,120}work (session|onboard|start|stop)/iu
  expect(guideText).not.toMatch(imperative)
  expect(guideText).toContain('The owner never runs a setup or session command')
})

test('review questions are shown only through the guide registry', () => {
  const question = /^(Does|Is|Do|Can|Where|Are|What)\b.*\?$/u
  const inline = literals(join(ROOT, 'src/domain/project/proposal-review.ts'))
    .filter((value) => question.test(value))
  expect(inline).toEqual([])
})
