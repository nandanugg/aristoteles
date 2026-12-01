import { Effect, Schema } from 'effect'
import { bootstrapPane, bootstrapSocket } from '../live/bootstrap.ts'
import {
  PaneAddress, Rationale, StaffSessionKey, refuse, type Of, type Project, type Refusal as RefusalType,
} from '../../core/schema/project.ts'
import {
  TerminalCellIndex, TerminalCells, TerminalScreen, TerminalTransport,
  type TerminalKey, type TerminalMessage,
} from '../../core/schema/terminal.ts'

const invalid = () => refuse('InvalidInput', Rationale.make('Send a checked terminal request.'))
const unavailable = () => refuse('Unavailable', Rationale.make('The addressed staff pane is no longer available.'))
const wrongSession = () => refuse('RetiredSession', Rationale.make('Choose a current live or paused staff session.'))

const live = (project: Project, key: Of<typeof StaffSessionKey>) => {
  const session = project.sessions.get(key)
  return session && (session._tag === 'Live' || session._tag === 'Paused') ? session : undefined
}

const transport = (value: unknown) => Schema.decodeUnknownEffect(TerminalTransport, {
  onExcessProperty: 'error',
})(value).pipe(Effect.mapError(() => invalid()))

const responseStatus = (message: TerminalMessage): number => {
  if (message._tag !== 'Refusal') return 200
  if (message.code === 'WrongActor' || message.code === 'RetiredSession') return 403
  if (message.code === 'Stale' || message.code === 'WrongMove') return 409
  if (message.code === 'Unavailable') return 503
  return 400
}

const respond = (message: TerminalMessage, status = responseStatus(message)) =>
  Response.json(Schema.encodeSync(TerminalTransport)(message), { status })

const tmux = (dir: string, args: readonly string[]) => {
  const env = { ...process.env }
  for (const name of ['TMUX', 'TMUX_PANE', 'TMUX_SOCKET']) delete env[name]
  return Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args], { cwd: dir, env })
}

// Resolve from the journaled session key through the same private tmux provider used at
// launch. A client cannot nominate a pane, and a changed/dead pane is refused.
const trackedPane = (dir: string, project: Project, key: Of<typeof StaffSessionKey>) => {
  const session = live(project, key)
  if (!session) return undefined
  const launch = session.key.slice('session:'.length)
  if (!/^[a-f0-9]{32}$/u.test(launch)) return undefined
  const current = bootstrapPane(dir, launch)
  return current && current.pane === session.pane.address ? current.pane : undefined
}

const keyNames: Readonly<Record<TerminalKey, string>> = {
  Enter: 'Enter', Escape: 'Escape', Tab: 'Tab', Backspace: 'BSpace', Delete: 'DC',
  Home: 'Home', End: 'End', Up: 'Up', Down: 'Down', Left: 'Left', Right: 'Right',
  PageUp: 'PageUp', PageDown: 'PageDown', CtrlC: 'C-c', CtrlD: 'C-d',
}

// The server authenticates requests without a bearer credential as the Git-named owner.
// Host equality prevents a rewritten authority, and every read, key and resize is a POST from
// the page's own Origin: a browser GET does not send an Origin, so it cannot name this page.
const ownerPage = (url: URL, request: Request) =>
  request.headers.get('authorization') === null &&
  request.headers.get('host') === url.host &&
  request.method === 'POST' &&
  request.headers.get('origin') === url.origin

export const terminalRequest = (
  dir: string, url: URL, request: Request, project: Project,
): Effect.Effect<Response, RefusalType> => Effect.gen(function* () {
  // One answer for every method the page does not send: the same 403 the server gate gives a
  // request without the page's Origin.
  if (!ownerPage(url, request))
    return respond(refuse('WrongActor', Rationale.make('Only the owner page may use staff terminals.')))

  const body = yield* Effect.tryPromise({ try: () => request.json(), catch: invalid })
  const message = yield* transport(body)

  if (message._tag === 'Read') {
    if (!live(project, message.session)) return respond(wrongSession())
    const pane = trackedPane(dir, project, message.session)
    if (!pane) return respond(unavailable())
    try {
      const captured = tmux(dir, ['capture-pane', '-p', '-e', '-t', pane])
      const position = tmux(dir, [
        'display-message', '-p', '-t', pane, '#{pane_width} #{pane_height} #{cursor_x} #{cursor_y}',
      ])
      if (captured.exitCode !== 0 || position.exitCode !== 0) return respond(unavailable())
      const match = /^(\d+) (\d+) (\d+) (\d+)$/u.exec(position.stdout.toString().trim())
      if (!match) return respond(unavailable())
      const [, colsText, rowsText, colText, rowText] = match
      const cols = Number(colsText)
      const rows = Number(rowsText)
      const col = Number(colText)
      const row = Number(rowText)
      if (![cols, rows, col, row].every(Number.isSafeInteger) || cols < 1 || rows < 1 || col < 0 || row < 0)
        return respond(unavailable())
      return respond({
        _tag: 'Capture', session: message.session, pane: PaneAddress.make(pane),
        cols: TerminalCells.make(cols), rows: TerminalCells.make(rows),
        cursor: { col: TerminalCellIndex.make(col), row: TerminalCellIndex.make(row) },
        screen: TerminalScreen.make(captured.stdout.toString()),
      })
    } catch {
      return respond(unavailable())
    }
  }

  if (message._tag === 'Write' || message._tag === 'Key') {
    if (!live(project, message.session)) return respond(wrongSession())
    const pane = trackedPane(dir, project, message.session)
    if (!pane) return respond(unavailable())
    try {
      const args = message._tag === 'Write'
        ? ['send-keys', '-l', '-t', pane, '--', message.text]
        : ['send-keys', '-t', pane, keyNames[message.key]]
      const sent = tmux(dir, args)
      return sent.exitCode === 0 ? respond({ _tag: 'Sent' }) : respond(unavailable())
    } catch {
      return respond(unavailable())
    }
  }

  // Fit to box: the page gives a size for the pane's window, never below the 80 x 24 that an
  // interactive CLI reads. The next read reports the size tmux gave the pane.
  if (message._tag === 'Resize') {
    if (!live(project, message.session)) return respond(wrongSession())
    const pane = trackedPane(dir, project, message.session)
    if (!pane) return respond(unavailable())
    try {
      const resized = tmux(dir, [
        'resize-window', '-t', pane, '-x', String(message.cols), '-y', String(message.rows),
      ])
      return resized.exitCode === 0 ? respond({ _tag: 'Sent' }) : respond(unavailable())
    } catch {
      return respond(unavailable())
    }
  }

  return respond(invalid())
})
