// The install diagnostics: what the CLI runs, where it runs from, and the store it reads.
import { Database } from 'bun:sqlite'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { dbPath, guidancePath, GUIDANCE_APPLICATION, GUIDANCE_FORMAT, PROJECT_APPLICATION, PROJECT_FORMAT } from '../../core/services/project.ts'
import { ProjectName } from '../../core/schema/project.ts'
import { pageEnvironmentValue, pageLaunchWords } from '../live/project-page.ts'
import { resolveT3, t3Doctor } from '../live/t3-contract.ts'

const ROOT = resolve(import.meta.dir, '..', '..')
const REQUIRED = ['core', 'adapters', 'src', 'bin', 'skills/aristoteles/SKILL.md', 'guides/introduction.md', 'install.sh', 'package.json', 'tsconfig.json']

const packageVersion = (): string => {
  try {
    const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version?: unknown }
    return typeof version === 'string' ? version : '(not set)'
  } catch { return '(unreadable)' }
}
const atLeast = (version: string, minimum: string): boolean => {
  const left = version.split('.').map((part) => Number.parseInt(part, 10))
  const right = minimum.split('.').map((part) => Number.parseInt(part, 10))
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const a = left[i] ?? 0
    const b = right[i] ?? 0
    if (Number.isNaN(a) || Number.isNaN(b)) return false
    if (a !== b) return a > b
  }
  return true
}
const guidance = (dir: string) => {
  const path = guidancePath(dir)
  if (!existsSync(path)) return { ok: true, text: `${path} (not created yet)` }
  try {
    const db = new Database(path, { readonly: true })
    try {
      const { user_version } = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!
      const { application_id } = db.query<{ application_id: number }, []>('PRAGMA application_id').get()!
      return user_version === GUIDANCE_FORMAT && application_id === GUIDANCE_APPLICATION
        ? { ok: true, text: `${path} (format ${GUIDANCE_FORMAT})` }
        : { ok: false, text: `${path} (format ${user_version}, expected ${GUIDANCE_FORMAT})` }
    } finally { db.close() }
  } catch {
    return { ok: false, text: `${path} (not readable as a guidance store)` }
  }
}
const journal = (dir: string, name: ProjectName | null) => {
  if (name === null) return { ok: true, text: 'no project in this folder yet' }
  const path = dbPath(dir, name)
  if (!existsSync(path) || statSync(path).size === 0) return { ok: true, text: `${path} (not opened yet)` }
  try {
    const db = new Database(path, { readonly: true })
    const { user_version } = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!
    const { application_id } = db.query<{ application_id: number }, []>('PRAGMA application_id').get()!
    db.close()
    return user_version === PROJECT_FORMAT && application_id === PROJECT_APPLICATION
      ? { ok: true, text: `${path} (format ${PROJECT_FORMAT})` }
      : { ok: false, text: `${path} (format ${user_version}, expected ${PROJECT_FORMAT})` }
  } catch {
    return { ok: false, text: `${path} (not readable as project journal)` }
  }
}

export const versionCommand = (): string => [
  `aristoteles ${packageVersion()}`,
  `code root ${ROOT}`,
  `journal format ${PROJECT_FORMAT}`,
  `bun ${Bun.version}`,
].join('\n')

export const doctorCommand = (
  dir: string, name: ProjectName | null, env: Readonly<Record<string, string | undefined>>,
): number => {
  const checks: Array<{ readonly name: string; readonly ok: boolean; readonly text: string }> = []
  checks.push({ name: 'bun', ok: atLeast(Bun.version, '1.4.3'), text: `${Bun.version} (needs 1.4.3 or later)` })
  for (const tool of ['git', 'tmux'] as const) {
    const found = Bun.which(tool)
    checks.push({ name: tool, ok: found !== null, text: found ?? 'not on PATH' })
  }
  const t3 = resolveT3(env)
  const t3Line = t3 === undefined
    ? 'FAIL not found under ~/.t3/runtime or on PATH; T3 Code thread sessions need it'
    : t3Doctor(t3, dir)
  checks.push({ name: 't3', ok: t3Line.startsWith('ok '), text: t3Line.replace(/^(?:ok|FAIL) /u, '') })
  // The page launch is probed once here and never by `work start`: systemd decides whether a
  // transient user service or the plain detached process serves the page.
  const pageWords = pageLaunchWords(dir, name ?? ProjectName.make('project'), env)
  const noBus = (env.XDG_RUNTIME_DIR ?? process.env.XDG_RUNTIME_DIR) === undefined
  const pageText = pageWords + (pageWords.startsWith('plain detached') && noBus
    ? '; no user bus (XDG_RUNTIME_DIR is unset); a plain page stops at logout unless lingering is on'
    : '')
  checks.push({ name: 'page', ok: !pageWords.startsWith('unavailable'), text: pageText })
  // The page launches and observes sessions under its own launch environment, so the tools it
  // needs are looked up there, not in the doctor's shell.
  const pagePath = pageEnvironmentValue(env, 'PATH') ?? ''
  const pageHome = pageEnvironmentValue(env, 'HOME')
  const tmuxInPage = Bun.which('tmux', { PATH: pagePath })
  const t3InPage = resolveT3({ ...env, PATH: pagePath, ...(pageHome === undefined ? {} : { HOME: pageHome }) })
  const pageTools = [tmuxInPage, t3InPage].filter((path): path is string => path !== null && path !== undefined)
  checks.push({ name: 'page tools', ok: pageTools.length > 0,
    text: pageTools.length > 0
      ? pageTools.join(', ')
      : `neither tmux nor t3 resolves from the page (PATH ${pagePath === '' ? '(empty)' : pagePath})` })
  const missing = REQUIRED.filter((path) => !existsSync(join(ROOT, path)))
  checks.push({ name: 'code root', ok: missing.length === 0,
    text: missing.length ? `${ROOT} (missing ${missing.join(', ')})` : ROOT })
  const store = journal(dir, name)
  checks.push({ name: 'journal', ok: store.ok, text: store.text })
  const shared = guidance(dir)
  checks.push({ name: 'guidance', ok: shared.ok, text: shared.text })
  for (const check of checks) process.stdout.write(`${check.ok ? 'ok  ' : 'FAIL'} ${check.name.padEnd(10)} ${check.text}\n`)
  return checks.every(({ ok }) => ok) ? 0 : 1
}
