// The terminals of the staff: the page shows each pane and opens one with xterm.js. The screen
// is polled from the project server and shown watch-only; nothing here is journaled.
import { Result, Schema } from 'effect'
import { html } from 'htm/preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { Name, Rationale, runnerId, staffOfSession, type Of, type StaffSession, type StaffSessionKey } from '../../../core/schema/project.ts'
import { modal } from './modal.ts'
import { addressWords, threadHref } from './model.ts'
import type { ScreenProps } from './project-shell.ts'
import {
  TerminalCells, TerminalFontSize, TerminalScreen, TerminalTransport, type TerminalMessage,
} from '../../../core/schema/terminal.ts'

interface XFitAddon {
  proposeDimensions(): { readonly cols: Of<typeof TerminalCells>; readonly rows: Of<typeof TerminalCells> } | undefined
}
interface XTerminal {
  cols: Of<typeof TerminalCells>
  rows: Of<typeof TerminalCells>
  options: { fontSize: Of<typeof TerminalFontSize> }
  loadAddon(addon: XFitAddon): void
  open(element: HTMLElement): void
  resize(cols: Of<typeof TerminalCells>, rows: Of<typeof TerminalCells>): void
  write(data: Of<typeof TerminalScreen>): void
  dispose(): void
}

declare global {
  interface Window {
    Terminal: new (options: Record<string, unknown>) => XTerminal
    FitAddon: { FitAddon: new () => XFitAddon }
  }
}

const decodeTransport = Schema.decodeUnknownResult(TerminalTransport, { onExcessProperty: 'error' })

type TerminalState =
  | { readonly _tag: 'Connecting' }
  | { readonly _tag: 'Open' }
  | { readonly _tag: 'Unavailable'; readonly why: Of<typeof Rationale> }
  | { readonly _tag: 'Error'; readonly why: Of<typeof Rationale> }
const stateWords = (state: TerminalState): string => {
  switch (state._tag) {
    case 'Connecting': return 'connecting'
    case 'Open': return 'open'
    case 'Unavailable': return `unavailable · ${state.why}`
    case 'Error': return `error · ${state.why}`
  }
}

// The pane's history grows at its end. tmux drops its oldest rows once its own limit is full,
// so the tail of the old history is still a prefix of the new history; the rows after that
// overlap are the ones that scrolled off. A capped history whose head has moved can also be
// read from the rows the screen shifted by. The page writes only these rows.
const prefixLength = (before: readonly string[], after: readonly string[]): number => {
  let index = 0
  while (index < before.length && index < after.length && before[index] === after[index]) index++
  return index
}
const rowShift = (before: readonly string[], after: readonly string[]): number => {
  if (before.length === 0 || before.length !== after.length) return 0
  if (before.every((row, index) => row === after[index])) return 0
  for (let shift = 1; shift < before.length; shift++) {
    let same = true
    for (let row = shift; row < before.length; row++) {
      if (before[row] !== after[row - shift]) { same = false; break }
    }
    if (same) return shift
  }
  return 0
}
export const newHistoryText = (
  beforeHistory: readonly string[], afterHistory: readonly string[],
  beforeScreen: readonly string[], afterScreen: readonly string[],
): Of<typeof TerminalScreen> => {
  let count = 0
  if (beforeHistory.length <= afterHistory.length && prefixLength(beforeHistory, afterHistory) === beforeHistory.length) {
    count = afterHistory.length - beforeHistory.length
  } else {
    const first = afterHistory[0]
    if (first !== undefined) {
      for (let drop = beforeHistory.indexOf(first); drop >= 0; drop = beforeHistory.indexOf(first, drop + 1)) {
        const kept = beforeHistory.length - drop
        if (kept > afterHistory.length) continue
        let same = true
        for (let row = 0; row < kept; row++) {
          if (beforeHistory[drop + row] !== afterHistory[row]) { same = false; break }
        }
        if (same) { count = afterHistory.length - kept; break }
      }
    }
    if (count === 0) count = rowShift(beforeScreen, afterScreen)
  }
  const kept = Math.min(count, afterHistory.length)
  return TerminalScreen.make(kept === 0 ? '' : afterHistory.slice(afterHistory.length - kept).join('\n') + '\n')
}

// xterm.js, its fit addon and its style load when the first terminal opens: a page that shows
// no terminal never needs them. A failed load is tried again.
let vendor: Promise<unknown> | undefined
const loaded = (tag: HTMLScriptElement | HTMLLinkElement, url: string) =>
  new Promise<void>((done, fail) => {
    tag.onload = () => done()
    tag.onerror = () => fail(new Error(`${url} did not load`))
    document.head.append(tag)
  })
const script = (src: string) => loaded(Object.assign(document.createElement('script'), { src }), src)
const style = (href: string) =>
  loaded(Object.assign(document.createElement('link'), { rel: 'stylesheet', href }), href)
const xtermLoaded = (): Promise<unknown> => {
  vendor ??= Promise.all([
    script('/vendor/xterm.js'),
    script('/vendor/addon-fit.js'),
    style('/vendor/xterm.css'),
  ]).catch((error: unknown) => {
    vendor = undefined
    throw error
  })
  return vendor
}

const FONT = TerminalFontSize.make(13)
const MIN_FONT = 9
const decodedReply = async (response: Response): Promise<TerminalMessage | undefined> => {
  try {
    const body = decodeTransport(await response.json())
    return Result.isSuccess(body) ? body.success : undefined
  } catch {
    // A malformed or unreadable terminal reply: the caller names it as an Error state.
    return undefined
  }
}
interface Opened {
  readonly fill: () => { readonly cols: Of<typeof TerminalCells>; readonly rows: Of<typeof TerminalCells> } | undefined
  readonly resize: (cols: Of<typeof TerminalCells>, rows: Of<typeof TerminalCells>) => void
  readonly close: () => void
}
function openTerminal(
  el: HTMLElement, session: Of<typeof StaffSessionKey>, setState: (state: TerminalState) => void,
): Opened {
  const endpoint = () => new URL('/api/project/terminal', location.origin)
  const term = new window.Terminal({
    fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
    fontSize: FONT,
    disableStdin: true,
    // The pane's own history, as the old terminal kept it: scrolling back after the program
    // has scrolled stays in xterm, and a redraw of the visible screen does not throw the
    // scrollback away.
    scrollback: 5000,
    convertEol: true,
    theme: { background: '#0b0d12', foreground: '#e5e7eb' },
  })
  // The fit addon only measures the box; it never resizes the terminal, which has the pane's size.
  const fit = new window.FitAddon.FitAddon()
  term.loadAddon(fit)
  term.open(el)
  // xterm.js keeps a helper textarea for its own clipboard and accessibility work. The terminal
  // is watch-only, so the helper takes no input and the display stays selectable and scrollable.
  const helper = el.querySelector('textarea.xterm-helper-textarea')
  if (helper instanceof HTMLTextAreaElement) {
    helper.readOnly = true
    helper.disabled = true
    helper.tabIndex = -1
  }
  const fits = () => (fit.proposeDimensions()?.cols ?? 0) >= term.cols
  const fitFont = () => {
    let size: number = FONT
    term.options.fontSize = TerminalFontSize.make(size)
    while (!fits() && size > MIN_FONT) {
      size -= 0.5
      term.options.fontSize = TerminalFontSize.make(size)
    }
  }
  let frame = 0
  const refit = () => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(fitFont)
  }
  const watch = new ResizeObserver(refit)
  watch.observe(el)
  let closed = false
  let first = true
  let seenHistory: readonly string[] = []
  let seenScreen: readonly string[] = []
  let seenCursor = ''
  const rowsOf = (text: string): readonly string[] => {
    const body = text.endsWith('\n') ? text.slice(0, -1) : text
    return body === '' ? [] : body.split('\n')
  }
  const draw = (screen: Extract<TerminalMessage, { readonly _tag: 'Capture' }>) => {
    const history = rowsOf(screen.history)
    const rows = rowsOf(screen.screen)
    const cursor = `${screen.cursor.row};${screen.cursor.col}`
    const resized = term.cols !== screen.cols || term.rows !== screen.rows
    if (resized) term.resize(screen.cols, screen.rows)
    if (first || resized) refit()
    const changed = resized || cursor !== seenCursor || rows.length !== seenScreen.length ||
      rows.some((row, index) => row !== seenScreen[index])
    // A fresh terminal takes the pane's whole history; later draws only take the rows that
    // scrolled off. A resize reflows those rows, so it redraws the screen without adding them.
    const fresh = first ? screen.history
      : resized ? TerminalScreen.make('')
      : newHistoryText(seenHistory, history, seenScreen, rows)
    if (!first && !changed && fresh === '') {
      seenHistory = history
      return
    }
    // capture-pane ends every row with a newline; the last one would scroll a full pane once.
    const text = screen.screen.endsWith('\n') ? screen.screen.slice(0, -1) : screen.screen
    // The new history rows sit immediately above the screen. Writing them first, then the
    // screen, scrolls them (and only them) into xterm's own scrollback before the screen is
    // cleared and drawn in place. The clear keeps the scrollback.
    term.write(TerminalScreen.make('\x1b[0m\x1b[?25l\x1b[H\x1b[2J' + fresh + text +
      `\x1b[0m\x1b[${screen.cursor.row + 1};${screen.cursor.col + 1}H\x1b[?25h`))
    seenHistory = history
    seenScreen = rows
    seenCursor = cursor
    first = false
  }
  const read = async () => {
    try {
      // A read is a POST too: only a request from this page carries its Origin.
      const response = await fetch(endpoint(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(Schema.encodeSync(TerminalTransport)({ _tag: 'Read', session })),
      })
      if (closed) return
      if (!response.ok) {
        const reply = await decodedReply(response)
        const why = reply?._tag === 'Refusal' ? reply.why : Rationale.make('The staff pane could not be read.')
        if (!closed) setState({ _tag: 'Unavailable', why })
        return
      }
      const screen = await decodedReply(response)
      if (!screen || screen._tag !== 'Capture' || screen.session !== session) {
        if (!closed) setState({ _tag: 'Error', why: Rationale.make('The page received an invalid terminal screen.') })
        return
      }
      if (closed) return
      draw(screen)
      setState({ _tag: 'Open' })
    } catch {
      // The expected network refusal of the screen read; the pane shows it.
      if (!closed) setState({ _tag: 'Error', why: Rationale.make('Could not reach the project server.') })
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const poll = async () => {
    if (closed) return
    if (!document.hidden) await read()
    if (!closed) timer = setTimeout(poll, 400)
  }
  const visible = () => { if (!document.hidden) void read() }
  document.addEventListener('visibilitychange', visible)
  const resize = async (cols: Of<typeof TerminalCells>, rows: Of<typeof TerminalCells>) => {
    try {
      const response = await fetch(endpoint(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(Schema.encodeSync(TerminalTransport)({ _tag: 'Resize', session, cols, rows })),
      })
      const reply = await decodedReply(response)
      if (!response.ok || !reply || reply._tag === 'Refusal') {
        const why = reply?._tag === 'Refusal' ? reply.why : Rationale.make('The resize did not reach the pane.')
        if (!closed) setState({ _tag: 'Error', why })
      }
    } catch {
      // The expected network refusal of a resize; the pane shows it.
      if (!closed) setState({ _tag: 'Error', why: Rationale.make('Could not reach the project server.') })
    }
  }
  // The resize button measures the box at the full font, returns that size, and sets the font
  // back down to fit the box until tmux reports the new pane size.
  const fill = () => {
    term.options.fontSize = FONT
    const size = fit.proposeDimensions()
    fitFont()
    return size === undefined ? undefined : { cols: size.cols, rows: size.rows }
  }
  void poll()
  return {
    fill,
    resize: (cols, rows) => { void resize(cols, rows) },
    close: () => {
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      cancelAnimationFrame(frame)
      watch.disconnect()
      document.removeEventListener('visibilitychange', visible)
      term.dispose()
    },
  }
}

// One staff pane: xterm.js watches the pane's screen; Fit to box sizes the pane for its box.
function PaneTerminal({ label, pane, session, live }: {
  readonly label: string
  readonly pane: string
  readonly session: Of<typeof StaffSessionKey>
  readonly live: boolean
}) {
  const box = useRef<HTMLDivElement>(null)
  const opened = useRef<Opened | undefined>(undefined)
  const [state, setState] = useState<TerminalState>({ _tag: 'Connecting' })
  useEffect(() => {
    const el = box.current
    if (!el) return undefined
    // A box that closes before xterm.js loads opens no terminal.
    let closed = false
    xtermLoaded()
      .then(() => {
        if (!closed) opened.current = openTerminal(el, session, setState)
      })
      .catch((error: unknown) => {
        if (!closed) setState({
          _tag: 'Error', why: Rationale.make(error instanceof Error ? error.message : String(error)),
        })
      })
    return () => {
      closed = true
      opened.current?.close()
      opened.current = undefined
    }
  }, [session])
  // At least 80 x 24: a tap on a phone must leave an AI CLI a terminal that it can use.
  const fitBox = () => {
    const fills = opened.current?.fill()
    if (fills === undefined) return
    opened.current?.resize(
      TerminalCells.make(Math.min(4096, Math.max(80, fills.cols))),
      TerminalCells.make(Math.min(4096, Math.max(24, fills.rows))),
    )
  }
  return html`<div class="term-bar"><span><strong>${label}</strong> · pane <code>${pane}</code></span>
    <span class="grow"></span>
    ${live ? html`<button type="button" class="btn small" onClick=${fitBox}
      title="Set the terminal to the size of this box, at least 80 x 24">Fit to box</button>` : ''}
    <span role="status" aria-live="polite">${live ? 'runs' : 'paused'} · ${stateWords(state)}</span></div>
  <div class="term-wrap"><div class="term" ref=${box}></div></div>`
}
export const paneTerminal = (props: Parameters<typeof PaneTerminal>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${PaneTerminal} ...${props} key=${key} />`

function TerminalCard({ project, session, openTerminal }: {
  readonly project: ScreenProps['project']
  readonly session: StaffSession
  readonly openTerminal: ScreenProps['openTerminal']
}): ReturnType<typeof html> {
  const staff = staffOfSession(project, session)
  switch (session._tag) {
    case 'Starting':
    case 'Ended': return html`<button class="review-card" key=${session.key} data-state=${session._tag} disabled>
        <span class="review-card-top"><span class="chip review-state">${session._tag}</span></span>
        <strong>${staff?.name ?? session.staff}</strong>
        <span class="review-description">${staff?.model ?? ''} · no address</span>
      </button>`
    case 'Live':
    case 'Paused':
      switch (session.address._tag) {
        case 'Pane': return html`<button class="review-card" key=${session.key} data-state=${session._tag}
          onClick=${() => openTerminal(session.key)}>
          <span class="review-card-top"><span class="chip review-state">${session._tag}</span></span>
          <strong>${staff?.name ?? session.staff}</strong>
          <span class="review-description">${staff?.model ?? ''} · ${addressWords(session.address)}</span>
        </button>`
        case 'Thread': return html`<article class="review-card" key=${session.key} data-state=${session._tag}>
          <span class="review-card-top"><span class="chip review-state">${session._tag}</span></span>
          <strong>${staff?.name ?? session.staff}</strong>
          <span class="review-description">${staff?.model ?? ''} · ${addressWords(session.address)}</span>
          <a class="btn small" href=${threadHref(runnerId(session.address))}>Open in T3 Code</a>
        </article>`
        default: return session.address
      }
    default: return session
  }
}

function TerminalView({ project, openTerminal }: Pick<ScreenProps, 'project' | 'openTerminal'>) {
  const sessions = [...project.sessions.values()]
  return html`<section class="review-stage" aria-label="Terminals">
    ${sessions.length ? html`<div class="review-grid">${sessions.map((session) =>
      TerminalCard({ project, session, openTerminal }))}</div>` : html`<p class="muted">No staff session yet.</p>`}
  </section>`
}
export const terminalView = (props: Parameters<typeof TerminalView>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${TerminalView} ...${props} key=${key} />`

function terminalBody({ project, session, sessionKey }: {
  readonly project: ScreenProps['project']
  readonly session: StaffSession | undefined
  readonly sessionKey: Of<typeof StaffSessionKey>
}): ReturnType<typeof html> {
  if (session === undefined) return html`<p class="muted">This staff session has no terminal.</p>`
  const staff = staffOfSession(project, session)
  switch (session._tag) {
    case 'Starting':
    case 'Ended': return html`<p class="muted">This staff session has no terminal.</p>`
    case 'Live':
    case 'Paused':
      switch (session.address._tag) {
        case 'Pane': return paneTerminal({ label: staff?.name ?? session.staff, pane: session.address.id,
          session: sessionKey, live: session._tag === 'Live' })
        case 'Thread': return html`<p class="muted">This session runs in T3 Code:
          <a href=${threadHref(runnerId(session.address))}>Open in T3 Code</a>.</p>`
        default: return session.address
      }
    default: return session
  }
}

function TerminalDialog({ project, sessionKey, onClose }: {
  readonly project: ScreenProps['project']
  readonly sessionKey: Of<typeof StaffSessionKey>
  readonly onClose: () => void
}) {
  const session = project.sessions.get(sessionKey)
  const staff = session && staffOfSession(project, session)
  const body = terminalBody({ project, session, sessionKey })
  return modal({
    title: Name.make('Terminal · ' + (staff?.name ?? sessionKey)), kind: Name.make('term'),
    headingAside: null, onClose, children: body,
  })
}
export const terminalDialog = (props: Parameters<typeof TerminalDialog>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${TerminalDialog} ...${props} key=${key} />`
