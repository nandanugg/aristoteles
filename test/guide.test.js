import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Effect } from 'effect'
import { guideLines } from '../adapters/cli/guide.ts'
import { create, open } from '../src/store/project.probe.ts'
import { activateTasks } from '../src/store/task.probe.ts'

const bin = resolve(import.meta.dir, '../bin/work.js')
const ROOT = resolve(import.meta.dir, '..')
const quote = (word) => "'" + word.replaceAll("'", "'\\''") + "'"
const terminal = (args) => ['script', '-qec', [process.execPath, bin, ...args].map(quote).join(' '), '/dev/null']
const run = (args, dir, { tty = false, env = {} } = {}) => {
  const command = tty ? terminal(args) : [process.execPath, bin, ...args]
  const result = Bun.spawnSync(command, { cwd: dir, env: { ...process.env, WORK_DIR: dir, ...env } })
  return {
    code: result.exitCode,
    out: result.stdout.toString().replaceAll('\r', ''),
    err: result.stderr.toString().replaceAll('\r', ''),
  }
}
const project = () => {
  const dir = mkdtempSync(join(tmpdir(), 'work-guide-'))
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  return dir
}

// The command table of adapters/cli/guide.ts, so a command added there is covered here.
const source = readFileSync(join(ROOT, 'adapters/cli/guide.ts'), 'utf8')
const specs = [...source.matchAll(/\{ path: \[([^\]]+)\]/gu)]
  .map((match) => [...match[1].matchAll(/'([^']+)'/gu)].map((part) => part[1]))
const argvOf = (path) => path[0] === 'version' ? ['version'] : path
const textOf = (argv) => guideLines(argvOf(argv)).join('\n')
const practiceFiles = [...source.matchAll(/'((?:onboarding|practices)\/[a-z-]+)': '([^']+\.md)'/gu)]
  .map((match) => ({ guide: match[1], file: match[2] }))

test('the command table is not empty and every command prints a guide', () => {
  expect(specs.length).toBeGreaterThan(30)
  for (const path of specs) {
    const text = textOf(path)
    expect(text.length, path.join(' ')).toBeGreaterThan(0)
    expect(text, path.join(' ')).toContain('[guide cli/')
    expect(text, path.join(' ')).toContain('Guide for work')
  }
})

test('five commands are dispatched before the project CLI and still need their guide hook', () => {
  const blocks = source.split(/\n  \{ path: /u).slice(1)
  const main = blocks.filter((block) => block.includes("dispatch: 'main'"))
    .map((block) => /^\['([^']+)'/.exec(block)?.[1])
    .sort()
  expect(main).toEqual(['doctor', 'hook', 'start', 'stop', 'version'])
})

test('every practice and onboarding guide ships with the CLI and is mapped by a command', () => {  expect(practiceFiles.length).toBe(13)
  const printed = specs.map((path) => textOf(path)).join('\n')
  for (const { guide, file } of practiceFiles) {
    expect(existsSync(join(ROOT, 'guides', file)), guide).toBe(true)
    expect(printed, guide).toContain(`[guide ${guide}]`)
  }
})

test('the commands map to the practice files the round names', () => {
  for (const command of ['split', 'join-parts', 'redistribute']) expect(textOf([command])).toContain('[guide practices/split]')
  expect(textOf(['review'])).toContain('[guide practices/review]')
  expect(textOf(['report'])).toContain('[guide practices/task]')
  expect(textOf(['report'])).toContain('[guide practices/live-work]')
  expect(textOf(['assess'])).toContain('[guide practices/raised]')
  expect(textOf(['try-again'])).toContain('[guide practices/raised]')
  expect(textOf(['take-as-is'])).toContain('[guide practices/raised]')
  expect(textOf(['drop'])).toContain('[guide practices/raised]')
  expect(textOf(['onboard', 'open'])).toContain('[guide onboarding/draft]')
  expect(textOf(['onboard', 'check'])).toContain('[guide onboarding/draft]')
  expect(textOf(['onboard', 'status'])).toContain('[guide onboarding/assess]')
  expect(textOf(['onboard', 'status'])).toContain('[guide onboarding/handoff]')
  expect(textOf(['session', 'launch'])).toContain('[guide onboarding/draft]')
})

test('the CLI reference is generated from the command definitions and inputs', () => {
  const reference = textOf(['report'])
  expect(reference).toContain('work report <token> <task> --on=<read> --file=report.yaml')
  expect(reference).toContain('input: WorkResult { attempt, summary, files, found }')
  expect(textOf(['split'])).toContain('input: Partition { why, reviewFit, parts }')
  expect(textOf(['send'])).toContain('input: TaskDraftWithPartition { name, goal, role, reviewer, direction, facts, partition }')
  expect(textOf(['onboard', 'open'])).toContain('input: opening { owner, roles, staff, subscription }')
  expect(textOf(['review'])).toContain('input: facts { outcomes, findings }')
  expect(textOf(['review'])).toContain('input: members [ { task, facts } ]')
})

test('the shipped practice guides state the current evidence rule', () => {
  const review = textOf(['review'])
  const report = textOf(['report'])
  const guidance = textOf(['onboard', 'submit'])
  expect(review).toContain('A result needs no files.')
  expect(review).not.toContain('needs that file in the result')
  expect(review).not.toContain('quotes a reported file image')
  expect(report).toContain('Omit `files` (or leave it empty) when no file image is part of the result')
  expect(report).toContain('Every Command criterion is re-observed for each')
  expect(report).not.toContain('so report the file it is checked in')
  expect(guidance).toContain('Every Command rule runs again')
  expect(guidance).not.toContain('Run only the changed command rules')
  expect(guidance).not.toContain('reuses an unchanged')
})

test('the shipped usage guides state the read-only view and the named owner report', () => {
  for (const file of ['guides/practices/staffing.md', 'guides/practices/live-work.md', 'skills/aristoteles/SKILL.md']) {
    const text = readFileSync(join(ROOT, file), 'utf8')
    expect(text, file).toContain('work usage --model')
    expect(text, file).toContain('work usage <session> --tokens=N')
    expect(text, file).toContain('never ends or stops the session')
    expect(text, file).not.toContain('usage --model --tokens')
    expect(text, file).not.toContain('ends that session')
    expect(text, file).not.toContain('ends the current session')
  }
})

test('work <command> prints its guide with its output, and --noguide prints none', () => {
  const dir = project()
  try {
    const opening = {
      owner: { _tag: 'Human', name: 'Owner' },
      roles: [
        { _tag: 'Host', key: 'role:host', name: 'Host', responsibility: { number: 1, acceptedIn: 1,
          value: { summary: 'Send work', introduction: 'Read the project.', duties: ['Send a task.'] } } },
        { _tag: 'Pipeline', key: 'role:pipeline', name: 'Pipeline', responsibility: { number: 1, acceptedIn: 1,
          value: { summary: 'Review raised work', introduction: 'Read the evidence.', duties: ['Record the cause.'] } } },
      ],
      staff: { _tag: 'Staff', key: 'staff:host', name: 'Host staff', roles: ['role:host'], subagents: 2,
        model: 'test-model', launch: 'sleep 1', why: 'The host runs the project.', subscription: { key: 'subscription:local' } },
      subscription: { key: 'subscription:local', provider: 'local', account: 'test', plan: 'fixed', usageWindow: 300,
        sessions: { _tag: 'Unlimited' }, estimate: { _tag: 'NoEstimate' } },
    }
    writeFileSync(join(dir, 'project.yaml'), Bun.YAML.stringify(opening))
    for (const [args, guide] of [
      [['help'], 'cli/work'],
      [['onboard', 'rules'], 'practices/review'],
      [['onboard', 'check', '--file=project.yaml'], 'onboarding/draft'],
      [['skill', 'install'], 'cli/host'],
    ]) {
      const withGuide = run(args, dir)
      expect(withGuide.code, args.join(' ')).toBe(0)
      expect(withGuide.out, args.join(' ')).toContain(`[guide ${guide}]`)
      const silent = run([...args, '--noguide'], dir)
      expect(silent.code, args.join(' ')).toBe(0)
      expect(silent.out, args.join(' ')).not.toContain('[guide')
      expect(silent.out).not.toContain('Guide for')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('bare help and --help print the help with its guide, not another command’s', () => {
  const dir = project()
  try {
    for (const args of [['--help'], ['help']]) {
      const printed = run(args, dir)
      expect(printed.code, args.join(' ')).toBe(0)
      expect(printed.out, args.join(' ')).toContain('[guide cli/work]')
      expect(printed.out, args.join(' ')).not.toContain('[guide practices/')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('an interposed --on value leaves the command and its guide intact', async () => {
  const dir = project()
  const ready = (db) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(db)
    const added = yield* create(journal)
    return (yield* activateTasks(journal, added.state)).read
  })))
  try {
    const guided = join(dir, 'guided.db')
    const read = await ready(guided)
    const started = run(['project', '--on', String(read), 'start'], dir, { tty: true, env: { ARISTOTELES_DB: guided } })
    expect(started.code).toBe(0)
    expect(started.out).toContain('Committed event')
    expect(started.out).toContain('[guide practices/live-work]')
    const silentDb = join(dir, 'silent.db')
    const silentRead = await ready(silentDb)
    const silent = run(['project', '--on', String(silentRead), 'start', '--noguide'], dir,
      { tty: true, env: { ARISTOTELES_DB: silentDb } })
    expect(silent.code).toBe(0)
    expect(silent.out).toContain('Committed event')
    expect(silent.out).not.toContain('[guide')
  } finally { rmSync(dir, { recursive: true, force: true }) }
}, 20_000)
