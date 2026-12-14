import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Effect } from 'effect'
import { COMMANDS, LONG_GUIDES, guideTopics } from '../guides/registry.ts'
import { guideLines, guideTopicText } from '../adapters/cli/guide.ts'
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

const argvOf = (path) => path[0] === 'version' ? ['version'] : path
const textOf = (argv) => guideLines(argvOf(argv)).join('\n')

test('the command table is not empty and every command prints its short guide', () => {
  expect(COMMANDS.length).toBeGreaterThan(30)
  for (const command of COMMANDS) {
    const text = textOf(command.path)
    expect(text.length, command.path.join(' ')).toBeGreaterThan(0)
    expect(text, command.path.join(' ')).toContain('[guide cli]')
    expect(text, command.path.join(' ')).toContain('Guide for work')
    expect(text, command.path.join(' ')).toContain(command.usage)
  }
})

test('six commands are dispatched before the project CLI and still need their guide hook', () => {
  const main = COMMANDS.filter((command) => command.dispatch === 'main')
    .map((command) => command.path[0]).sort()
  expect(main).toEqual(['doctor', 'guide', 'hook', 'start', 'stop', 'version'])
})

test('every long guide ships with the CLI and every topic is in the atlas', () => {
  expect(guideTopics.length).toBe(14)
  const atlas = guideTopicText()
  for (const topic of guideTopics) {
    for (const file of LONG_GUIDES[topic].files)
      expect(existsSync(join(ROOT, 'guides', file)), topic + ' ' + file).toBe(true)
    expect(atlas, topic).toContain(topic + ' — ')
  }
})

test('the commands map to the topics the round names', () => {
  for (const command of ['split', 'join-parts', 'redistribute']) expect(textOf([command])).toContain('[guide split]')
  expect(textOf(['review'])).toContain('[guide review]')
  expect(textOf(['report'])).toContain('[guide task]')
  expect(textOf(['report'])).toContain('[guide live-work]')
  expect(textOf(['assess'])).toContain('[guide raised]')
  expect(textOf(['try-again'])).toContain('[guide raised]')
  expect(textOf(['take-as-is'])).toContain('[guide raised]')
  expect(textOf(['drop'])).toContain('[guide raised]')
  for (const command of [['onboard', 'open'], ['onboard', 'check'], ['onboard', 'status']])
    expect(textOf(command)).toContain('[guide onboarding]')
  expect(textOf(['session', 'launch'])).toContain('[guide staffing]')
  expect(textOf(['act', 'relay'])).toContain('[guide relay]')
})

test('the CLI reference is generated from the command definitions and inputs', () => {
  const reference = textOf(['report'])
  expect(reference).toContain('work report <token> <task> --on=<read> --file=report.yaml')
  expect(reference).toContain('input: WorkResult { attempt, summary, files, found, state }')
  expect(textOf(['split'])).toContain('input: Partition { why, reviewFit, parts }')
  expect(textOf(['send'])).toContain('input: TaskDraftWithPartition { name, summary, brief, stage, direction, facts, partition }')
  expect(textOf(['onboard', 'open'])).toContain('input: opening { owner, roles, staff, subscription }')
  expect(textOf(['review'])).toContain('input: facts { outcomes, findings }')
  expect(textOf(['review'])).toContain('input: members [ { task, facts } ]')
})

test('the shipped topics state the current evidence rule', () => {
  const review = readFileSync(join(ROOT, 'guides/review.md'), 'utf8')
  const task = readFileSync(join(ROOT, 'guides/task.md'), 'utf8')
  expect(review).toContain('A result needs no files.')
  expect(review).not.toContain('needs that file in the result')
  expect(review).not.toContain('quotes a reported file image')
  expect(task).toContain('Omit `files` (or leave it empty) when no file image is part of the result')
  expect(readFileSync(join(ROOT, 'guides/live-work.md'), 'utf8')).toContain('Every Command criterion is re-observed for each')
  expect(task).not.toContain('so report the file it is checked in')
})

test('the shipped topics describe the owner summary and the staff brief', () => {
  for (const file of ['guides/task.md', 'guides/roles.md', 'guides/onboarding/draft.md', 'guides/split.md', 'guides/raised.md'])
    expect(readFileSync(join(ROOT, file), 'utf8'), file).toContain('Pyramid')
  const task = readFileSync(join(ROOT, 'guides/task.md'), 'utf8')
  expect(task).toContain('State it in `brief`')
  expect(task).toContain('one sentence with the main point')
  expect(task).toMatch(/`points` as a non-empty list of\s+supporting sentences/u)
  expect(task).toContain('A Standard has a `summary` for the owner and a `brief` for the staff')
  expect(readFileSync(join(ROOT, 'guides/onboarding/draft.md'), 'utf8')).toContain('Write every `summary` in Pyramid order')
  expect(readFileSync(join(ROOT, 'guides/roles.md'), 'utf8')).toContain('write it in Pyramid order with one `lead` sentence')
})

test('the shipped topics describe stages, relations, role icons and staff subagents', () => {
  const task = readFileSync(join(ROOT, 'guides/task.md'), 'utf8')
  expect(task).toContain('stage: Build')
  expect(task).toContain('required `relations` array')
  expect(task).toContain('no reviewer field')
  expect(task).toContain('outgoing `Completion` relation')
  expect(task).not.toContain('reviewer: { _tag: Role')
  const onboarding = readFileSync(join(ROOT, 'guides/onboarding/draft.md'), 'utf8')
  expect(onboarding).toContain('icon: https://example.com/icons/host.svg')
  expect(onboarding).toContain('_tag: Present')
  expect(onboarding).toContain('subscription: subscription:local')
  expect(onboarding).toContain('relations:')
  const staffing = readFileSync(join(ROOT, 'guides/staffing.md'), 'utf8')
  expect(staffing).toContain('{ _tag: None }')
  expect(staffing).toContain('{ _tag: Present, count, model, roles }')
  expect(staffing).toContain('subscription: subscription:local')
  const roles = readFileSync(join(ROOT, 'guides/roles.md'), 'utf8')
  expect(roles).toContain('icon:')
  for (const file of ['guides/task.md', 'guides/split.md', 'guides/cli.md', 'guides/relay.md'])
    expect(readFileSync(join(ROOT, file), 'utf8'), file).toContain('stage:')
})

test('the shipped usage guides state the read-only view and the named owner report', () => {
  for (const file of ['guides/staffing.md', 'guides/live-work.md']) {
    const text = readFileSync(join(ROOT, file), 'utf8')
    expect(text, file).toContain('work usage --model')
    expect(text, file).toContain('work usage <session> --tokens=N')
    expect(text, file).toContain('never ends or stops the session')
    expect(text, file).not.toContain('usage --model --tokens')
    expect(text, file).not.toContain('ends that session')
    expect(text, file).not.toContain('ends the current session')
  }
})

test('work guide prints the atlas, a topic exactly, a folder, and the atlas for an unknown topic', () => {
  const dir = project()
  try {
    const atlas = run(['guide'], dir)
    expect(atlas.code).toBe(0)
    expect(atlas.out).toContain('Aristoteles guides')
    expect(atlas.out).toContain('introduction —')
    expect(atlas.out).toContain('troubleshooting —')
    expect(run(['guide', 'nope'], dir).out).toBe(atlas.out)
    const task = run(['guide', 'task'], dir)
    expect(task.code).toBe(0)
    expect(task.out.trimEnd()).toBe(readFileSync(join(ROOT, 'guides/task.md'), 'utf8').trimEnd())
    const onboarding = run(['guide', 'onboarding'], dir)
    expect(onboarding.out).toContain('# Assess a project')
    expect(onboarding.out).toContain('# Draft and open a project')
    expect(onboarding.out).toContain('# Handoff from an existing app harness')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('work <command> prints its short guide with its output, and --noguide prints none', () => {
  const dir = project()
  try {
    const opening = {
      owner: { _tag: 'Human' },
      roles: [
        { _tag: 'Host', key: 'role:host', name: 'Host', icon: 'https://example.test/icons/host.svg', responsibility: { number: 1, acceptedIn: 1,
          value: { summary: { lead: 'Send work', points: ['Send work'] }, introduction: 'Read the project.', duties: ['Send a task.'] } } },
        { _tag: 'Pipeline', key: 'role:pipeline', name: 'Pipeline', icon: 'https://example.test/icons/pipeline.svg', responsibility: { number: 1, acceptedIn: 1,
          value: { summary: { lead: 'Review raised work', points: ['Review raised work'] }, introduction: 'Read the evidence.', duties: ['Record the cause.'] } } },
      ],
      staff: { _tag: 'Staff', key: 'staff:host', name: 'Host staff', roles: ['role:host'],
        subagents: { _tag: 'Present', count: 2, model: 'test-model', roles: ['role:host'] },
        model: 'test-model', launch: 'sleep 1', why: 'The host runs the project.', subscription: 'subscription:local' },
      subscription: { key: 'subscription:local', provider: 'local', account: 'test', plan: 'fixed', usageWindow: 300,
        sessions: { _tag: 'Unlimited' }, estimate: { _tag: 'NoEstimate' } },
    }
    writeFileSync(join(dir, 'project.yaml'), Bun.YAML.stringify(opening))
    for (const [args, topic] of [
      [['help'], 'cli'],
      [['onboard', 'rules'], 'review'],
      [['onboard', 'check', '--file=project.yaml'], 'onboarding'],
      [['skill', 'install'], 'introduction'],
    ]) {
      const withGuide = run(args, dir)
      expect(withGuide.code, args.join(' ')).toBe(0)
      expect(withGuide.out, args.join(' ')).toContain(`[guide ${topic}]`)
      expect(withGuide.out, args.join(' ')).not.toContain('# ' + topic)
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
      expect(printed.out, args.join(' ')).toContain('[guide cli]')
      expect(printed.out, args.join(' ')).not.toContain('[guide onboarding]')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('an interposed --on value leaves the command and its guide intact', async () => {
  const dir = project()
  let other
  const ready = (db) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(db)
    const added = yield* create(journal)
    return (yield* activateTasks(journal, added.state)).read
  })))
  try {
    const guided = join(dir, '.work', 'guided')
    const read = await ready(guided)
    const started = run(['project', '--on', String(read), 'start', '--project=guided'], dir, { tty: true, env: { } })
    expect(started.code).toBe(0)
    expect(started.out).toContain('Committed event')
    expect(started.out).toContain('[guide live-work]')
    // A separate repository folder: this test is about the guide, not shared guidance.
    other = project()
    const silentDb = join(other, '.work', 'silent')
    const silentRead = await ready(silentDb)
    const silent = run(['project', '--on', String(silentRead), 'start', '--noguide', '--project=silent'], other,
      { tty: true, env: { } })
    expect(silent.code).toBe(0)
    expect(silent.out).toContain('Committed event')
    expect(silent.out).not.toContain('[guide')
  } finally { rmSync(dir, { recursive: true, force: true }); if (other) rmSync(other, { recursive: true, force: true }) }
}, 20_000)
