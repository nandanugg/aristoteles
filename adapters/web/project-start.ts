import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import { ReadPosition } from '../../core/schema/project.ts'
import { dbPath, openEmptyProjectJournal, projectLock } from '../../core/services/project.ts'
import { excludeFromGit } from '../live/git-exclude.ts'
import {
  pageAlive, pageHealth, pageLaunchMode, pagePort, pageRecordUrl, pageServerUrl, pageSystemdRun, pageUnit, readPagePort,
  readPageRecord, stopPageUnit,
} from '../live/project-page.ts'
import { missingTools, missingToolsLine } from '../live/tools.ts'
import { projectUrls, startProjectServer } from './project-server.ts'
import { linkProjectSkills } from './project-skills.ts'

// The page serves an empty project, but not a journal of another format. Open it here so the
// reason reaches the person; a detached child would only leave it in the record's log.
const journalProblem = async (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> => {
  const opened = await Effect.runPromise(Effect.scoped(Effect.result(Effect.flatMap(
    openEmptyProjectJournal(dir, env),
    (journal) => journal.eventsAfter(ReadPosition.make(0)),
  ))))
  if (opened._tag === 'Failure') return opened.failure.why
  // A folder with no project row is not a page to serve blank: the host opens it first.
  return opened.success.length === 0
    ? 'No project is open. Run `work session start` in the host pane to open it, then open the printed page.'
    : null
}

export const startProjectCommand = async (
  dir: string, argv: readonly string[], env: Readonly<Record<string, string | undefined>>,
): Promise<0 | 1 | 3> => {
  // The host may run start, and so may the owner: the page is served before a project exists.
  // Only the two documented spellings are accepted.
  if (argv.slice(1).some((flag) => flag !== '--detach') || argv.length > 2) {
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
  const record = fileURLToPath(pageRecordUrl(dir, env))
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
  const previous = await pageServerUrl(dir, env)
  if (previous) { report(previous); openBrowser(previous); return 0 }
  const problem = await journalProblem(dir, env)
  if (problem !== null) {
    process.stderr.write(problem + '\n')
    return 1
  }
  mkdirSync(dirname(record), { recursive: true, mode: 0o700 })
  const chosenPort = () => {
    const recorded = readPagePort(dir, env)
    const port = pagePort(dir, env)
    if (recorded !== null && recorded !== port) {
      process.stdout.write(`The recorded port ${recorded} is taken; the page now uses ${port}.\n`)
    }
    return port
  }
  if (argv.includes('--detach')) {
    chosenPort()
    const launch = pageLaunchMode(dir, env)
    const systemdRun = launch === 'Systemd' ? pageSystemdRun(env) : null
    if (launch === 'Systemd' && systemdRun !== null) {
      // A transient user service keeps the page outside the caller's process tree; the service's
      // main pid is the page itself, which writes the same record a plain start does.
      const unit = Bun.spawnSync([
        systemdRun, '--user', `--unit=${pageUnit(dir, env)}`, '--collect',
        `--property=WorkingDirectory=${dir}`,
        `--setenv=WORK_DIR=${dir}`,
        '--setenv=WORK_NO_OPEN=1',
        `--setenv=ARISTOTELES_DB=${dbPath(dir, env)}`,
        process.execPath, join(import.meta.dir, '..', '..', 'bin', 'work.js'), 'start',
      ], { env, stdout: 'ignore', stderr: 'ignore' })
      if (unit.exitCode === 0) {
        for (let i = 0; i < 100; i++) {
          await Bun.sleep(100)
          const url = await pageServerUrl(dir, env)
          if (url) { report(url); openBrowser(url); return 0 }
        }
        process.stderr.write('The Project page could not start.\n')
        return 3
      }
    }
    // systemd is absent, switched off for tests, or refused the unit: use the plain detached
    // process the page used before the user service.
    const log = openSync(record + '.log', 'a', 0o600)
    const child = spawn(process.execPath, [join(import.meta.dir, '..', '..', 'bin', 'work.js'), 'start'], {
      cwd: dir, env: { ...env, WORK_DIR: dir, WORK_NO_OPEN: '1' }, detached: true, stdio: ['ignore', log, log],
    })
    closeSync(log)
    child.unref()
    for (let i = 0; i < 100; i++) {
      await Bun.sleep(100)
      const url = await pageServerUrl(dir, env)
      if (url) { report(url); openBrowser(url); return 0 }
      if (child.exitCode !== null) break
    }
    process.stderr.write('The Project page could not start.\n')
    return 3
  }
  const started = await Effect.runPromise(Effect.scoped(Effect.andThen(projectLock(dir), Effect.tryPromise(async () => {
    const existing = await pageServerUrl(dir, env)
    if (existing) { report(existing); openBrowser(existing); return 0 as const }
    const port = chosenPort()
    linkProjectSkills(dir)
    excludeFromGit(dir, ['.work/'])
    const server = await startProjectServer(dir, env, port)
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
  dir: string, env: Readonly<Record<string, string | undefined>>,
): Promise<0 | 1 | 3> => {
  if (env.ARISTOTELES_SESSION || env.ARISTOTELES_TOKEN) {
    process.stderr.write('Stop the Project page from the host shell.\n')
    return 1
  }
  const record = fileURLToPath(pageRecordUrl(dir, env))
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
  // The transient unit owns the page process when systemd started it. Stopping the unit is
  // best effort: a plain page, or a host without systemd, has neither a unit nor systemctl.
  stopPageUnit(dir, env)
  if (saved && alive) {
    if (pageAlive(saved.pid)) process.kill(saved.pid, 'SIGTERM')
    for (let i = 0; i < 40 && pageAlive(saved.pid); i++) await Bun.sleep(50)
    if (pageAlive(saved.pid)) {
      process.stderr.write(`The Project page at ${url!.href} did not stop.\n`)
      return 3
    }
  }
  if (saved) {
    if (existsSync(record)) unlinkSync(record)
    process.stdout.write(alive
      ? `Stopped Project page ${url!.href}\n`
      : 'Removed a stale Project page record.\n')
    return 0
  }
  if (existsSync(record)) {
    unlinkSync(record)
    process.stdout.write('Removed a stale Project page record.\n')
  } else {
    process.stdout.write('No Project page is running for this directory.\n')
  }
  return 0
}
