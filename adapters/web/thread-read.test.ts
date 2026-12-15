import { afterEach, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Schema } from 'effect'
import { Address, Name, Project, StaffSessionKey, Words, runnerId, type Of } from '../../core/schema/project.ts'
import { threadHref } from '../words/project.ts'
import { readThreadNames } from './thread-read.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const root = () => {
  const made = mkdtempSync(join(tmpdir(), 'thread-read-'))
  roots.push(made)
  return made
}
const session = (key: string): Of<typeof StaffSessionKey> => StaffSessionKey.make('session:' + key.repeat(32))
const thread = (id: string) => ({
  _tag: 'Thread' as const, thread: Address.Thread.make(id), environment: Address.Environment.make('environment-1'),
})
const projectWith = (sessions: readonly unknown[]) => Schema.decodeUnknownSync(Project)({
  owner: { _tag: 'Human' },
  roles: {
    host: { key: 'role:host', name: 'Host', icon: 'https://example.test/roles/host.svg' },
    pipeline: { key: 'role:pipeline', name: 'Pipeline', icon: 'https://example.test/roles/pipeline.svg' },
    work: [],
    removed: [],
  },
  openedIn: 1, proposals: [], sessions, tasks: [], questions: [], acts: [],
  phase: { _tag: 'Onboarding' }, changedIn: 1, read: 1,
})
const liveThread = (key: Of<typeof StaffSessionKey>, id: string) => ({
  _tag: 'Live', key, staff: 'staff:host', staffedIn: 1, startedIn: 1, changedIn: 1,
  address: thread(id),
})
const pausedThread = (key: Of<typeof StaffSessionKey>, id: string) => ({
  _tag: 'Paused', key, staff: 'staff:host', staffedIn: 1, startedIn: 1, changedIn: 2,
  address: thread(id), usage: { _tag: 'NotReported' },
})
const ended = (key: Of<typeof StaffSessionKey>) => ({
  _tag: 'Ended', key, staff: 'staff:host', staffedIn: 1, startedIn: 1, changedIn: 3, usage: { _tag: 'NotReported' },
})
const pane = (key: Of<typeof StaffSessionKey>) => ({
  _tag: 'Live', key, staff: 'staff:host', staffedIn: 1, startedIn: 1, changedIn: 1,
  address: { _tag: 'Pane', id: Address.Pane.make('%1') },
})
// T3 Code's raw thread JSON names the display title `title`; readThreadNames returns the
// parsed contract's ruled `name`.
const show = (threadId: string, values: { readonly title?: string | null; readonly link?: string | null } = {}) =>
  JSON.stringify({
    thread: {
      threadId, status: 'running', activeRunId: 'run:1', pendingRequestCount: 0, settledAt: null,
      title: values.title === undefined ? null : values.title,
      link: values.link === undefined ? `https://app.t3.codes/threads/example/${threadId}` : values.link,
    },
    messages: [],
    error: null,
  })

// A stub t3 whose `thread show <id>` cats `<T3_STUB_DIR>/<id>.json`, or fails when absent.
const stub = (home: string): void => {
  const versions = join(home, 'runtime', 'versions', '0.1.14')
  mkdirSync(versions, { recursive: true })
  const file = join(versions, 't3')
  writeFileSync(file, [
    '#!/bin/sh',
    'if [ "$1 $2" = "thread show" ]; then cat "$T3_STUB_DIR/$3.json" 2>/dev/null; exit $?; fi',
    'exit 1',
    '',
  ].join('\n'))
  chmodSync(file, 0o755)
}
const env = (home: string) => ({
  T3CODE_HOME: home, HOME: home, PATH: process.env.PATH ?? '', T3_STUB_DIR: join(home, 'show'),
})

// Two active Thread sessions, one Ended session with no address and one Pane session: only
// the active Thread sessions are read, and the map is keyed by their session keys.
test('readThreadNames reads the live name and link of live and paused thread sessions only', () => {
  const home = root()
  stub(home)
  const dir = join(home, 'show')
  mkdirSync(dir)
  const a = session('a')
  const b = session('b')
  const c = session('c')
  const d = session('d')
  writeFileSync(join(dir, 'thread-a.json'), show('thread-a', { title: 'Host thread' }))
  writeFileSync(join(dir, 'thread-b.json'), show('thread-b', { title: '  ', link: 'https://t3.test/threads/b' }))
  const project = projectWith([
    liveThread(a, 'thread-a'),
    pausedThread(b, 'thread-b'),
    ended(c),
    pane(d),
  ])
  const reads = readThreadNames(home, project, env(home))
  expect([...reads.keys()].sort()).toEqual([a, b])
  expect(reads.get(a)).toEqual({
    name: Name.make('Host thread'), href: Words.make('https://app.t3.codes/threads/example/thread-a'),
  })
  expect(reads.get(b)).toEqual({ name: null, href: Words.make('https://t3.test/threads/b') })
  expect(reads.has(c)).toBe(false)
  expect(reads.has(d)).toBe(false)
})

test('readThreadNames falls back to the thread link when t3 reports no link', () => {
  const home = root()
  stub(home)
  const dir = join(home, 'show')
  mkdirSync(dir)
  const key = session('e')
  writeFileSync(join(dir, 'thread-e.json'), show('thread-e', { title: 'No link', link: null }))
  const project = projectWith([liveThread(key, 'thread-e')])
  const reads = readThreadNames(home, project, env(home))
  expect(reads.get(key)).toEqual({
    name: Name.make('No link'),
    href: Words.make(threadHref(runnerId(thread('thread-e')))),
  })
})

test('readThreadNames falls back to the thread address when the t3 read fails or t3 is missing', () => {
  const home = root()
  stub(home)
  const key = session('f')
  const project = projectWith([liveThread(key, 'thread-f')])
  const failed = readThreadNames(home, project, env(home))
  expect(failed.get(key)).toEqual({
    name: null, href: Words.make(threadHref(runnerId(thread('thread-f')))),
  })
  const missingHome = join(home, 'empty')
  mkdirSync(missingHome)
  const missing = readThreadNames(home, project, {
    T3CODE_HOME: missingHome, HOME: missingHome, PATH: '', T3_STUB_DIR: join(home, 'show'),
  })
  expect(missing.get(key)).toEqual({
    name: null, href: Words.make(threadHref(runnerId(thread('thread-f')))),
  })
})
