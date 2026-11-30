import { Effect, Schema } from 'effect'
import { bootstrapPane, bootstrapSocket } from '../live/bootstrap.ts'
import {
  Rationale, StaffSessionKey, refuse, type Of, type Project, type Refusal as RefusalType,
} from '../../core/schema/project.ts'
import { TerminalTransport, type TerminalKey, type TerminalMessage } from './project-terminal-schema.ts'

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
// Host equality prevents a rewritten authority. GETs require the browser's unforgeable
// same-origin marker; POSTs require the exact HTTP Origin.
const ownerPage = (url: URL, request: Request) => {
  if (request.headers.get('authorization') !== null || request.headers.get('host') !== url.host) return false
  if (request.method === 'GET') {
    const origin = request.headers.get('origin')
    return request.headers.get('sec-fetch-site') === 'same-origin' && (origin === null || origin === url.origin)
  }
  return request.method === 'POST' && request.headers.get('origin') === url.origin
}

export const terminalRequest = (
  dir: string, url: URL, request: Request, project: Project,
): Effect.Effect<Response, RefusalType> => Effect.gen(function* () {
  if (request.method !== 'GET' && request.method !== 'POST')
    return respond(refuse('WrongMove', Rationale.make('Use GET to read or POST to type.')), 405)
  if (!ownerPage(url, request))
    return respond(refuse('WrongActor', Rationale.make('Only the owner page may use staff terminals.')))

  let message: TerminalMessage
  if (request.method === 'GET') {
    message = yield* transport({ _tag: 'Read', session: url.searchParams.get('session') })
  } else {
    const body = yield* Effect.tryPromise({ try: () => request.json(), catch: invalid })
    message = yield* transport(body)
  }

  if (message._tag === 'Read' && request.method === 'GET') {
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
        _tag: 'Capture', session: message.session, pane, cols, rows, cursor: { col, row },
        screen: captured.stdout.toString(),
      })
    } catch {
      return respond(unavailable())
    }
  }

  if ((message._tag === 'Write' || message._tag === 'Key') && request.method === 'POST') {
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

  return respond(invalid())
})
