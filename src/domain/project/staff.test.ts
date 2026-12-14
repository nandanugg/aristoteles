import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { Pane, Role, Runner, Thread, runnerId } from './staff.ts'

test('the one runner resolver names a pane by id and a thread by environment/thread', () => {
  const pane = Schema.decodeUnknownSync(Pane)({ _tag: 'Pane', id: '%3' })
  const thread = Schema.decodeUnknownSync(Thread)({ _tag: 'Thread', thread: 'thread-1', environment: 'environment-1' })
  expect(String(runnerId(pane))).toBe('%3')
  expect(String(runnerId(thread))).toBe('environment-1/thread-1')
  expect(Schema.is(Runner)(pane)).toBe(true)
  expect(Schema.is(Runner)(thread)).toBe(true)
})

test('a Role icon is an http or https web address', () => {
  const base = {
    key: 'role:host', _tag: 'Host' as const, name: 'host', icon: 'https://example.test/roles/host.svg',
    responsibility: {
      number: 1, acceptedIn: 1,
      value: { summary: { lead: 'Own the project.', points: ['Own its guidance.'] }, introduction: 'Read the brief.', duties: ['Own the project.'] },
    },
  }
  const decoded = Schema.decodeUnknownSync(Role)(base)
  expect(String(decoded.icon)).toBe('https://example.test/roles/host.svg')
  expect(() => Schema.decodeUnknownSync(Role)({ ...base, icon: 'ftp://example.test/roles/host.svg' })).toThrow()
  const { icon: _icon, ...missing } = base
  expect(() => Schema.decodeUnknownSync(Role)(missing)).toThrow()
})
