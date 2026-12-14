// A run names its previous run in Task.run. Its change set names one entry per item by
// labels: a changed item gets a fresh key even when its labels match the basis item, recording
// its state (Revision or Snapshot) with the Done result; an unchanged item keeps the basis
// item's key and is carried with no task or tokens. The parent review collects both. The
// shipped send/split commands and the page are the surface under test.
import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../core/actions/project.ts'
import { recordTaskCommands, sendTask } from '../core/actions/task.ts'
import { readOpenProject, startChild } from '../core/actions/staff-session.ts'
import { Direction, TaskKey, parentOf } from '../core/schema/project.ts'
import { startProjectServer } from '../adapters/web/project-server.ts'
import { create, host, open, ownerInput, pipeline, session, staffInput, startFixtureSession, withJournal } from '../src/store/project.probe.ts'
import { activateTasks, draftFor, reviewAs } from '../src/store/task.probe.ts'
import { startWork } from '../src/store/project-activation.probe.ts'
import { direction } from '../src/store/proposal.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const bin = resolve(import.meta.dir, '../bin/work.js')

const runDirection = Schema.decodeUnknownSync(Direction)({
  ...direction,
  name: 'Refresh the deliverable',
  summary: { lead: 'Refresh each item and report it.', points: ['Each item names the evidence it carries.'] },
  brief: 'Work the item the change set names.',
  standards: [],
  labels: ['Item', 'mode'],
  stages: [
    { ...direction.stages[0], name: 'Change set', role: host.key, brief: 'Compute the change set and report each item.' },
    { ...direction.stages[0], name: 'Work', role: host.key, brief: 'Do the changed item.' },
    { ...direction.stages[0], name: 'Review', role: pipeline.key, brief: 'Review each item result.' },
  ],
  relations: [
    { name: 'Hand off', from: 'Change set', to: 'Work', kind: 'Delegation',
      summary: { lead: 'Hand each changed item to the work stage.', points: ['One item per part.'] },
      handsOver: 'Hand over the changed items.', expectsBack: 'Report each item result.' },
    { name: 'Review change set', from: 'Change set', to: 'Review', kind: 'Completion',
      summary: { lead: 'Review the change set before work.', points: ['Confirm the item list.'] },
      handsOver: 'Hand over the change set.', expectsBack: 'Report the review.' },
    { name: 'Review work', from: 'Work', to: 'Review', kind: 'Completion',
      summary: { lead: 'Review each item result.', points: ['Confirm the result against the direction.'] },
      handsOver: 'Hand over the item result.', expectsBack: 'Report the review.' },
    { name: 'Review completion', from: 'Review', to: 'Change set', kind: 'Completion',
      summary: { lead: 'Return the review to the change set.', points: ['Start the next change set from the review.'] },
      handsOver: 'Hand the review back to the change set.', expectsBack: 'Report the refreshed items.' },
  ],
})

const itemLabels = (item) => [{ name: 'Item', value: item }]
const itemPart = (task, item, name = 'Item ' + item) => ({
  task, name, summary: { lead: 'Do ' + item + '.', points: ['Do ' + item + '.'] }, brief: 'Do ' + item + '.', stage: 'Work',
  order: { _tag: 'Independent' }, why: 'One item.',
  reviewer: 'role:pipeline',
  labels: itemLabels(item), artifact: { _tag: 'None' },
})
const runSettings = (basis) => ({
  _tag: 'Run', basis: { _tag: 'Previous', task: basis },
  budget: { tokens: { _tag: 'Limited', max: 100000 }, minutes: { _tag: 'Limited', max: 1440 } },
  concurrency: 4,
})

const basisRun = TaskKey.make('task:basis-run')
const basisA = TaskKey.make('task:basis-a')
const basisB = TaskKey.make('task:basis-b')
const basisC = TaskKey.make('task:basis-c')
const changeRun = TaskKey.make('task:change-run')
const changeA = TaskKey.make('task:change-a')
const refusalRun = TaskKey.make('task:refusal-run')
const noBasisRun = TaskKey.make('task:no-basis-run')
const missingBasisRun = TaskKey.make('task:missing-basis-run')
const oldBasisRun = TaskKey.make('task:old-basis-run')
const chainRun = TaskKey.make('task:chain-run')
const chainA = TaskKey.make('task:chain-a')
const chainB = TaskKey.make('task:chain-b')

const cli = (args, dir, path) => {
  const result = Bun.spawnSync([process.execPath, bin, ...args], {
    cwd: dir, env: { ...process.env, WORK_DIR: dir}, timeout: 60_000,
  })
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}
const put = (dir, name, value) => writeFileSync(join(dir, name), Bun.YAML.stringify(value))
const partition = (parts, why = 'The change set names each item once.') => ({
  why, reviewFit: 'One review reads the changed and carried items together.', parts,
})
const active = (journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const started = (yield* startWork(journal, yield* activateTasks(journal, opened.state, runDirection))).state
  return (yield* startFixtureSession(journal, started)).state
})
const workPart = (journal, project, key, item, state = { _tag: 'Revision', ref: 'v-' + item }) => Effect.gen(function* () {
  const started = (yield* staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })).state
  const running = started.tasks.get(key)?.phase
  if (running?._tag !== 'Working') throw new Error('Expected the part to run')
  const reported = (yield* staffInput(journal, {
    line: 'Task', key, read: started.read, move: 'next',
    input: {
      attempt: Number(running.attempt.number), answer: 'Finished ' + item, state,
      files: [{ path: 'artifact-' + item, image: { _tag: 'Present', contents: item }, changed: [{ first: 1, last: 1 }] }],
    },
  })).state
  const ready = (yield* recordTaskCommands(journal, key, reported.read, [])).state
  const assigned = (yield* startChild(journal, ready, key, session, 'Review')).state
  return (yield* submit(journal, {
    line: 'Task', key, read: assigned.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned, { line: 'Task', key })) }))).state
})
const dropPart = (journal, project, key) => Effect.map(staffInput(journal, {
  line: 'Task', key, read: project.read, move: 'drop',
  input: { why: 'This item is out of the basis.', found: { _tag: 'None' } },
}), ({ state }) => state)

const directionCriterion = { _tag: 'Direction', name: runDirection.name, brief: runDirection.brief }
const quote = (item) => ({
  source: { _tag: 'None' },
  observed: { _tag: 'Quote', file: 'artifact-' + item, lines: { first: 1, last: 1 }, text: item },
})
const parentFacts = (item) => ({
  outcomes: [{ _tag: 'Holds', criterion: directionCriterion, evidence: quote(item) }],
  findings: [],
})
const finishParent = (journal, project, key, item) => Effect.gen(function* () {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Waiting')
    throw new Error('Expected the parent to collect its parts')
  const assigned = (yield* startChild(journal, project, key, session, 'Review')).state
  return (yield* submit(journal, {
    line: 'Task', key, read: assigned.read, move: 'review', input: { facts: parentFacts(item) },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned, { line: 'Task', key })) }))).state
})
const sendBasis = (dir, project, path) => {
  const draft = draftFor(project, basisRun)
  put(dir, 'basis.yaml', {
    ...draft, name: 'Basis run', summary: { lead: 'Build the basis item results.', points: ['Build the basis item results.'] }, brief: 'Build the basis item results.',
    labels: [{ name: 'mode', value: 'incremental' }],
    partition: partition([
      itemPart(basisA, 'A'),
      itemPart(basisB, 'B'),
      itemPart(basisC, 'C'),
    ]),
  })
  const sent = cli(['send', '--on=' + project.read, '--file=basis.yaml'], dir, path)
  expect(sent.code, sent.err).toBe(0)
}
const sendRun = (dir, project, path, key, name, basis, parts) => {
  const draft = draftFor(project, key)
  put(dir, 'run.yaml', {
    ...draft, name, summary: { lead: 'Refresh the changed items.', points: ['Refresh the changed items.'] }, brief: 'Refresh the changed items.',
    labels: [{ name: 'mode', value: 'incremental' }],
    run: runSettings(basis),
    partition: partition(parts),
  })
  const sent = cli(['send', '--on=' + project.read, '--file=run.yaml'], dir, path)
  expect(sent.code, sent.err).toBe(0)
}
const sendBrief = (journal, project, key, name, basis) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, key)
  return (yield* sendTask(journal, draftKey, project.read, {
    ...draft, name, summary: { lead: 'Refresh the changed items.', points: ['Refresh the changed items.'] }, brief: 'Refresh the changed items.',
    labels: [{ name: 'mode', value: 'incremental' }],
    run: runSettings(basis),
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session }) }))).state
})

// The basis run finishes with A and B Done and C dropped, so a carried C has no Done result.
const basisDone = (dir, path, journal) => Effect.gen(function* () {
  let project = yield* active(journal)
  sendBasis(dir, project, path)
  project = yield* readOpenProject(journal)
  project = yield* dropPart(journal, project, basisC)
  project = yield* workPart(journal, project, basisA, 'A', { _tag: 'Revision', ref: 'basis-A' })
  project = yield* workPart(journal, project, basisB, 'B', { _tag: 'Snapshot', evidence: quote('B') })
  project = yield* finishParent(journal, project, basisRun, 'B')
  return project
})

const openPage = (dir, path, project) => Effect.gen(function* () {
  const server = yield* Effect.promise(() => startProjectServer(dir, 'test', {}, 0))
  const browser = yield* Effect.promise(() => openProjectPage(server.url.href))
  yield* Effect.promise(() => browser.read(Number(project.read)))
  return { server, browser }
})

const gitOwner = (dir) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}

test('a change set generates one part and carries the unchanged basis result to the page', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    gitOwner(dir)
    const journal = yield* open(path)
    let project = yield* basisDone(dir, path, journal)

    const basisBChangedIn = project.tasks.get(basisB)?.changedIn
    sendRun(dir, project, path, changeRun, 'Run two', basisRun, [itemPart(changeA, 'A', 'Item A again')])
    project = yield* readOpenProject(journal)
    const sentRead = project.read
    put(dir, 'change.yaml', partition([
      itemPart(changeA, 'A', 'Item A again'),
      itemPart(basisB, 'B'),
    ]))
    const split = cli(['split', changeRun, '--on=' + sentRead, '--file=change.yaml'], dir, path)
    expect(split.code, split.err).toBe(0)
    project = yield* readOpenProject(journal)
    const parent = project.tasks.get(changeRun)
    expect(parent?.phase._tag).toBe('Split')
    expect(parent?.work._tag).toBe('Parent')
    if (parent?.work._tag !== 'Parent') throw new Error('Expected the run to split')
    expect(parent.work.partition.parts.map(({ task }) => task)).toEqual([changeA])
    expect(parent.work.previous).toContain(basisB)
    expect(parentOf(project, basisB)?.key).toBe(basisRun)
    expect(project.tasks.has(changeA)).toBe(true)
    expect(project.tasks.get(basisB)?.changedIn).toBe(basisBChangedIn)

    // The changed part reaches Done; the parent then collects it with the carried B result.
    project = yield* workPart(journal, project, changeA, 'A2', { _tag: 'Revision', ref: 'A2' })
    // A Break cannot return a carried basis item: it already passed its own review.
    const assigned = (yield* startChild(journal, project, changeRun, session, 'Review')).state
    const reviewAuthority = { actor: Effect.succeed(reviewAs(assigned, { line: 'Task', key: changeRun })) }
    const carriedBreak = yield* Effect.result(submit(journal, {
      line: 'Task', key: changeRun, read: assigned.read, move: 'review',
      input: { facts: { outcomes: [{ _tag: 'Breaks', criterion: directionCriterion, evidence: quote('B') }], findings: [] } },
    }).pipe(Effect.provideService(Authority, reviewAuthority)))
    expect(Result.isFailure(carriedBreak)).toBe(true)
    if (Result.isFailure(carriedBreak))
      expect(String(carriedBreak.failure.why)).toContain('A carried basis result keeps its own review')
    project = (yield* submit(journal, {
      line: 'Task', key: changeRun, read: assigned.read, move: 'review', input: { facts: parentFacts('B') },
    }).pipe(Effect.provideService(Authority, reviewAuthority))).state
    const done = project.tasks.get(changeRun)
    expect(done?.phase._tag).toBe('Done')
    if (done?.phase._tag !== 'Done' || done.phase.result._tag !== 'CollectedResults')
      throw new Error('Expected the run to collect both results')
    expect(done.phase.result.results.map(({ task }) => task)).toEqual([changeA, basisB])

    const page = yield* openPage(dir, path, project)
    try {
      const card = page.browser.page.getByRole('article', { name: 'Run two', exact: true })
      yield* Effect.promise(() => card.getByText('Done', { exact: true }).waitFor())
      yield* Effect.promise(() => card.locator('.task-open').click())
      const current = card.getByRole('region', { name: 'Current partition' })
      yield* Effect.promise(() => current.getByText('Item A again', { exact: false }).waitFor())
      const currentText = yield* Effect.promise(() => current.innerText())
      expect(currentText).not.toContain(String(basisB))
      expect(currentText).toContain('mode=incremental')
      expect(currentText).toContain('Item=A')
      const carried = card.getByRole('region', { name: 'Carried results' })
      yield* Effect.promise(() => carried.getByText(String(basisB), { exact: false }).waitFor())
      expect(yield* Effect.promise(() => carried.innerText())).toContain('Item B')
      expect(yield* Effect.promise(() => carried.innerText())).toContain('Snapshot')
      const collected = card.getByRole('region', { name: 'Collected results' })
      const text = yield* Effect.promise(() => collected.textContent())
      expect(text).toContain(String(changeA))
      expect(text).toContain(String(basisB))
      expect(text).toContain('Item state · Revision A2')
      expect(text).toContain('Item state · Snapshot')
    } finally {
      yield* Effect.promise(() => page.browser.close())
      page.server.stop()
    }
  })))), 120_000)

test('a carried item chains through runs and a re-split drops its old carry', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    gitOwner(dir)
    const journal = yield* open(path)
    let project = yield* basisDone(dir, path, journal)

    // Run two carries B from the basis run.
    sendRun(dir, project, path, changeRun, 'Run two', basisRun, [itemPart(changeA, 'A')])
    project = yield* readOpenProject(journal)
    put(dir, 'chain-one.yaml', partition([
      itemPart(changeA, 'A'),
      itemPart(basisB, 'B'),
    ]))
    const first = cli(['split', changeRun, '--on=' + project.read, '--file=chain-one.yaml'], dir, path)
    expect(first.code, first.err).toBe(0)
    project = yield* readOpenProject(journal)
    project = yield* workPart(journal, project, changeA, 'A2')
    project = yield* finishParent(journal, project, changeRun, 'B')

    // Run three names run two: B lives in run two's Done collection, not its partition.
    sendRun(dir, project, path, chainRun, 'Run three', changeRun, [itemPart(chainA, 'A')])
    project = yield* readOpenProject(journal)
    put(dir, 'chain-two.yaml', partition([
      itemPart(chainA, 'A'),
      itemPart(basisB, 'B'),
    ]))
    const chained = cli(['split', chainRun, '--on=' + project.read, '--file=chain-two.yaml'], dir, path)
    expect(chained.code, chained.err).toBe(0)
    project = yield* readOpenProject(journal)
    let chain = project.tasks.get(chainRun)
    if (chain?.work._tag !== 'Parent') throw new Error('Expected the chained run to split')
    expect(chain.work.previous).toContain(basisB)

    // Re-split B as changed work under a fresh key: the old carry must not be collected twice.
    put(dir, 'chain-resplit.yaml', partition([
      itemPart(chainA, 'A'),
      itemPart(chainB, 'B'),
    ]))
    const resplit = cli(['split', chainRun, '--on=' + project.read, '--file=chain-resplit.yaml'], dir, path)
    expect(resplit.code, resplit.err).toBe(0)
    project = yield* readOpenProject(journal)
    chain = project.tasks.get(chainRun)
    if (chain?.work._tag !== 'Parent') throw new Error('Expected the run to re-split')
    expect(chain.work.previous).not.toContain(basisB)

    project = yield* workPart(journal, project, chainA, 'A3')
    project = yield* workPart(journal, project, chainB, 'B2')
    project = yield* finishParent(journal, project, chainRun, 'B2')
    const done = project.tasks.get(chainRun)
    if (done?.phase._tag !== 'Done' || done.phase.result._tag !== 'CollectedResults')
      throw new Error('Expected the re-split run to collect')
    expect(done.phase.result.results.map(({ task }) => task)).toEqual([chainA, chainB])
  })))), 180_000)

test('an empty change set carries every item and collects at once', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    gitOwner(dir)
    const journal = yield* open(path)
    let project = yield* basisDone(dir, path, journal)
    const emptyRun = TaskKey.make('task:empty-run')
    const chainRun = TaskKey.make('task:chain-run')
    const before = project.tasks.size

    project = yield* sendBrief(journal, project, emptyRun, 'Empty run', basisRun)
    put(dir, 'empty.yaml', partition([itemPart(basisA, 'A'), itemPart(basisB, 'B')]))
    const empty = cli(['split', emptyRun, '--on=' + project.read, '--file=empty.yaml'], dir, path)
    expect(empty.code, empty.err).toBe(0)
    project = yield* readOpenProject(journal)
    const run = project.tasks.get(emptyRun)
    expect(run?.work._tag).toBe('Parent')
    if (run?.work._tag !== 'Parent') throw new Error('Expected the empty run to be a parent')
    expect(run.work.partition.parts).toEqual([])
    expect(run.work.previous).toEqual([basisA, basisB])
    expect(run.phase._tag).toBe('Reviewing')
    if (run.phase._tag !== 'Reviewing' || run.phase.result._tag !== 'CollectedResults')
      throw new Error('Expected the empty run to collect at once')
    expect(run.phase.result.results.map(({ task }) => task)).toEqual([basisA, basisB])
    expect(project.tasks.size).toBe(before + 1)

    project = yield* finishParent(journal, project, emptyRun, 'B')
    expect(project.tasks.get(emptyRun)?.phase._tag).toBe('Done')

    // A later run uses the all-carried Done run as its basis: its items live in the results.
    project = yield* sendBrief(journal, project, chainRun, 'Chained run', emptyRun)
    put(dir, 'chain-empty.yaml', partition([itemPart(chainA, 'A'), itemPart(basisB, 'B')]))
    const chained = cli(['split', chainRun, '--on=' + project.read, '--file=chain-empty.yaml'], dir, path)
    expect(chained.code, chained.err).toBe(0)
    project = yield* readOpenProject(journal)
    const chain = project.tasks.get(chainRun)
    if (chain?.work._tag !== 'Parent') throw new Error('Expected the chained run to split')
    expect(chain.work.previous).toContain(basisB)
  })))), 180_000)

test('a missing, old, duplicated, carried-and-changed and non-Done change set is refused', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    gitOwner(dir)
    const journal = yield* open(path)
    let project = yield* basisDone(dir, path, journal)
    project = yield* sendBrief(journal, project, refusalRun, 'Run three', basisRun)
    const at = project.read

    // A duplicated item: the same item labels under two fresh keys.
    put(dir, 'duplicate.yaml', partition([
      itemPart(TaskKey.make('task:duplicate-one'), 'A'),
      itemPart(TaskKey.make('task:duplicate-two'), 'A'),
    ]))
    const duplicate = cli(['split', refusalRun, '--on=' + at, '--file=duplicate.yaml'], dir, path)
    expect(duplicate.code).toBe(1)
    expect(duplicate.err).toContain('duplicate item')

    // One item both carried and changed: the basis key and a fresh key name Item=B.
    put(dir, 'both.yaml', partition([
      itemPart(basisB, 'B'),
      itemPart(TaskKey.make('task:new-b'), 'B'),
    ]))
    const both = cli(['split', refusalRun, '--on=' + at, '--file=both.yaml'], dir, path)
    expect(both.code).toBe(1)
    expect(both.err).toContain('both carried and changed')

    // C was dropped in the basis run, so it has no Done result to carry.
    put(dir, 'not-done.yaml', partition([
      itemPart(TaskKey.make('task:changed-a2'), 'A'),
      itemPart(basisC, 'C'),
    ]))
    const notDone = cli(['split', refusalRun, '--on=' + at, '--file=not-done.yaml'], dir, path)
    expect(notDone.code).toBe(1)
    expect(notDone.err).toContain('carried item needs its basis result Done')

    // A root run with no basis fact cannot carry an item key at all.
    const noBasis = draftFor(project, noBasisRun)
    put(dir, 'no-basis.yaml', {
      ...noBasis, name: 'No basis', summary: { lead: 'Carry without a source.', points: ['Carry without a source.'] }, brief: 'Carry without a source.',
      labels: [{ name: 'mode', value: 'incremental' }],
      partition: partition([itemPart(basisB, 'B')]),
    })
    const missingCarry = cli(['send', '--on=' + at, '--file=no-basis.yaml'], dir, path)
    expect(missingCarry.code).toBe(1)
    expect(missingCarry.err).toContain('A carried item needs a basis run')

    // A basis fact that names nothing is missing; one that names a dropped item is old.
    const missing = draftFor(project, missingBasisRun)
    put(dir, 'missing-basis.yaml', {
      ...missing, name: 'Missing basis', summary: { lead: 'Use a gone run.', points: ['Use a gone run.'] }, brief: 'Use a gone run.',
      labels: [{ name: 'mode', value: 'incremental' }],
      run: runSettings('task:gone'),
      partition: partition([itemPart(TaskKey.make('task:missing-run-item'), 'A')]),
    })
    const missingBasis = cli(['send', '--on=' + at, '--file=missing-basis.yaml'], dir, path)
    expect(missingBasis.code).toBe(1)
    expect(missingBasis.err).toContain('A run needs a current Done basis run')

    const old = draftFor(project, oldBasisRun)
    put(dir, 'old-basis.yaml', {
      ...old, name: 'Old basis', summary: { lead: 'Use a dropped run.', points: ['Use a dropped run.'] }, brief: 'Use a dropped run.',
      labels: [{ name: 'mode', value: 'incremental' }],
      run: runSettings(basisC),
      partition: partition([itemPart(TaskKey.make('task:old-run-item'), 'A')]),
    })
    const oldBasis = cli(['send', '--on=' + at, '--file=old-basis.yaml'], dir, path)
    expect(oldBasis.code).toBe(1)
    expect(oldBasis.err).toContain('The basis run is not Done')

    // Every refusal left the run Sent with no part opened.
    const after = yield* readOpenProject(journal)
    expect(after.read).toBe(project.read)
    expect(after.tasks.get(refusalRun)?.phase._tag).toBe('Sent')
    expect(after.tasks.get(refusalRun)?.work._tag).toBe('Leaf')
  })))), 120_000)
