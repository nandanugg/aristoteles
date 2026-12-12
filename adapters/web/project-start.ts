import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import { ReadPosition } from '../../core/schema/project.ts'
import { openEmptyProjectJournal, projectLock, WORK } from '../../core/services/project.ts'
import type { ProjectName } from '../../core/schema/project.ts'
import { excludeFromGit } from '../live/git-exclude.ts'
import {
  explicitPagePort, pageAlive, pageEnvironmentNames, pageEnvironmentValue, pageHealth, pagePort, pageRecordUrl,
  pageServerUrl, pageSystemdRun, pageUnit, pageUnitState, readPagePort, readPageRecord, resetPageUnit, stopPageUnit,
} from '../live/project-page.ts'
import { missingTools, missingToolsLine } from '../live/tools.ts'
import { projectUrls, startProjectServer } from './project-server.ts'
import { linkProjectSkills } from './project-skills.ts'

// The page serves an empty project, but not a journal of another format. Open it here so the
// reason reaches the person; a detached child would only leave it in the record's log.
const journalProblem = async (
  dir: string, name: ProjectName, env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> => {
  const opened = await Effect.runPromise(Effect.scoped(Effect.result(Effect.flatMap(
    openEmptyProjectJournal(dir, name, env),
    (journal) => journal.eventsAfter(ReadPosition.make(0)),
  ))))
  if (opened._tag === 'Failure') return opened.failure.why
  // A folder with no project row is not a page to serve blank: the host opens it first.
  return opened.success.length === 0
    ? 'No project is open. Run `work session start` in the host pane to open it, then open the printed page.'
    : null
}

// A page start and its record settle asynchronously; the start path waits for the same health
// answer every reader uses.
const waitForPage = async (
  dir: string, name: ProjectName, env: Readonly<Record<string, string | undefined>>, tries = 100,
): Promise<URL | null> => {
  for (let i = 0; i < tries; i++) {
    await Bun.sleep(100)
    const url = await pageServerUrl(dir, name, env)
    if (url) return url
  }
  return null
}

export const startProjectCommand = async (
  dir: string, name: ProjectName, argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<0 | 1 | 3> => {
  // The host may run start, and so may the owner: the page is served before a project exists.
  // Only the two documented spellings are accepted.
  const flags = argv.filter((word) => !word.startsWith('--project'))
  if (flags.slice(1).some((flag) => flag !== '--detach') || flags.length > 2) {
    process.stderr.write('Use `work start [--detach]`.\n')
    return 1
  }
  // Starting the page takes the project lock. The page itself serves without tmux; a
  // project that launches staff reports the missing tool when it tries.
  const missing = missingTools([])
  if (missing.length) {
    process.stderr.write('Unavailable · ' + missingToolsLine(missing) + '\n')
    return 1
  }
  const record = fileURLToPath(pageRecordUrl(dir, name))
  // A machine without an opener (a server over ssh) keeps the printed address.
  const openBrowser = (url: URL) => {
    if (env.WORK_NO_OPEN) return
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
    if (Bun.which(opener)) Bun.spawn([opener, url.href], { stdout: 'ignore', stderr: 'ignore' })
  }
  const report = (url: URL, addresses = projectUrls(Number(url.port)).urls) => {
    process.stdout.write(`Project page ${url.href}\n`)
    const network = addresses.filter((address) => address.href !== url.href)
    if (network.length) process.stdout.write(`From other machines: ${network.map((address) => address.href).join(', ')}\n`)
  }
  const previous = await pageServerUrl(dir, name, env)
  if (previous) { report(previous); openBrowser(previous); return 0 }
  const problem = await journalProblem(dir, name, env)
  if (problem !== null) {
    process.stderr.write(problem + '\n')
    return 1
  }
  mkdirSync(dirname(record), { recursive: true, mode: 0o700 })
  // An explicit WORK_PORT wins over the recorded port; a recorded port another process holds is
  // replaced and named. The port file is already written atomically by pagePort.
  const chosenPort = () => {
    const override = explicitPagePort(env)
    const recorded = readPagePort(dir, name)
    const port = pagePort(dir, name, env)
    if (override !== null) {
      if (recorded !== null && recorded !== port) {
        process.stdout.write(`WORK_PORT is set; the page uses ${port} instead of the recorded port ${recorded}.\n`)
      }
    } else if (recorded !== null && recorded !== port) {
      process.stdout.write(`The recorded port ${recorded} is taken; the page now uses ${port}.\n`)
    }
    return port
  }
  if (argv.includes('--detach')) {
    // The lock covers the port choice and the launch only. The page (a plain child or a unit)
    // takes the lock itself once it serves, so holding it while waiting would deadlock.
    const decide = async (): Promise<
      | Readonly<{ _tag: 'Existing'; url: URL }>
      | Readonly<{ _tag: 'Unit'; unit: string; active: boolean; port: number | null }>
      | Readonly<{ _tag: 'Plain' }>
      | Readonly<{ _tag: 'Broken'; why: string }>
    > => {
      const existing = await pageServerUrl(dir, name, env)
      if (existing) return { _tag: 'Existing', url: existing }
      const unit = pageUnit(dir, name)
      // A plain page by request or by test never creates a systemd unit; doctor owns the probe.
      const systemdRun = env.WORK_PAGE_PLAIN === undefined ? pageSystemdRun(env) : null
      const state = systemdRun === null ? 'unknown' as const : pageUnitState(dir, name, env)
      // An active unit is a running page. Its record is the address; never start a second.
      if (systemdRun !== null && state === 'active')
        return { _tag: 'Unit', unit, active: true, port: readPagePort(dir, name) }
      chosenPort()
      if (systemdRun !== null) {
        // A failed or inactive unit with this name is a leftover: clear it before the start.
        if (state === 'failed' || state === 'inactive') resetPageUnit(dir, name, env)
        // The real unit launch is the only systemd check a start makes; the availability probe
        // belongs to `work doctor`.
        let started = false
        try {
          started = Bun.spawnSync([
            systemdRun, '--user', `--unit=${unit}`, '--collect',
            `--property=WorkingDirectory=${dir}`,
            `--setenv=WORK_DIR=${dir}`,
            '--setenv=WORK_NO_OPEN=1',
            ...pageEnvironmentNames.flatMap((name) => {
              const value = pageEnvironmentValue(env, name)
              return value === undefined ? [] : [`--setenv=${name}=${value}`]
            }),
            process.execPath, join(import.meta.dir, '..', '..', 'bin', 'work.js'), 'start', '--project=' + name,
          ], { env, stdout: 'ignore', stderr: 'ignore' }).exitCode === 0
        } catch { started = false }
        if (started) return { _tag: 'Unit', unit, active: false, port: null }
        // A unit that half-started must not survive a fallback to the plain process.
        const problem = stopPageUnit(dir, name, env)
        if (problem !== null || pageUnitState(dir, name, env) === 'active')
          return { _tag: 'Broken',
            why: `The Project page unit ${unit} could not be stopped${problem === null ? '.' : ': ' + problem + '.'}` }
      }
      return { _tag: 'Plain' }
    }
    const detached = await Effect.runPromise(Effect.scoped(
      Effect.andThen(projectLock(dir, name), Effect.tryPromise(decide)),
    ).pipe(Effect.result))
    if (detached._tag === 'Failure') {
      process.stderr.write('Unavailable · The project lock could not be acquired.\n')
      return 3
    }
    const chosen = detached.success
    if (chosen._tag === 'Broken') {
      process.stderr.write(chosen.why + '\n')
      return 3
    }
    if (chosen._tag === 'Existing') {
      report(chosen.url)
      openBrowser(chosen.url)
      return 0
    }
    if (chosen._tag === 'Unit') {
      // A just-started unit gets the full wait; an active one already had its chance to write
      // its record, so its address is reported without a long wait.
      const url = await waitForPage(dir, name, env, chosen.active ? 10 : 100)
      if (url) { report(url); openBrowser(url); return 0 }
      if (chosen.active) {
        // The unit runs but its record is gone: report the recorded address, never spawn a
        // second page beside it.
        if (chosen.port !== null) {
          report(new URL(`http://127.0.0.1:${chosen.port}/`))
          return 0
        }
        process.stderr.write(`The Project page unit ${chosen.unit} is active, but it has no port record.\n`)
        return 3
      }
      // The new unit did not answer. Stop it before any plain fallback, so a running unit is
      // never left behind with no record.
      const problem = stopPageUnit(dir, name, env)
      if (problem !== null || pageUnitState(dir, name, env) === 'active') {
        process.stderr.write(`The Project page unit ${chosen.unit} did not start and could not be stopped` +
          `${problem === null ? '.' : ': ' + problem + '.'}\n`)
        return 3
      }
    }
    // systemd is absent, switched off for tests, or refused the unit: use the plain detached
    // process the page used before the user service.
    const log = openSync(record + '.log', 'a', 0o600)
    const child = spawn(process.execPath,
      [join(import.meta.dir, '..', '..', 'bin', 'work.js'), 'start', '--project=' + name], {
        cwd: dir, env: { ...env, WORK_DIR: dir, WORK_NO_OPEN: '1' }, detached: true, stdio: ['ignore', log, log],
      })
    closeSync(log)
    child.unref()
    for (let i = 0; i < 100; i++) {
      await Bun.sleep(100)
      const url = await pageServerUrl(dir, name, env)
      if (url) { report(url); openBrowser(url); return 0 }
      if (child.exitCode !== null) break
    }
    process.stderr.write('The Project page could not start.\n')
    return 3
  }
  const started = await Effect.runPromise(Effect.scoped(Effect.andThen(projectLock(dir, name), Effect.tryPromise(async () => {
    const existing = await pageServerUrl(dir, name, env)
    if (existing) { report(existing); openBrowser(existing); return 0 as const }
    const port = chosenPort()
    linkProjectSkills(dir)
    excludeFromGit(dir, [WORK + '/'])
    const server = await startProjectServer(dir, name, env, port)
    writeFileSync(record, JSON.stringify({ pid: process.pid, port: Number(server.url.port) }), { mode: 0o600 })
    const stop = () => {
      server.stop()
      try {
        const owned = readPageRecord(record)
        if (owned?.pid === process.pid) unlinkSync(record)
      } catch {}
    }
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
    report(server.url, server.urls)
    openBrowser(server.url)
    return 0 as const
  }))).pipe(Effect.result))
  if (started._tag === 'Success') return started.success
  process.stderr.write('The Project page could not start.\n')
  return 3
}

export const stopProjectCommand = async (
  dir: string, name: ProjectName, env: Readonly<Record<string, string | undefined>>,
): Promise<0 | 1 | 3> => {
  if (env.ARISTOTELES_SESSION || env.ARISTOTELES_TOKEN) {
    process.stderr.write('Stop the Project page from the host shell.\n')
    return 1
  }
  const record = fileURLToPath(pageRecordUrl(dir, name))
  const hadRecord = existsSync(record)
  const saved = readPageRecord(record)
  const url = saved ? new URL(`http://127.0.0.1:${saved.port}/`) : null
  const alive = saved ? pageAlive(saved.pid) : false
  if (saved && alive) {
    const health = await pageHealth(url!, dir)
    if (!health) {
      process.stderr.write(`The recorded Project page at ${url!.href} does not answer as this project; left it running.\n`)
      return 1
    }
  }
  // The transient unit owns the page process when systemd started it. A failed stop is reported
  // and the pid is still stopped below: a page that answers the record is not left behind.
  const unit = pageUnit(dir, name)
  const wasRunning = pageUnitState(dir, name, env) === 'active'
  const unitProblem = stopPageUnit(dir, name, env)
  const unitRunning = pageUnitState(dir, name, env) === 'active'
  if (unitProblem !== null)
    process.stderr.write(`The Project page unit ${unit} did not stop: ${unitProblem}.\n`)
  if (saved) {
    if (pageAlive(saved.pid)) {
      process.kill(saved.pid, 'SIGTERM')
      for (let i = 0; i < 40 && pageAlive(saved.pid); i++) await Bun.sleep(50)
      if (pageAlive(saved.pid)) {
        process.stderr.write(`The Project page at ${url!.href} did not stop.\n`)
        return 3
      }
    }
    if (unitRunning) {
      // Keep the record: the page that unit owns may still answer a later stop.
      process.stderr.write(`The Project page unit ${unit} is still running.\n`)
      return 3
    }
    if (existsSync(record)) unlinkSync(record)
    process.stdout.write(alive ? `Stopped Project page ${url!.href}\n` : 'Stopped the Project page.\n')
    return unitProblem === null ? 0 : 1
  }
  if (existsSync(record)) unlinkSync(record)
  if (unitRunning) {
    process.stderr.write(`The Project page unit ${unit} is still running.\n`)
    return 3
  }
  process.stdout.write(hadRecord || wasRunning
    ? 'Stopped the Project page.\n'
    : 'No Project page is running for this directory.\n')
  return unitProblem === null ? 0 : 1
}
