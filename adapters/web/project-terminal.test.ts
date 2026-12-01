import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect, Schema } from 'effect'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { PaneAddress, ReadPosition, staffedIn, type Project } from '../../core/schema/project.ts'
import { open, create, session, startSession, withJournal } from '../../src/store/project.probe.ts'
import { bootstrapSocket } from '../live/bootstrap.ts'
import { TerminalInput, TerminalTransport } from '../../core/schema/terminal.ts'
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

test('the checked terminal transport reads, types and navigates without journaling', () => withJournal(async (path) => {
  const dir = dirname(path)
  expect(mux(dir, 'new-session', '-d', '-s', 'boot-' + session.key.slice('session:'.length), '-c', dir,
    '--', 'bash', '--noprofile', '--norc', '-i').exitCode).toBe(0)
  const listed = mux(dir, 'list-panes', '-t', '=boot-' + session.key.slice('session:'.length), '-F', '#{pane_id}')
  const pane = listed.stdout.toString().trim()
  expect(pane).toMatch(/^%\d+$/u)
  const project = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    yield* startSession(journal, opened.state, {
      key: session.key, staff: session.staff.key, pane: { address: PaneAddress.make(pane) },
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
      screen: expect.stringContaining('bash-') })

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

    const foreign = await post(dir, url, project, { _tag: 'Write', session: session.key, text: 'echo foreign' },
      'http://127.0.0.1:9999')
    expect(foreign.status).toBe(403)
    expect((await reply(foreign))._tag).toBe('Refusal')
    // A read carries the same Origin; another page cannot read the pane either.
    expect((await read(dir, url, project, session.key, 'https://other.example')).status).toBe(403)
    // A browser GET has no Origin for the server to check, so the terminal accepts no GET.
    const get = await Effect.runPromise(terminalRequest(dir, url, new Request(url, {
      headers: { host: url.host, origin: url.origin },
    }), project))
    expect(get.status).toBe(405)
    const wrongMethod = await Effect.runPromise(terminalRequest(dir, url, new Request(url, {
      method: 'PUT', headers: { host: url.host, origin: url.origin },
    }), project))
    expect(wrongMethod.status).toBe(405)
    expect(await journalEvents(path)).toHaveLength(before.length)
  } finally {
    mux(dir, 'kill-server')
  }
}))
