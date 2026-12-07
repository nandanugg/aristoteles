import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { plainWorkCommand, runProjectCli } from '../adapters/cli/project.ts'
import { doctorCommand, versionCommand } from '../adapters/cli/doctor.ts'
import { guideLines, guideTopicText } from '../adapters/cli/guide.ts'

const dirOf = (start: string): string => {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'aristoteles.yaml'))) return dir
    if (dirname(dir) === dir) return start
  }
}

const run = async (argv: readonly string[], dir: string): Promise<0 | 1 | 3> => {
  const db = process.env.ARISTOTELES_DB
  const env = db === undefined ? process.env : { ...process.env, ARISTOTELES_DB: resolve(dir, db) }
  const io = {
    cwd: dir, env,
    out: (line: string) => process.stdout.write(line + '\n'),
    err: (line: string) => process.stderr.write(line + '\n'),
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    gitUser: () => Bun.spawnSync(['git', 'config', 'user.name'], { cwd: dir }).stdout.toString().trim(),
  }
  // These commands are dispatched here, before the project CLI, and still print their guide.
  const noguide = argv.includes('--noguide')
  const args = argv.filter((word) => word !== '--noguide')
  const guide = (command: readonly string[]) => {
    if (noguide) return
    process.stdout.write(guideLines(args, command).join('\n') + '\n')
  }
  const startPage = async (at: string, vars: Readonly<Record<string, string | undefined>>) => {
    const { startProjectCommand } = await import('../adapters/web/project-start.ts')
    return startProjectCommand(at, ['start', '--detach'], vars)
  }
  if (args.length === 0) return plainWorkCommand(io, noguide, startPage)
  // The atlas and topics are read from guides/ and work without a project or a journal.
  if (args[0] === 'guide') {
    const text = guideTopicText(args.length === 2 ? args[1] : undefined)
    process.stdout.write(text.endsWith('\n') ? text : text + '\n')
    return 0
  }
  if (args[0] === '--version' || args[0] === 'version') {
    process.stdout.write(versionCommand() + '\n')
    guide(['version'])
    return 0
  }
  if (args[0] === 'doctor' && args.length === 1) {
    const code = doctorCommand(dir, env)
    guide(['doctor'])
    return code === 0 ? 0 : 1
  }
  if (args[0] === 'hook') {
    if (args[1] !== 'stopped' || args.length > 3) {
      process.stderr.write('InvalidInput · Use `work hook stopped <run>` with the 32-hex run identity.\n')
      return 1
    }
    const { stopHookCommand } = await import('../adapters/live/stop-hook.ts')
    const code = stopHookCommand(dir, args[2])
    guide(['hook', 'stopped'])
    return code
  }
  if (args[0] === 'stop' && args.length === 1) {
    const { stopProjectCommand } = await import('../adapters/web/project-start.ts')
    const code = await stopProjectCommand(dir, env)
    guide(['stop'])
    return code
  }
  if (args[0] === 'start') {
    const { startProjectCommand } = await import('../adapters/web/project-start.ts')
    const code = await startProjectCommand(dir, args, env)
    guide(['start'])
    return code
  }
  // A fresh `work session start` opens the project and then starts its page (B66). An existing
  // project keeps the page its host already started.
  if (args[0] === 'session' && args[1] === 'start') {
    const { dbPath } = await import('../core/services/project.ts')
    const fresh = !existsSync(dbPath(dir, env))
    const code = await runProjectCli(argv, io)
    if (code === 0 && fresh) await startPage(dir, env)
    return code
  }
  return runProjectCli(argv, io)
}

run(process.argv.slice(2), resolve(process.env.WORK_DIR ?? dirOf(process.cwd()))).then((code) => {
  process.exitCode = code
})
