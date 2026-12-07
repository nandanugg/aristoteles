// The builders' guide (CLAUDE.md, with AGENTS.md linked to it) must follow the code it describes.
import { expect, test } from 'bun:test'
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { projectLine, proposalLine, questionLine, sessionLine, taskLine } from '../src/domain/project/events.ts'

const guide = readFileSync('CLAUDE.md', 'utf8')

test('AGENTS.md is a symlink to CLAUDE.md', () => {
  expect(lstatSync('AGENTS.md').isSymbolicLink()).toBe(true)
  expect(readlinkSync('AGENTS.md')).toBe('CLAUDE.md')
})

test('the guide links the public principles', () => {
  expect(existsSync('docs/principles.md')).toBe(true)
  expect(guide).toContain('(docs/principles.md)')
})

test('every backticked repo path in the guide exists', () => {
  const roots = /^(src|core|adapters|guides|skills|docs|test|bin)\//
  const paths = [...guide.matchAll(/`([^`\s]+)`/g)].map(([, path]) => path!).filter((path) => roots.test(path))
  expect(paths.length).toBeGreaterThan(10)
  expect(paths.filter((path) => !existsSync(path))).toEqual([])
})

const lines = { Project: projectLine, Task: taskLine, Session: sessionLine, Question: questionLine, Proposal: proposalLine }

test('the Lines table names every state and move of every line, and nothing else', () => {
  for (const [name, table] of Object.entries(lines)) {
    const row = guide.split('\n').find((line) => line.startsWith(`| ${name} |`))
    expect(row, `${name} row`).toBeDefined()
    const [, , states, moves] = row!.split('|').map((cell) => cell.trim())
    const shownStates = states!.split(',').map((state) => state.trim()).sort()
    const shownMoves = [...moves!.matchAll(/`(\w+)`/g)].map(([, move]) => move!).sort()
    const entries = Object.entries(table as Record<string, { moves: Record<string, unknown> }>)
    const realStates = entries.map(([state]) => state).filter((state) => state !== 'null').sort()
    const realMoves = [...new Set(entries.flatMap(([, entry]) => Object.keys(entry.moves)))].sort()
    expect(shownStates, `${name} states`).toEqual(realStates)
    expect(shownMoves, `${name} moves`).toEqual(realMoves)
  }
})
