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
  expect(reference).toContain('input: WorkResult')
  for (const field of ['attempt', 'answer', 'files', 'found', 'state']) expect(reference).toContain(field)
  expect(reference).not.toContain(' summary')
  for (const field of ['why', 'reviewFit', 'parts']) expect(textOf(['split'])).toContain(field)
  for (const field of ['name', 'summary', 'brief', 'stage', 'direction', 'labels', 'artifact', 'run', 'partition'])
    expect(textOf(['send'])).toContain(field)
  expect(textOf(['onboard', 'open'])).toContain('input: opening')
  for (const field of ['owner', 'roles', 'staff', 'subscription']) expect(textOf(['onboard', 'open'])).toContain(field)
  expect(textOf(['review'])).toContain('input: facts')
  expect(textOf(['review'])).toContain('input: members [ { task, facts } ]')
})

// Walk the Effect Schema AST behind a command's input fields: the generated help must print
// every field, every union arm, and every meaning carried by a Schema description annotation.
const astFacts = (schema) => {
  const fields = new Set()
  const descriptions = new Set()
  const arms = new Set()
  const visit = (ast) => {
    if (ast === null || typeof ast !== 'object') return
    if (typeof ast.annotations?.description === 'string') descriptions.add(ast.annotations.description)
    if (ast._tag === 'Objects' && Array.isArray(ast.propertySignatures)) {
      for (const property of ast.propertySignatures) {
        if (property.name !== '_tag') fields.add(String(property.name))
        visit(property.type)
      }
    }
    if (Array.isArray(ast.types)) {
      const tagged = ast.types.flatMap((member) => {
        const tag = member?._tag === 'Objects'
          ? member.propertySignatures?.find((property) => property.name === '_tag')?.type
          : undefined
        return tag?._tag === 'Literal' && typeof tag.literal === 'string' ? [tag.literal] : []
      })
      if (tagged.length === ast.types.length) for (const arm of tagged) arms.add(arm)
      for (const member of ast.types) visit(member)
    }
    if (Array.isArray(ast.members)) for (const member of ast.members) visit(member)
    if (ast.typeParameters !== undefined) visit(ast.typeParameters)
    if (ast.rest !== undefined) visit(ast.rest)
  }
  visit(schema?.ast)
  return { fields, descriptions, arms }
}

test('every command with input prints its generated full input type, and top-level help keeps the one-line list', () => {
  const topRun = run(['help'], ROOT)
  expect(topRun.code, topRun.err).toBe(0)
  const top = topRun.out
  for (const command of COMMANDS) {
    const label = command.path.join(' ')
    expect(top, label).toContain(command.usage)
    expect(top, label).toContain(command.summary)
    if (command.input.length === 0) continue
    const help = run(['help', ...command.path], ROOT)
    expect(help.code, label + ' help: ' + help.err).toBe(0)
    const text = help.out
    for (const input of command.input) {
      expect(text, label).toContain(`input: ${input.name}`)
      const generated = { fields: new Set(), descriptions: new Set(), arms: new Set() }
      for (const [name, schema] of Object.entries(input.fields ?? {})) {
        generated.fields.add(name)
        const facts = astFacts(schema)
        for (const field of facts.fields) generated.fields.add(field)
        for (const description of facts.descriptions) generated.descriptions.add(description)
        for (const arm of facts.arms) generated.arms.add(arm)
      }
      for (const field of generated.fields) expect(text, label + ' input ' + input.name).toContain(field)
      for (const arm of generated.arms) expect(text, label + ' arm of ' + input.name).toContain(arm)
      for (const description of generated.descriptions)
        expect(text, label + ' meaning for ' + input.name).toContain(description)
      // The top-level list stays one line per command: no generated meanings or arms are expanded.
      for (const description of generated.descriptions) expect(top, label).not.toContain(description)
    }
  }
}, 60_000)

test('the shipped topics state the current evidence rule', () => {
  const review = readFileSync(join(ROOT, 'guides/review.md'), 'utf8')
  const task = readFileSync(join(ROOT, 'guides/task.md'), 'utf8')
  expect(review).toContain('A result needs no files.')
  expect(review).not.toContain('needs that file in the result')
  expect(review).not.toContain('quotes a reported file image')
  expect(review).toContain('Task evidence is `{ source, observed }`')
  expect(review).toContain('never a part')
  expect(task).toContain('Omit `files` (or leave it empty) when no file image is part of the result')
  expect(task).toContain('Evidence is')
  expect(task).toContain('{ source, observed }')
  expect(readFileSync(join(ROOT, 'guides/live-work.md'), 'utf8')).toContain('Every Command criterion is re-observed for each')
  expect(task).not.toContain('so report the file it is checked in')
})

test('the shipped topics describe labels, artifacts, runs and the opening role record', () => {
  const task = readFileSync(join(ROOT, 'guides/task.md'), 'utf8')
  expect(task).toContain('## Labels and artifacts')
  expect(task).toContain('labels: []')
  expect(task).toContain('artifact: { _tag: None }')
  expect(task).toContain('run: { _tag: None }')
  expect(task).toContain('answer:')
  expect(task).not.toMatch(/^facts:/mu)
  expect(task).toContain('## Run settings and budgets')
  expect(task).toContain('Availability')
  const split = readFileSync(join(ROOT, 'guides/split.md'), 'utf8')
  expect(split).not.toMatch(/^facts:/mu)
  expect(split).toContain('labels:')
  expect(split).toContain('artifact:')
  expect(split).toContain('run:')
  const onboarding = readFileSync(join(ROOT, 'guides/onboarding/draft.md'), 'utf8')
  expect(onboarding).toContain('roles:\n  host:')
  expect(onboarding).toContain('  pipeline:')
  expect(onboarding).toContain('  work:')
  expect(onboarding).toContain('without `_tag`')
  expect(onboarding).not.toContain('_tag: Host')
  expect(onboarding).not.toContain('provider:')
  const staffing = readFileSync(join(ROOT, 'guides/staffing.md'), 'utf8')
  expect(staffing).toContain('<plan> · <account>')
  expect(staffing).not.toContain('provider:')
  const starter = readFileSync(join(ROOT, 'guides/how-it-works.md'), 'utf8')
  expect(starter).toContain('artifact: None | Named')
  expect(starter).toContain('run: None | Run')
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
      roles: {
        host: { key: 'role:host', name: 'Host', icon: 'https://example.test/icons/host.svg', responsibility: { number: 1, acceptedIn: 1,
          value: { summary: { lead: 'Send work', points: ['Send work'] }, introduction: 'Read the project.', duties: ['Send a task.'] } } },
        pipeline: { key: 'role:pipeline', name: 'Pipeline', icon: 'https://example.test/icons/pipeline.svg', responsibility: { number: 1, acceptedIn: 1,
          value: { summary: { lead: 'Review raised work', points: ['Review raised work'] }, introduction: 'Read the evidence.', duties: ['Record the cause.'] } } },
        work: [],
      },
      staff: { _tag: 'Staff', key: 'staff:host', name: 'Host staff', roles: ['role:host'],
        subagents: { _tag: 'Present', count: 2, model: 'test-model', roles: ['role:host'] },
        model: 'test-model', launch: 'sleep 1', why: 'The host runs the project.', subscription: 'subscription:local' },
      subscription: { key: 'subscription:local', account: 'test', plan: 'fixed', usageWindow: 300,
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
