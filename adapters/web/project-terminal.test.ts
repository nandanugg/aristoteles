import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect, Schema } from 'effect'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { Address, ReadPosition, staffedIn, type Project } from '../../core/schema/project.ts'
import { open, create, session, startSession, withJournal } from '../../src/store/project.probe.ts'
import { bootstrapSocket } from '../live/bootstrap.ts'
import { TerminalCells, TerminalInput, TerminalTransport } from '../../core/schema/terminal.ts'
import { startProjectServer } from './project-server.ts'
import { terminalRequest } from './project-terminal.ts'

const mux = (dir: string, ...args: string[]) =>
  Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
const journalEvents = (path: string) => Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(
  Effect.flatMap((journal) => journal.eventsAfter(ReadPosition.make(0))))))
const endpoint = () => new URL('http://127.0.0.1:4184/api/project/terminal')
const ownerHeaders = (url: URL) => ({
  host: url.host, origin: url.origin, 'content-type': 'application/json',
})
const read = (dir: string, url: URL, project: Project, key = session.key, origin = url.origin) =>
  Effect.runPromise(terminalRequest(dir, url, new Request(url, {
    method: 'POST', headers: { ...ownerHeaders(url), origin },
    body: JSON.stringify(Schema.encodeSync(TerminalTransport)({ _tag: 'Read', session: key })),
  }), project))
const post = (dir: string, url: URL, project: Project, message: unknown, origin = url.origin) =>
  Effect.runPromise(terminalRequest(dir, url, new Request(url, {
    method: 'POST', headers: { ...ownerHeaders(url), origin },
    body: JSON.stringify(message),
  }), project))
const reply = async (response: Response) => Schema.decodeUnknownSync(TerminalTransport, {
  onExcessProperty: 'error',
})(await response.json())
const rows = (text: string): readonly string[] => {
  if (text === '') return []
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  return body === '' ? [] : body.split('\n')
}
const booted = (dir: string) => {
  const run = session.key.slice('session:'.length)
  expect(mux(dir, 'new-session', '-d', '-s', 'boot-' + run, '-c', dir,
    '--', 'bash', '--noprofile', '--norc', '-i').exitCode).toBe(0)
  const pane = mux(dir, 'list-panes', '-t', '=boot-' + run, '-F', '#{pane_id}').stdout.toString().trim()
  expect(pane).toMatch(/^%\d+$/u)
  // bash -i prints its prompt once it is ready; a loaded test machine can take a moment.
  for (let index = 0; index < 100; index++) {
    if (mux(dir, 'capture-pane', '-p', '-t', pane).stdout.toString().includes('bash-')) return pane
    Bun.sleepSync(20)
  }
  throw new Error('The pane never printed its shell prompt')
}
// The page authenticates the owner through the directory's Git configuration.
const ownerUnderGit = (dir: string) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}

test('the checked terminal transport reads, types and navigates without journaling', () => withJournal(async (path) => {
  const dir = dirname(path)
  const pane = booted(dir)
  const project = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    yield* startSession(journal, opened.state, {
      key: session.key, staff: session.staff, address: { _tag: 'Pane', address: Address.Pane.make(pane) },
      staffedIn: staffedIn(opened.state),
    })
    return yield* readOpenProject(journal)
  })))
  const before = await journalEvents(path)
  try {
    const url = endpoint()
    const shown = await read(dir, url, project)
    expect(shown.status).toBe(200)
    expect(await reply(shown)).toMatchObject({ _tag: 'Capture', session: session.key, pane, cols: 80, rows: 24,
      history: '', screen: expect.stringContaining('bash-') })

    const literal = '$(touch ' + dir + '/terminal-injection-marker); echo Enter'
    const typed = await post(dir, url, project, Schema.encodeSync(TerminalTransport)({
      _tag: 'Write', session: session.key, text: TerminalInput.make(literal),
    }))
    expect(typed.status).toBe(200)
    expect(await reply(typed)).toMatchObject({ _tag: 'Sent' })
    const visibleLiteral = mux(dir, 'capture-pane', '-p', '-t', pane).stdout.toString()
    expect(visibleLiteral).toContain('$(touch ')
    expect(visibleLiteral).toContain('echo Enter')
    expect(await Bun.file(dir + '/terminal-injection-marker').exists()).toBe(false)

    await post(dir, url, project, Schema.encodeSync(TerminalTransport)({
      _tag: 'Key', session: session.key, key: 'CtrlC',
    }))

    await post(dir, url, project, Schema.encodeSync(TerminalTransport)({
      _tag: 'Write', session: session.key, text: TerminalInput.make('echo typed-into-the-pane'),
    }))
    await post(dir, url, project, Schema.encodeSync(TerminalTransport)({
      _tag: 'Key', session: session.key, key: 'Enter',
    }))
    await Bun.sleep(200)
    expect(await reply(await read(dir, url, project))).toMatchObject({
      _tag: 'Capture', screen: expect.stringContaining('typed-into-the-pane'),
    })

    // A semicolon is literal text, not a tmux command separator.
    await post(dir, url, project, Schema.encodeSync(TerminalTransport)({
      _tag: 'Write', session: session.key, text: TerminalInput.make('echo A;B'),
    }))
    await post(dir, url, project, Schema.encodeSync(TerminalTransport)({
      _tag: 'Key', session: session.key, key: 'Enter',
    }))
    await Bun.sleep(200)
    expect(await reply(await read(dir, url, project))).toMatchObject({
      _tag: 'Capture', screen: expect.stringContaining('A;B'),
    })

    // The pane's rows that scrolled off come with the screen: the page writes them into its
    // own scrollback once and reads only the later additions.
    await post(dir, url, project, Schema.encodeSync(TerminalTransport)({
      _tag: 'Write', session: session.key, text: TerminalInput.make('seq 1 100'),
    }))
    await post(dir, url, project, Schema.encodeSync(TerminalTransport)({
      _tag: 'Key', session: session.key, key: 'Enter',
    }))
    await Bun.sleep(300)
    const scrolled = await reply(await read(dir, url, project))
    expect(scrolled._tag).toBe('Capture')
    if (scrolled._tag !== 'Capture') throw new Error('expected a capture')
    expect(rows(scrolled.history)).toContain('1')
    expect(rows(scrolled.history)).toContain('70')
    expect(rows(scrolled.screen)).toContain('100')
    expect(rows(scrolled.screen)).toHaveLength(24)

    // A paste over 8192 characters goes in consecutive Writes; the pane still gets all of it.
    const paste = ['P'.repeat(8192), 'PASTE-END-MARKER' + 'Q'.repeat(100)]
    for (const text of paste) {
      const sent = await post(dir, url, project, Schema.encodeSync(TerminalTransport)({
        _tag: 'Write', session: session.key, text: TerminalInput.make(text),
      }))
      expect(sent.status).toBe(200)
    }
    await Bun.sleep(300)
    const pasted = mux(dir, 'capture-pane', '-p', '-J', '-t', pane).stdout.toString()
    expect(pasted).toContain('PASTE-END-MARKER')
    await post(dir, url, project, Schema.encodeSync(TerminalTransport)({
      _tag: 'Key', session: session.key, key: 'CtrlC',
    }))

    // Fit to box gives the pane a new size; the next read reports what tmux gave it.
    const resized = await post(dir, url, project, Schema.encodeSync(TerminalTransport)({
      _tag: 'Resize', session: session.key, cols: TerminalCells.make(100), rows: TerminalCells.make(30),
    }))
    expect(resized.status).toBe(200)
    expect(await reply(resized)).toMatchObject({ _tag: 'Sent' })
    expect(await reply(await read(dir, url, project))).toMatchObject({ _tag: 'Capture', cols: 100, rows: 30 })

    const foreign = await post(dir, url, project, { _tag: 'Write', session: session.key, text: 'echo foreign' },
      'http://127.0.0.1:9999')
    expect(foreign.status).toBe(403)
    expect((await reply(foreign))._tag).toBe('Refusal')
    // A read carries the same Origin; another page cannot read the pane either.
    expect((await read(dir, url, project, session.key, 'https://other.example')).status).toBe(403)
    // A browser GET has no Origin for the server to check, and the handler gives the same 403
    // the server gate gives; there is no second answer for a GET.
    const get = await Effect.runPromise(terminalRequest(dir, url, new Request(url, {
      headers: { host: url.host, origin: url.origin },
    }), project))
    expect(get.status).toBe(403)
    expect((await reply(get))._tag).toBe('Refusal')
    const wrongMethod = await Effect.runPromise(terminalRequest(dir, url, new Request(url, {
      method: 'PUT', headers: { host: url.host, origin: url.origin },
    }), project))
    expect(wrongMethod.status).toBe(403)
    expect(await journalEvents(path)).toHaveLength(before.length)
  } finally {
    mux(dir, 'kill-server')
  }
}))

// The page the server serves is the only client: its POST carries the page Origin, and the
// owner's typing reaches the real pane. The terminal route opens no write journal.
test('the served page reads and types into a staff pane without journaling', () => withJournal(async (path) => {
  const dir = dirname(path)
  ownerUnderGit(dir)
  const pane = booted(dir)
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    yield* startSession(journal, opened.state, {
      key: session.key, staff: session.staff, address: { _tag: 'Pane', address: Address.Pane.make(pane) },
      staffedIn: staffedIn(opened.state),
    })
  })))
  const server = await startProjectServer(dir, { ARISTOTELES_DB: path }, 0)
  try {
    expect((await fetch(server.url)).status).toBe(200)
    const terminal = new URL('api/project/terminal', server.url)
    const headers = { origin: server.url.origin, 'content-type': 'application/json' }
    const send = (message: unknown) => fetch(terminal, {
      method: 'POST', headers, body: JSON.stringify(message),
    })
    const before = await journalEvents(path)

    const readResponse = await send({ _tag: 'Read', session: session.key })
    expect(readResponse.status).toBe(200)
    expect(await reply(readResponse)).toMatchObject({
      _tag: 'Capture', session: session.key, pane, screen: expect.stringContaining('bash-'),
    })

    const typed = await send({ _tag: 'Write', session: session.key, text: TerminalInput.make('echo served-typing') })
    expect(typed.status).toBe(200)
    expect(await reply(typed)).toMatchObject({ _tag: 'Sent' })
    expect((await send({ _tag: 'Key', session: session.key, key: 'Enter' })).status).toBe(200)
    await Bun.sleep(200)
    expect(await reply(await send({ _tag: 'Read', session: session.key }))).toMatchObject({
      _tag: 'Capture', screen: expect.stringContaining('served-typing'),
    })
    // One checked Write carries at most 8192 characters: a longer paste is refused here, so
    // the page chunks it before it posts.
    const oversized = await send({ _tag: 'Write', session: session.key, text: 'x'.repeat(8193) })
    expect(oversized.status).toBe(400)
    expect(await reply(oversized)).toMatchObject({ _tag: 'Refusal', code: 'InvalidInput' })

    // The served GETs: the page is 200, and the terminal is 403 with or without an Origin.
    expect((await fetch(terminal)).status).toBe(403)
    expect((await fetch(terminal, { headers: { origin: server.url.origin }, method: 'GET' })).status).toBe(403)
    const foreign = await fetch(terminal, {
      method: 'POST', headers: { origin: 'https://other.example', 'content-type': 'application/json' },
      body: JSON.stringify(Schema.encodeSync(TerminalTransport)({ _tag: 'Read', session: session.key })),
    })
    expect(foreign.status).toBe(403)

    expect(await journalEvents(path)).toHaveLength(before.length)
  } finally {
    server.stop()
    mux(dir, 'kill-server')
  }
}))
