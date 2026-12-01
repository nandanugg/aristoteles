// The terminals of the staff: the page shows each pane and opens one with xterm.js. The screen
// is polled from the project server; typed keys go back to the pane. Nothing here is journaled.
import { Result, Schema } from 'effect'
import { html } from 'htm/preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { Name, Rationale, type Of, type StaffSessionKey } from '../../../core/schema/project.ts'
import { ICONS, icon } from './icons.ts'
import { Modal } from './modal.ts'
import { hasPane } from './model.ts'
import type { ScreenProps } from './project-shell.ts'
import {
  TerminalCells, TerminalFontSize, TerminalInput, TerminalScreen, TerminalTransport,
  type TerminalKey, type TerminalMessage,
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
  onData(listener: (data: Of<typeof TerminalInput>) => void): { dispose(): void }
  dispose(): void
  focus(): void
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

// xterm.js answers the queries in the output (the device attributes, the cursor place); tmux
// answers them for the program already, so these answers are not the person's input.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape bytes are the point
const REPLY = /^(?:\x1b\[[?>][\d;]*c|\x1b\[\d+;\d+R|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))+$/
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
    return undefined
  }
}
interface Opened {
  readonly send: (data: Of<typeof TerminalInput>) => void
  readonly close: () => void
}
function openTerminal(
  el: HTMLElement, session: Of<typeof StaffSessionKey>, setState: (state: TerminalState) => void,
): Opened {
  const endpoint = () => new URL('/api/project/terminal', location.origin)
  const term = new window.Terminal({
    fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
    fontSize: FONT,
    cursorBlink: true,
    scrollback: 0,
    convertEol: true,
    theme: { background: '#0b0d12', foreground: '#e5e7eb' },
  })
  // The fit addon only measures the box; it never resizes the terminal, which has the pane's size.
  const fit = new window.FitAddon.FitAddon()
  term.loadAddon(fit)
  term.open(el)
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
  let drawn = ''
  const draw = (screen: Extract<TerminalMessage, { readonly _tag: 'Capture' }>) => {
    const size = `${screen.cols}x${screen.rows}`
    if (screen.screen === drawn && size === `${term.cols}x${term.rows}`) return
    drawn = screen.screen
    if (term.cols !== screen.cols || term.rows !== screen.rows) term.resize(screen.cols, screen.rows)
    refit()
    // capture-pane ends every row with a newline; the last one would scroll a full pane once.
    const text = screen.screen.endsWith('\n') ? screen.screen.slice(0, -1) : screen.screen
    term.write(TerminalScreen.make('\x1b[0m\x1b[?25l\x1b[H\x1b[2J' + text +
      `\x1b[0m\x1b[${screen.cursor.row + 1};${screen.cursor.col + 1}H\x1b[?25h`))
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
  // Typed keys go one at a time, in the order the person typed them.
  let typing: Promise<unknown> = Promise.resolve()
  const post = async (message: Extract<TerminalMessage, { readonly _tag: 'Write' | 'Key' }>) => {
      try {
        const response = await fetch(endpoint(), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Schema.encodeSync(TerminalTransport)(message)),
        })
        const reply = await decodedReply(response)
        if (!response.ok || !reply || reply._tag === 'Refusal') {
          const why = reply?._tag === 'Refusal' ? reply.why : Rationale.make('The key did not reach the pane.')
          setState({ _tag: 'Error', why })
        }
      } catch {
        setState({ _tag: 'Error', why: Rationale.make('Could not reach the project server.') })
      }
  }
  const send = (data: Of<typeof TerminalInput>) => {
    typing = typing.then(async () => {
      const tokens: Array<{ readonly _tag: 'Write'; readonly session: Of<typeof StaffSessionKey>; readonly text: Of<typeof TerminalInput> } |
        { readonly _tag: 'Key'; readonly session: Of<typeof StaffSessionKey>; readonly key: TerminalKey }> = []
      let text = ''
      const flush = () => {
        if (text) tokens.push({ _tag: 'Write', session, text: TerminalInput.make(text) })
        text = ''
      }
      const keys: ReadonlyArray<readonly [string, TerminalKey]> = [
        ['\x1b[5~', 'PageUp'], ['\x1b[6~', 'PageDown'], ['\x1b[3~', 'Delete'],
        ['\x1b[H', 'Home'], ['\x1b[F', 'End'], ['\x1b[A', 'Up'], ['\x1b[B', 'Down'],
        ['\x1b[C', 'Right'], ['\x1b[D', 'Left'],
      ]
      for (let index = 0; index < data.length;) {
        const sequence = keys.find(([bytes]) => data.startsWith(bytes, index))
        if (sequence) {
          flush()
          tokens.push({ _tag: 'Key', session, key: sequence[1] })
          index += sequence[0].length
          continue
        }
        const char = data[index]!
        const key: TerminalKey | undefined = char === '\r' || char === '\n' ? 'Enter'
          : char === '\x1b' ? 'Escape' : char === '\x03' ? 'CtrlC' : char === '\x04' ? 'CtrlD'
            : char === '\t' ? 'Tab' : char === '\x7f' || char === '\b' ? 'Backspace' : undefined
        if (key) {
          flush()
          tokens.push({ _tag: 'Key', session, key })
          index++
          continue
        }
        const point = data.codePointAt(index)!
        const charLength = point > 0xffff ? 2 : 1
        if (point >= 0x20 && point !== 0x7f) text += data.slice(index, index + charLength)
        index += charLength
      }
      flush()
      for (const token of tokens) await post(token)
    })
  }
  const input = term.onData((data) => {
    if (!REPLY.test(data)) send(data)
  })
  term.focus()
  void poll()
  return {
    send,
    close: () => {
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      cancelAnimationFrame(frame)
      watch.disconnect()
      document.removeEventListener('visibilitychange', visible)
      input.dispose()
      term.dispose()
    },
  }
}

// One staff pane: xterm.js on the pane's screen, with Page Up and Page Down for the
// program's own view.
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
  // A press keeps the focus in the terminal, so that the person types on.
  const keep = (event: Event) => event.preventDefault()
  const page = (sequence: Of<typeof TerminalInput>) => opened.current?.send(sequence)
  return html`<div class="term-bar"><span><strong>${label}</strong> · pane <code>${pane}</code></span>
    <span class="grow"></span>
    <span role="status" aria-live="polite">${live ? 'runs' : 'paused'} · ${stateWords(state)}</span></div>
  <div class="term-wrap">
    <div class="term" ref=${box}></div>
    <div class="term-scroll">
      <button type="button" aria-label="Page up" title="Page up" onMouseDown=${keep}
        onClick=${() => page(TerminalInput.make('\x1b[5~'))}>${icon(ICONS.pageUp, 18)}</button>
      <button type="button" aria-label="Page down" title="Page down" onMouseDown=${keep}
        onClick=${() => page(TerminalInput.make('\x1b[6~'))}>${icon(ICONS.pageDown, 18)}</button>
    </div>
  </div>`
}

export function TerminalView({ project, openTerminal }: ScreenProps) {
  const sessions = [...project.sessions.values()]
  return html`<section class="review-stage" aria-label="Terminals">
    ${sessions.length ? html`<div class="review-grid">${sessions.map((session) => {
      const staff = session.staff
      const pane = hasPane(session) ? session.pane.address : undefined
      return html`<button class="review-card" key=${session.key} data-state=${session._tag}
        disabled=${pane === undefined} onClick=${() => pane !== undefined && openTerminal(session.key)}>
        <span class="review-card-top"><span class="chip review-state">${session._tag}</span></span>
        <strong>${staff.name}</strong>
        <span class="review-description">${staff.model}${pane === undefined ? ' · no pane' : ' · pane ' + pane}</span>
      </button>`
    })}</div>` : html`<p class="muted">No staff session yet.</p>`}
  </section>`
}

export function TerminalDialog({ project, sessionKey, onClose }: {
  readonly project: ScreenProps['project']
  readonly sessionKey: Of<typeof StaffSessionKey>
  readonly onClose: () => void
}) {
  const session = project.sessions.get(sessionKey)
  const pane = session === undefined ? undefined : hasPane(session) ? session.pane.address : undefined
  return html`<${Modal} title=${Name.make('Terminal · ' + (session?.staff.name ?? sessionKey))} kind=${Name.make('term')} headingAside=${null} onClose=${onClose}>
    ${session && pane !== undefined
      ? html`<${PaneTerminal} label=${session.staff.name} pane=${pane} session=${sessionKey}
        live=${session._tag === 'Live'} />`
      : html`<p class="muted">This staff session has no terminal.</p>`}
  <//>`
}
