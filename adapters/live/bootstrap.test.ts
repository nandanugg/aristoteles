import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { Address, LaunchText, Staff, StaffSessionKey, staffedIn } from '../../core/schema/project.ts'
import { guideText } from '../../guides/registry.ts'
import { create, open, staff as fixtureStaff, subscription, staffInput, startSession, withJournal } from '../../src/store/project.probe.ts'
import { acceptStaffing } from '../../src/store/proposal.probe.ts'
import { initialStaffing, maker } from '../../src/store/staff-session.probe.ts'
import { activateTasks, begin, boundHost, commandOutcomes, promptDirection, resultInput, send, taskKey } from '../../src/store/task.probe.ts'
import { LaunchNonce } from '../../core/services/project.ts'
import { liveProjectBootstrap } from './activation.ts'
import { briefedProjectBootstrap, observeBootstrap, paneObserved, spawnProjectBootstrap, stopBootstrap } from './bootstrap.ts'
import { launchOpening } from './markers.ts'
import { projectRuns } from './project-runs.ts'
import { withStaffBrief } from '../words/project.ts'

// A private server is destroyed with its last pane, so a probe that lands during the
// teardown must read the session as gone. The fake owns the exact tmux replies that race
// reports; a real one cannot reproduce the timing on demand.
const key = '9'.repeat(32)
const withFakeTmux = <A>(run: (dir: string, reply: (text: string) => void) => A): A => {
  const root = mkdtempSync(join(tmpdir(), 'bootstrap-observe-'))
  const bin = join(root, 'bin')
  const state = join(root, 'stopped')
  const paneState = join(root, 'pane-stopped')
  const reply = join(root, 'reply')
  mkdirSync(bin)
  writeFileSync(join(bin, 'tmux'), `#!/bin/sh
case " $* " in
  *" list-panes "*) if [ -e '${state}' ]; then cat '${reply}' >&2; exit 1; fi; printf '0\\n'; exit 0;;
  *" display-message "*) if [ -e '${paneState}' ]; then cat '${reply}' >&2; exit 1; fi; printf '0\\n'; exit 0;;
  *" kill-session "*) : > '${state}'; exit 0;;
esac
exit 0
`, { mode: 0o700 })
  const previous = process.env.PATH
  process.env.PATH = bin + ':' + (previous ?? '')
  try {
    return run(root, (text) => writeFileSync(reply, text + '\n'))
  } finally {
    process.env.PATH = previous
    rmSync(root, { recursive: true, force: true })
  }
}

test('a stop confirms a pane whose server exits before the next probe', () => {
  for (const message of ['server exited unexpectedly', 'no current target']) {
    withFakeTmux((dir, reply) => {
      reply(message)
      expect(observeBootstrap(dir, key)).toBe('live')
      stopBootstrap(dir, key)
      expect(observeBootstrap(dir, key)).toBe('ended')
    })
  }
})

test('a probe that cannot read the session is unknown, not ended', () => {
  withFakeTmux((dir, reply) => {
    reply('error connecting to the server (Permission denied)')
    expect(observeBootstrap(dir, key)).toBe('live')
    stopBootstrap(dir, key)
    expect(observeBootstrap(dir, key)).toBe('unknown')
  })
})

test('a pane that cannot be found reads ended; other pane probe failures stay unknown', () => {
  withFakeTmux((dir, reply) => {
    const previous = process.env.TMUX
    try {
      process.env.TMUX = 'fake'
      expect(paneObserved('%1')).toBe('live')
      writeFileSync(join(dir, 'pane-stopped'), '')
      reply("can't find pane: %1")
      expect(paneObserved('%1')).toBe('ended')
      reply('error connecting to the server (Permission denied)')
      expect(paneObserved('%1')).toBe('unknown')
      delete process.env.TMUX
      expect(paneObserved('%1')).toBe('unknown')
    } finally {
      if (previous === undefined) delete process.env.TMUX
      else process.env.TMUX = previous
    }
  })
})

const shellWord = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"

// Capture the command tmux is asked to start. The last argument is the shell command;
// writing it with `printf '%s'` preserves newlines inside the prompt.
const withCapturedTmux = async <A>(
  prefix: string, run: (capture: string) => Promise<A>,
): Promise<A> => {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const bin = join(root, 'bin')
  const capture = join(root, 'command')
  mkdirSync(bin)
  writeFileSync(join(bin, 'tmux'), `#!/bin/sh
case " $* " in
  *" new-session "*)
    last=
    for arg in "$@"; do last=$arg; done
    printf '%s' "$last" > ${shellWord(capture)}
    printf '%%1\\n'
    ;;
  *" list-panes "*) printf '0\\n' ;;
  *" capture-pane "*) printf 'ready\\n' ;;
  *" display-message "*) printf '0 bun\\n' ;;
esac
exit 0
`, { mode: 0o700 })
  const previous = process.env.PATH
  process.env.PATH = bin + ':' + (previous ?? '')
  try {
    return await run(capture)
  } finally {
    process.env.PATH = previous
    rmSync(root, { recursive: true, force: true })
  }
}

const launchMember = (brief: { readonly _tag: 'None' } | { readonly _tag: 'Present'; readonly text: string }): Staff => {
  const plan = initialStaffing()
  const otherKey = [...plan.staff.keys()][1]!
  const other = plan.staff.get(otherKey)!
  return Schema.decodeUnknownSync(Staff)({
    ...other, launch: LaunchText.make('/bin/sh {prompt}'), brief,
  })
}

test('the host bootstrap prompt carries a Present staff brief and leaves None unchanged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bootstrap-brief-'))
  try {
    const launch = 'a'.repeat(32)
    const project = pathToFileURL(dir)
    const base = [
      launchOpening('host'),
      guideText('pointer/LaunchAck', { launch }),
      guideText('pointer/LaunchWait'),
    ].join(' ')
    const text = 'Keep host replies short.'
    const present = Schema.decodeUnknownSync(Staff)({
      ...fixtureStaff, launch: LaunchText.make('/bin/sh {prompt}'), brief: { _tag: 'Present', text },
    })
    const none = Schema.decodeUnknownSync(Staff)({
      ...fixtureStaff, launch: LaunchText.make('/bin/sh {prompt}'), brief: { _tag: 'None' },
    })
    await withCapturedTmux('bootstrap-brief-tmux-', async (capture) => {
      spawnProjectBootstrap(dir, launch, 'nonce', present, project, withStaffBrief)
      expect(readFileSync(capture, 'utf8')).toBe(
        `/bin/sh ${shellWord(base + '\n\nCustom instruction: ' + text)}`)
      spawnProjectBootstrap(dir, launch, 'nonce', none, project, withStaffBrief)
      const noneCommand = readFileSync(capture, 'utf8')
      expect(noneCommand).toBe(`/bin/sh ${shellWord(base)}`)
      expect(noneCommand).not.toContain('Custom instruction')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the briefed bootstrap spawn carries a Present staff brief through the required formatter', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bootstrap-briefed-'))
  try {
    const launch = 'c'.repeat(32)
    const project = pathToFileURL(dir)
    const base = [
      launchOpening('host'),
      guideText('pointer/LaunchAck', { launch }),
      guideText('pointer/LaunchWait'),
    ].join(' ')
    const text = 'Keep the host instruction close.'
    const present = Schema.decodeUnknownSync(Staff)({
      ...fixtureStaff, launch: LaunchText.make('/bin/sh {prompt}'), brief: { _tag: 'Present', text },
    })
    await withCapturedTmux('bootstrap-briefed-tmux-', async (capture) => {
      const provider = briefedProjectBootstrap(dir, project, liveProjectBootstrap(dir), withStaffBrief)
      await Effect.runPromise(provider.spawn(
        StaffSessionKey.make('session:' + launch), LaunchNonce.make('0'.repeat(64)), present))
      expect(readFileSync(capture, 'utf8')).toBe(
        `/bin/sh ${shellWord(base + '\n\nCustom instruction: ' + text)}`)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const launchSessionPrompt = (
  brief: { readonly _tag: 'None' } | { readonly _tag: 'Present'; readonly text: string },
) => withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const dir = dirname(dirname(path))
  const journal = yield* open(path)
  const opened = yield* create(journal, [maker])
  const plan = initialStaffing()
  const [hostKey, otherKey] = [...plan.staff.keys()]
  if (hostKey === undefined || otherKey === undefined) throw new Error('Expected two fixture staff')
  const staffMap = new Map(plan.staff)
  staffMap.set(otherKey, launchMember(brief))
  const staffed = yield* acceptStaffing(journal, opened.state, { ...plan, staff: staffMap })
  yield* startSession(journal, staffed, {
    key: StaffSessionKey.make('session:' + 'd'.repeat(32)), staff: hostKey,
    address: { _tag: 'Pane', id: Address.Pane.make('%2') }, staffedIn: staffedIn(staffed),
  })
  const key = StaffSessionKey.make('session:' + 'e'.repeat(32))
  yield* projectRuns(dir, journal, {}, undefined, withStaffBrief).sessions.launch(otherKey, key, staffedIn(staffed))
  return key
}))))

test('the staff session start prompt carries a Present brief and leaves None unchanged', async () => {
  const text = 'Keep worker replies short.'
  await withCapturedTmux('session-brief-tmux-', async (capture) => {
    const presentKey = await launchSessionPrompt({ _tag: 'Present', text })
    const presentCommand = readFileSync(capture, 'utf8')
    const presentBase = guideText('pointer/SessionAck', { session: presentKey })
    expect(presentCommand).toBe(
      `/bin/sh ${shellWord(presentBase + '\n\nCustom instruction: ' + text)}`)
    const noneKey = await launchSessionPrompt({ _tag: 'None' })
    const noneCommand = readFileSync(capture, 'utf8')
    const noneBase = guideText('pointer/SessionAck', { session: noneKey })
    expect(noneCommand).toBe(`/bin/sh ${shellWord(noneBase)}`)
    expect(noneCommand).not.toContain('Custom instruction')
  })
})

const childLaunchPrompt = (
  brief: { readonly _tag: 'None' } | { readonly _tag: 'Present'; readonly text: string },
) => withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const dir = dirname(dirname(path))
  const journal = yield* open(path)
  const member = Schema.decodeUnknownSync(Staff)({
    ...fixtureStaff, launch: LaunchText.make('/bin/sh {prompt}'), brief,
  })
  const opened = yield* create(journal, [], member)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[member.key, member]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const started = yield* activateTasks(journal, staffed, promptDirection)
  const sent = yield* send(journal, started.read)
  const working = yield* begin(journal, sent.state.read)
  const reported = yield* staffInput(journal, resultInput(working.state.read, 7, 1))
  const ready = yield* commandOutcomes(journal, reported.state.read)
  yield* projectRuns(dir, journal, {}, undefined, withStaffBrief).sessions.child(
    boundHost, taskKey, 'Review', staffedIn(ready.state))
}))))

test('a fresh review child prompt carries the parent staff brief and leaves None unchanged', async () => {
  const text = 'Check one file at a time.'
  await withCapturedTmux('child-brief-tmux-', async (capture) => {
    await childLaunchPrompt({ _tag: 'Present', text })
    const presentCommand = readFileSync(capture, 'utf8')
    const reviewWait = guideText('pointer/ReviewWait')
    expect(presentCommand).toBe(
      `/bin/sh ${shellWord(reviewWait + '\n\nCustom instruction: ' + text)}`)
    await childLaunchPrompt({ _tag: 'None' })
    const noneCommand = readFileSync(capture, 'utf8')
    expect(noneCommand).toBe(`/bin/sh ${shellWord(reviewWait)}`)
    expect(noneCommand).not.toContain('Custom instruction')
  })
})
