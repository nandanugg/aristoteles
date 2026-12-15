// A bootstrap host has its own managed tmux session, located by the reserved launch key.
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { Effect } from 'effect'
import { digest, providerSessionLaunchUuid } from '../../core/services/project.ts'
import { launchOpening } from './markers.ts'
import { withStopHook } from './stop-hook.ts'
import {
  Address, Name, Rationale, StaffSessionKey, refuse, type Of, type Staff as ProjectStaff,
} from '../../core/schema/project.ts'
import { guideText } from '../../guides/registry.ts'
import type { ProjectBootstrap } from './activation.ts'

export const identityBrief = (prompt: string) => prompt
const projectLaunchKey = (key: Of<typeof StaffSessionKey>): string => {
  const suffix = key.slice('session:'.length)
  if (!/^[a-f0-9]{32}$/u.test(suffix)) throw new Error('Invalid bootstrap launch address')
  return suffix
}

export const NONCE_ENV = 'ARISTOTELES_LAUNCH_NONCE'
export const PROJECT_ENV = 'ARISTOTELES_BOOTSTRAP_PROJECT'
const SESSION_ENV = 'ARISTOTELES_BOOTSTRAP_SESSION'
export const bootstrapSocket = (dir: string) => `ar-bootstrap-${digest(dir).slice(0, 20)}`
const tmux = (dir: string, args: readonly string[]) => {
  const env = { ...process.env }
  for (const name of ['TMUX', 'TMUX_PANE', 'TMUX_SOCKET', NONCE_ENV, PROJECT_ENV, SESSION_ENV]) delete env[name]
  return Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args], { env })
}
const bootstrapSession = (launch: string): string => `boot-${launch}`

// The pane the pasted AI already runs in. It is the host's own tmux pane, not a bootstrap
// pane on the private socket: setup never opens a second host pane.
export const currentPane = (): { readonly pane: Of<typeof Address.Pane>; readonly socket: Of<typeof Name> } | null => {
  if (!process.env.TMUX || !process.env.TMUX_PANE) return null
  const result = Bun.spawnSync(['tmux', 'display-message', '-p', '#{pane_id} #{socket_path}'], {
    env: process.env,
  })
  if (result.exitCode !== 0) return null
  const match = /^(%\d+) (.+)$/m.exec(result.stdout.toString())
  return match ? { pane: Address.Pane.make(match[1]!), socket: Name.make(match[2]!) } : null
}

export const bootstrapPane = (dir: string, launch: string) => {
  const result = tmux(dir, [
    'list-panes', '-t', `=${bootstrapSession(launch)}`, '-F', '#{pane_dead} #{pane_id} #{socket_path}',
  ])
  if (result.exitCode !== 0) return null
  const match = /^0 (%\d+) (.+)$/m.exec(result.stdout.toString())
  return match ? { pane: match[1]!, socket: match[2]! } : null
}
const bootstrapAlive = (dir: string, launch: string): boolean =>
  bootstrapPane(dir, launch) !== null
// A private server exits with its last pane. tmux answers a probe that lands during that
// teardown with "server exited unexpectedly" or, while the server still lists no session,
// "no current target"; both mean the session is gone, not that the probe failed.
const bootstrapGone = /can't find (session|window|pane)|no server running|No such file or directory|server exited unexpectedly|no current target/u
export const observeBootstrap = (dir: string, launch: string): 'live' | 'ended' | 'unknown' => {
  try {
    const result = tmux(dir, [
      'list-panes', '-t', `=${bootstrapSession(launch)}`, '-F', '#{pane_dead}',
    ])
    if (result.exitCode === 0) return /^0$/m.test(result.stdout.toString()) ? 'live' : 'ended'
    return bootstrapGone.test(result.stderr.toString()) ? 'ended' : 'unknown'
  } catch {
    return 'unknown'
  }
}
// The host's own pane belongs to the tmux server this process runs under, not the private
// bootstrap socket. A page server started without TMUX cannot reach it and reports unknown.
export const paneObserved = (pane: string): 'live' | 'ended' | 'unknown' => {
  if (!process.env.TMUX) return 'unknown'
  const result = Bun.spawnSync(['tmux', 'display-message', '-p', '-t', pane, '#{pane_dead}'], { env: process.env })
  if (result.exitCode !== 0)
    return bootstrapGone.test(result.stderr.toString()) ? 'ended' : 'unknown'
  return /^0$/m.test(result.stdout.toString()) ? 'live' : 'ended'
}
export const stopBootstrap = (dir: string, launch: string): void => {
  const result = tmux(dir, ['kill-session', '-t', `=boot-${launch}`])
  if (result.exitCode !== 0 && bootstrapAlive(dir, launch)) {
    throw new Error('the pending bootstrap pane could not be stopped')
  }
}

// A staff pane can be watched by reading its screen and talked to with an echo probe sent
// with Enter; only a reply line that appears after the send proves a round trip. A pane on
// the private bootstrap socket is addressed there; the host's own pane belongs to the tmux
// server this process runs under.
const paneCall = (dir: string, launch: string, pane: string, args: readonly string[]): string | null => {
  const privatePane = bootstrapPane(dir, launch)
  if (privatePane && privatePane.pane === pane) {
    const result = tmux(dir, [...args.slice(0, 1), '-t', pane, ...args.slice(1)])
    return result.exitCode === 0 ? result.stdout.toString() : null
  }
  if (!process.env.TMUX) return null
  const result = Bun.spawnSync(['tmux', ...args.slice(0, 1), '-t', pane, ...args.slice(1)], { env: process.env })
  return result.exitCode === 0 ? result.stdout.toString() : null
}

// A pane showing only a shell prompt is not a live staff process: the CLI exited and the
// pane fell back to the shell. Other pane metadata failures read as unavailable.
const shellProcesses = new Set([
  'sh', 'bash', 'dash', 'ash', 'zsh', 'fish', 'ksh', 'ksh93', 'mksh', 'csh', 'tcsh', 'yash',
])
const staffProcess = (meta: string | null): boolean => {
  if (meta === null) return false
  const [dead, command] = meta.trim().split(/\s+/u)
  if (dead !== '0' || command === undefined) return false
  const name = command.split('/').pop()!.replace(/^-/u, '')
  return name !== '' && !shellProcesses.has(name)
}

export const watchPane = (dir: string, launch: string, pane: string): 'Done' | 'Unavailable' => {
  const captured = paneCall(dir, launch, pane, ['capture-pane', '-p'])
  if (captured === null || captured.trim() === '') return 'Unavailable'
  const meta = paneCall(dir, launch, pane, ['display-message', '-p', '#{pane_dead} #{pane_current_command}'])
  return staffProcess(meta) ? 'Done' : 'Unavailable'
}

// Send an echo probe with Enter. The typed echo line is recorded before Enter, and a line
// that merely ends with the probe text is still the input echo, never the reply. Only a
// reply line containing the marker that appears after the send satisfies the probe. Enter
// already submitted the probe, so no cleanup keys are sent.
export const answerPane = (dir: string, launch: string, pane: string, marker: string): 'Done' | 'Unavailable' => {
  const probe = `echo ${marker}`
  const before = paneCall(dir, launch, pane, ['capture-pane', '-p'])
  if (before === null) return 'Unavailable'
  const beforeLines = new Set(before.split('\n').filter((line) => line.includes(marker)))
  const sent = paneCall(dir, launch, pane, ['send-keys', '-l', '--', probe])
  if (sent === null) return 'Unavailable'
  const echoedLines = new Set<string>()
  for (let attempt = 0; attempt < 10 && echoedLines.size === 0; attempt++) {
    const echoed = paneCall(dir, launch, pane, ['capture-pane', '-p'])
    if (echoed !== null) {
      for (const line of echoed.split('\n')) {
        if (line.includes(marker)) echoedLines.add(line)
      }
    }
    if (echoedLines.size === 0) Bun.sleepSync(20)
  }
  const entered = paneCall(dir, launch, pane, ['send-keys', 'Enter'])
  if (entered === null) return 'Unavailable'
  for (let attempt = 0; attempt < 25; attempt++) {
    const captured = paneCall(dir, launch, pane, ['capture-pane', '-p'])
    const reply = captured?.split('\n').some((line) =>
      line.includes(marker) && !beforeLines.has(line) && !echoedLines.has(line) &&
      !line.trimEnd().endsWith(probe))
    if (reply === true) return 'Done'
    Bun.sleepSync(20)
  }
  return 'Unavailable'
}

// Ask a trial staff pane to stop the cooperative way. The request line is sent with Enter;
// only a reply line containing "stopped" that appears after the send and is not the input
// echo confirms the staff stopped. No cleanup keys are sent.
export const stopRequestPane = (dir: string, launch: string, pane: string): 'Done' | 'Unavailable' => {
  const request = 'Aristoteles staff trial: stop now and reply stopped.'
  const before = paneCall(dir, launch, pane, ['capture-pane', '-p'])
  if (before === null) return 'Unavailable'
  const beforeLines = new Set(before.split('\n').filter((line) => line.includes('stopped')))
  const sent = paneCall(dir, launch, pane, ['send-keys', '-l', '--', request])
  if (sent === null) return 'Unavailable'
  const echoedLines = new Set<string>()
  for (let attempt = 0; attempt < 10 && echoedLines.size === 0; attempt++) {
    const echoed = paneCall(dir, launch, pane, ['capture-pane', '-p'])
    if (echoed !== null) {
      for (const line of echoed.split('\n')) {
        if (line.includes('stopped') && !beforeLines.has(line)) echoedLines.add(line)
      }
    }
    if (echoedLines.size === 0) Bun.sleepSync(20)
  }
  const entered = paneCall(dir, launch, pane, ['send-keys', 'Enter'])
  if (entered === null) return 'Unavailable'
  for (let attempt = 0; attempt < 25; attempt++) {
    const captured = paneCall(dir, launch, pane, ['capture-pane', '-p'])
    const confirmed = captured?.split('\n').some((line) =>
      line.includes('stopped') && !beforeLines.has(line) && !echoedLines.has(line) &&
      !line.trimEnd().endsWith(request))
    if (confirmed === true) return 'Done'
    Bun.sleepSync(20)
  }
  return 'Unavailable'
}
const shellWord = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
const commandFor = (staff: Pick<ProjectStaff, 'launch' | 'model'>, launch: string, prompt: string) => {
  const values = { session: providerSessionLaunchUuid(launch), model: shellWord(staff.model), prompt: shellWord(prompt) }
  const command = withStopHook(staff.launch)
    .replace(/\{(session|model|prompt)\}/gu, (_, key: keyof typeof values) => values[key])
  return staff.launch.includes('{prompt}') ? command : command + ' ' + values.prompt
}
const shellBuiltin = new Set(['exec', 'builtin', 'command', 'source', '.', 'cd', 'eval'])
// The first word of a launch template is normally the CLI binary. A quoted or expanded word is
// left to the pane; a simple word can be checked before the journal commits a session.
const firstWord = (command: string): string | undefined => {
  const word = /^([A-Za-z0-9_./-]+)/u.exec(command)?.[1]
  return word === undefined || word.includes('=') || shellBuiltin.has(word) ? undefined : word
}
const available = (dir: string, word: string) =>
  word.includes('/') ? existsSync(resolve(dir, word)) : Bun.which(word) !== null
const preflight = (dir: string, staff: Pick<ProjectStaff, 'launch' | 'model'>, command: string) => {
  const word = firstWord(command)
  if (word !== undefined && !available(dir, word))
    throw new Error(`The staff launch template starts with ${word}, which is not on PATH. Check the launch template ${staff.launch}.`)
}
const staffLaunchText = (command: string) => JSON.stringify(command).slice(0, 240)
const launchFailure = (what: string, command: string, stderr: string) =>
  new Error(`${what} could not be launched with ${staffLaunchText(command)}${stderr.trim() ? ': ' + stderr.trim() : '.'}`)

// The host bootstrap uses the journal's launch identity and the approved staff template.
export const spawnProjectBootstrap = (
  dir: string, launch: string, nonce: string, staff: Pick<ProjectStaff, 'launch' | 'model' | 'brief'>, project: URL,
  withBrief: (prompt: string, staff: Pick<ProjectStaff, 'brief'>) => string = identityBrief,
): void => {
  const prompt = withBrief([
    launchOpening('host'),
    guideText('pointer/LaunchAck', { launch }),
    guideText('pointer/LaunchWait'),
  ].join(' '), staff)
  const command = commandFor(staff, launch, prompt)
  preflight(dir, staff, command)
  const args = [
    'new-session', '-d', '-s', bootstrapSession(launch), '-c', dir, '-e', `${NONCE_ENV}=${nonce}`,
    '-e', `${PROJECT_ENV}=${project.href}`, '-e', `${SESSION_ENV}=session:${launch}`, '-e', `WORK_DIR=${dir}`,
    '--', 'sh', '-c', command,
  ]
  const result = tmux(dir, args)
  if (result.exitCode !== 0) throw launchFailure('The project bootstrap host', command, result.stderr.toString())
}

// Staff sessions and fresh reviews use the same private tmux socket as the host.
export const spawnProjectRun = (
  dir: string, launch: string, staff: Pick<ProjectStaff, 'launch' | 'model'>, token: string, prompt: string, nonce?: string,
): Of<typeof Address.Pane> => {
  const command = commandFor(staff, launch, prompt)
  preflight(dir, staff, command)
  const args = [
    'new-session', '-d', '-P', '-F', '#{pane_id}', '-s', bootstrapSession(launch), '-c', dir,
    '-e', `ARISTOTELES_TOKEN=${token}`, '-e', `ARISTOTELES_SESSION=session:${launch}`, '-e', `WORK_DIR=${dir}`,
    ...(nonce ? ['-e', `${NONCE_ENV}=${nonce}`] : []),
    '--', 'sh', '-c', command,
  ]
  const result = tmux(dir, args)
  if (result.exitCode !== 0) throw launchFailure('The project session', command, result.stderr.toString())
  const pane = /^(%\d+)$/m.exec(result.stdout.toString())?.[1]
  if (pane === undefined) throw launchFailure('The project session', command, 'tmux did not name its pane')
  return Address.Pane.make(pane)
}

// The live layer stays word-free: higher layers inject the staff brief formatter for the
// host spawn; the provider's other operations are unchanged.
export const briefedProjectBootstrap = (
  dir: string, project: URL, provider: ProjectBootstrap,
  withBrief: (prompt: string, staff: Pick<ProjectStaff, 'brief'>) => string = identityBrief,
): ProjectBootstrap => ({
  ...provider,
  spawn: (key, nonce, staff) => Effect.try({
    try: () => spawnProjectBootstrap(dir, projectLaunchKey(key), nonce, staff, project, withBrief),
    catch: (error) => refuse('Unavailable', Rationale.make(error instanceof Error && error.message !== ''
      ? error.message : 'The activation operation could not be confirmed.')),
  }),
})
