import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { bootstrapSocket } from '../adapters/live/bootstrap.ts'
import { direction } from '../src/store/proposal.probe.ts'
import { owner, host, openingStaff, pipeline, staff, subscription } from '../src/store/project.probe.ts'
import { PROJECT_FORMAT } from '../src/store/schema.ts'
import { openProjectPage } from './browser/project-first-task.check.js'
import { stopPageServer, trackPageServer, watchPageServers } from './page-server.ts'

watchPageServers()
const bin = resolve(import.meta.dir, '../bin/work.js')
const until = async (read, description) => {
  const deadline = Date.now() + 10000
  do {
    const value = await read()
    if (value) return value
    await Bun.sleep(35)
  } while (Date.now() < deadline)
  throw new Error('Did not observe ' + description)
}
const git = (cwd, ...args) => expect(Bun.spawnSync(['git', '-C', cwd, ...args]).exitCode).toBe(0)
const excerpt = (text) => ({ _tag: 'Quote', file: 'sample.md', lines: { first: 1, last: 1 }, text })
const taskEvidence = (text) => ({ source: { _tag: 'None' }, observed: excerpt(text) })
const quote = (word) => "'" + word.replaceAll("'", "'\\''") + "'"

test('shipped work refuses an older SQLite format before writing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'project-format-'))
  const db = join(dir, '.work', 'test')
  try {
    git(dir, 'init', '-q')
    git(dir, 'config', 'user.name', owner.name)
    mkdirSync(db, { recursive: true })
    const database = new Database(join(db, 'journal.db'))
    database.exec("PRAGMA user_version=28; CREATE TABLE previous(value TEXT); INSERT INTO previous VALUES ('kept')")
    database.close()
    const original = readFileSync(join(db, 'journal.db'))
    const yaml = join(dir, 'project.yaml')
    writeFileSync(yaml, Bun.YAML.stringify({ owner, roles: { host, pipeline, work: [] }, staff: openingStaff(staff) }))
    for (const args of [['status'], ['start'], ['onboard', 'open', '--project=test', '--file=' + yaml]]) {
      const result = Bun.spawnSync([process.execPath, bin, ...args], {
        cwd: dir, env: { ...process.env, WORK_DIR: dir, WORK_NO_OPEN: '1' },
      })
      expect(result.exitCode).toBe(1)
      expect(result.stdout.toString() + result.stderr.toString()).toContain(`not a format ${PROJECT_FORMAT} project journal`)
      expect(readFileSync(join(db, 'journal.db')).equals(original)).toBe(true)
    }
    expect(existsSync(join(dir, '.work', 'test', 'project-ui'))).toBe(false)
    expect(existsSync(join(dir, '.work', 'test', 'project-ui'))).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}, 30_000)

test('the bundled CLI and served page complete the local first task and refuse stale input', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'project-first-task-'))
  const dir = join(scratch, 'repo')
  const db = join(dir, '.work', 'test')
  const captures = join(scratch, 'launches')
  const path = join(scratch, 'bin')
  mkdirSync(dir)
  mkdirSync(captures, { mode: 0o700 })
  mkdirSync(path)
  const launch = join(scratch, 'local-session')
  const realTmux = Bun.which('tmux')
  if (!realTmux) throw new Error('tmux is required for the local rehearsal')
  writeFileSync(join(path, 'tmux'), `#!/bin/sh
key=
for arg in "$@"; do
  case "$arg" in
    boot-*) key=$(printf '%s' "$arg" | cut -c 6-);;
  esac
done
case " $* " in
  *" new-session "*) [ -z "$key" ] || date +%s%3N > ${quote(captures)}/"$key.issued";;
esac
exec ${quote(realTmux)} "$@"
`, { mode: 0o700 })
  writeFileSync(launch, `#!/bin/sh
umask 077
if [ -n "$ARISTOTELES_BOOTSTRAP_PROJECT" ]; then
  printf '%s' "$TMUX_PANE" > ${quote(captures)}/host.pane
  ${quote(process.execPath)} ${quote(bin)} session ack "$ARISTOTELES_BOOTSTRAP_SESSION" > ${quote(captures)}/host.intro || exit
  ${quote(process.execPath)} ${quote(bin)} session collect "$ARISTOTELES_BOOTSTRAP_SESSION" --noguide > ${quote(captures)}/host || exit
  exec sleep 90
else
  key=$(printf '%s' "$ARISTOTELES_SESSION" | cut -c 9-)
  if [ -n "$ARISTOTELES_LAUNCH_NONCE" ]; then
    ${quote(process.execPath)} ${quote(bin)} session ack "$ARISTOTELES_SESSION" > ${quote(captures)}/"$key.intro" || exit
  fi
  printf '%s' "$ARISTOTELES_TOKEN" > ${quote(captures)}/"$key.token"
  date +%s%3N > ${quote(captures)}/"$key.started"
  printf 'ready\n'
  exec sed -nu -e '/^echo aristoteles-check-/s/^echo //p' -e '/^Aristoteles staff trial: stop now/s/.*/stopped/p'
fi
`, { mode: 0o700 })
  const env = { ...process.env, PATH: path + ':' + process.env.PATH, WORK_DIR: dir, WORK_NO_OPEN: '1' }
  for (const key of ['TMUX', 'TMUX_PANE', 'ARISTOTELES_SESSION', 'ARISTOTELES_TOKEN']) delete env[key]
  const childEnvFor = (options = {}) => {
    const childEnv = { ...env, ...(options.token ? { ARISTOTELES_TOKEN: options.token } : {}) }
    // Before activation the runner is the starting process's own address. This rehearsal
    // starts from a tmux pane, so give the child the pane the owner shell would have.
    if (options.pane && !childEnv.TMUX_PANE && !childEnv.T3CODE_THREAD_ID) childEnv.TMUX_PANE = '%1'
    // A host token authenticates the address of the host's own runner. The tests run outside
    // that process, so they read the pane the fake launch recorded.
    try { childEnv.TMUX_PANE = readFileSync(join(captures, 'host.pane'), 'utf8').trim() } catch {}
    try {
      const marker = JSON.parse(readFileSync(join(dir, '.work', 'test', 'current-host'), 'utf8'))
      if (marker?.address?._tag === 'Pane') childEnv.TMUX_PANE = marker.address.id
      if (marker?.address?._tag === 'Thread') childEnv.T3CODE_THREAD_ID = marker.address.id
    } catch {}
    return childEnv
  }
  const call = async (args, options = {}) => {
    const child = Bun.spawn([process.execPath, bin, ...args], {
      cwd: dir, env: childEnvFor(options),
      stdout: 'pipe', stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { out: out.replaceAll('\r', ''), err, code }
  }
  // A long-running wait stays alive on an idle session. Read its streamed lines and stop it
  // with a signal when the test only needs its immediate output.
  const spawnCall = (args, options = {}) => {
    const child = Bun.spawn([process.execPath, bin, ...args], {
      cwd: dir, env: childEnvFor(options),
      stdout: 'pipe', stderr: 'pipe',
    })
    let out = ''
    let err = ''
    const pump = async (stream, add) => {
      const reader = stream.getReader()
      const decoder = new TextDecoder()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        add(decoder.decode(value, { stream: true }))
      }
      add(decoder.decode())
    }
    const outDone = pump(child.stdout, (text) => { out += text })
    const errDone = pump(child.stderr, (text) => { err += text })
    const stop = async () => {
      if (child.exitCode === null) child.kill('SIGTERM')
      const code = await child.exited
      await Promise.all([outDone, errDone])
      return { out: out.replaceAll('\r', ''), err, code }
    }
    return {
      out: () => out.replaceAll('\r', ''),
      err: () => err,
      waitFor: async (predicate, description) => {
        const deadline = Date.now() + 10000
        do {
          if (predicate(out + err)) return
          await Bun.sleep(20)
        } while (Date.now() < deadline)
        throw new Error('Did not observe ' + description + ': ' + out + err)
      },
      stop,
    }
  }
  const ok = async (args, options) => {
    const result = await call(args, options)
    expect(result.err + (result.code ? result.out : '')).toBe('')
    expect(result.code).toBe(0)
    return result.out
  }
  const put = (name, input) => writeFileSync(join(dir, name), Bun.YAML.stringify(input))
  let browser
  let webPid
  try {
    git(dir, 'init', '-q')
    git(dir, 'config', 'user.name', owner.name)
    writeFileSync(join(dir, 'AGENTS.md'), 'Review the local output.\n')
    writeFileSync(join(dir, 'aristoteles.yaml'), 'models:\n  local:\n    skills: .claude/skills\n')
    const local = { ...openingStaff(staff), roles: [host.key], launch: launch + ' {session}',
      subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] } }
    const worker = { ...local, key: 'staff:pipeline', name: 'Pipeline staff', roles: [pipeline.key],
      subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [pipeline.key] } }
    put('project.yaml', { owner, roles: { host, pipeline, work: [] }, staff: local, subscription })
    await ok(['skill', 'install'])
    expect(existsSync(join(dir, '.claude/skills/aristoteles/SKILL.md'))).toBe(true)
    await ok(['onboard', 'open', '--project=test', '--file=project.yaml'], { pane: true })
    const web = await ok(['start', '--detach'])
    const url = new URL(/Project page (http:[^\s]+)/u.exec(web)?.[1])
    const record = readdirSync(join(dir, '.work', 'test', 'project-ui')).find((name) => name.endsWith('.json'))
    const webRecord = join(dir, '.work', 'test', 'project-ui', record)
    webPid = JSON.parse(readFileSync(webRecord, 'utf8')).pid
    trackPageServer(db, dir)
    const state = async () => (await (await fetch(new URL('api/project/snapshot', url))).json()).project
    const basis = async () => '--on=' + (await state()).read
    const events = async () => {
      const body = await (await fetch(new URL('api/project/events?after=0', url))).json()
      return Array.isArray(body) ? body : body.events
    }
    const submit = (body, route = 'api/project/submissions') => fetch(new URL(route, url), {
      method: 'POST', headers: { origin: url.origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    browser = await openProjectPage(url.href)
    await browser.read(1)
    // A board task row opens its detail panel; the forms and review facts live there.
    const openTask = async (name) => {
      const card = browser.page.getByRole('article', { name, exact: true })
      if (await card.locator('.task-open').getAttribute('aria-expanded') !== 'true')
        await card.locator('.task-open').click()
      return card
    }
    const measures = []
    const launchStaff = async (assigned = local) => {
      const launched = await ok(['session', 'launch', assigned.key], { pane: true })
      const key = /Staff session (session:[a-f0-9]+)/u.exec(launched)?.[1]
      const file = join(captures, key.slice(8) + '.token')
      const token = await until(() => existsSync(file) && readFileSync(file, 'utf8'), 'staff start')
      const introduction = readFileSync(join(captures, key.slice(8) + '.intro'), 'utf8').trimEnd()
      // The command also prints its guide; the introduction itself ends where the guide begins.
      const body = introduction.split('\nGuide for ')[0].trimEnd()
      const continuation = /--on=\d+/u.exec(introduction)?.[0]
      expect(continuation).toMatch(/^--on=\d+$/u)
      return { key, token, introduction, body, continuation }
    }
    let live = await launchStaff()
    expect(live.introduction).toContain('Session introduction for ' + local.name)
    expect(live.introduction.indexOf('Session ' + live.key + ' · Live.')).toBeGreaterThan(-1)
    expect(live.introduction.indexOf('Session ' + live.key + ' · Live.')).toBeLessThan(
      live.introduction.indexOf('Session introduction for ' + local.name))
    expect(live.introduction).toContain(host.responsibility.value.introduction)
    expect(live.introduction).toContain('No accepted directions yet.')
    const introducedAt = (await state()).read
    const bodyLines = live.body.split('\n')
    // The opening stored Started on the host from its own address; this rehearsal names a pane
    // the opening command cannot read, so Watched arrives later, from the launch's own probe.
    // Acknowledging the live session therefore commits only that session move.
    const acknowledged = introducedAt - 1
    expect(bodyLines[0]).toBe('Committed event ' + acknowledged + '.')
    expect(bodyLines[1]).toBe('Event ' + acknowledged + ' · Session ' + live.key + ' · Live.')
    expect(bodyLines.filter((line) => line.includes(' · check '))).toEqual([])
    expect(live.continuation).toBe('--on=' + acknowledged)
    expect(bodyLines.at(-1)).toBe('Continue with work wait <token> --on=' + acknowledged)
    const watched = 'Event ' + introducedAt + ' · Session ' + live.key + ' · Live · check Watched.'
    const waited = (await ok(['wait', '--noguide'], live)).trimEnd()
    expect(waited).toBe([bodyLines[1], watched, ...bodyLines.slice(2, -1),
      'Continue with work wait <token> --on=' + introducedAt].join('\n'))
    expect(waited.split('\n').filter((line) => line.includes(' · check '))).toEqual([watched])
    const hostChecks = (await events()).filter((event) => event.line === 'Session' &&
      event.key === live.key && event.move === 'check')
    expect(hostChecks.map(({ number, from, input }) => [number, from, input.check._tag]))
      .toEqual([[introducedAt, 'Live', 'Watched']])
    const idleWait = spawnCall(['wait', live.continuation, '--noguide'], live)
    try {
      await idleWait.waitFor((text) => text.includes('Nothing is due.\nContinue with work wait <token> --on=' + introducedAt), 'idle wait lines')
      expect(idleWait.out().trim())
        .toContain('Nothing is due.\nContinue with work wait <token> --on=' + introducedAt)
      expect((await state()).read).toBe(introducedAt)
    } finally {
      await idleWait.stop()
    }
    const apply = async (args, token, label) => {
      const start = Date.now()
      const text = await ok(args, token ? { token } : undefined)
      const number = Number(/Committed event (\d+)/u.exec(text)?.[1])
      expect(Number.isFinite(number)).toBe(true)
      await browser.read(number)
      measures.push([label, Date.now() - start])
      return { number, start }
    }
    const rule = direction.standards[0].rules[0]
    const drafted = { ...direction, source: { _tag: 'Local' },
      stages: ['Prepare the result', 'Write the result', 'Check the result'].map((name) =>
        ({ ...direction.stages[0], role: pipeline.key, name })),
      relations: [
        { name: 'Hand off', from: 'Prepare the result', to: 'Write the result', kind: 'Delegation',
          summary: { lead: 'Hand off the prepared result.', points: ['Keep the work in order.'] },
          handsOver: 'Hand over the prepared result.', expectsBack: 'Report the written result.' },
        { name: 'Review prepared', from: 'Prepare the result', to: 'Check the result', kind: 'Completion',
          summary: { lead: 'Review the prepared result.', points: ['Confirm the result before writing.'] },
          handsOver: 'Hand over the prepared result.', expectsBack: 'Report each check.' },
        { name: 'Review written', from: 'Write the result', to: 'Check the result', kind: 'Completion',
          summary: { lead: 'Review the written result.', points: ['Confirm the result before publishing.'] },
          handsOver: 'Hand over the written result.', expectsBack: 'Report each check.' },
        { name: 'Check completion', from: 'Check the result', to: 'Prepare the result', kind: 'Completion',
          summary: { lead: 'Return the check to preparation.', points: ['Start the next pass from what the check found.'] },
          handsOver: 'Hand the check back to preparation.', expectsBack: 'Report what changed.' },
      ],
      standards: [{ ...direction.standards[0], rules: [
        { ...rule, verification: { _tag: 'Command', text: 'test -f sample.md' } },
        { ...rule, name: 'Clear wording',
          verification: { _tag: 'Prompt', question: 'Is the wording clear?', source: excerpt('Local first result') } },
      ] }],
    }
    const fresh = async (before) => {
      const file = await until(() => readdirSync(captures).find((name) => name.endsWith('.started') && !before.has(name)), 'fresh child')
      const suffix = file.slice(0, -'.started'.length)
      const started = Number(readFileSync(join(captures, suffix + '.started'), 'utf8'))
      const issued = Number(readFileSync(join(captures, suffix + '.issued'), 'utf8'))
      return { token: readFileSync(join(captures, suffix + '.token'), 'utf8'), started, issued, startup: started - issued }
    }
    // An onboarding draft waits for the owner; the engine still records the exact acceptance.
    const acceptProposal = async (key) => {
      const current = await state()
      const response = await submit({ read: current.read, line: 'Proposal', key, move: 'accept', input: {} })
      expect(response.status).toBe(200)
      const body = await response.json()
      await browser.read(body.events.at(-1).number)
      let accepted
      const deadline = Date.now() + 5000
      do {
        accepted = (await state()).proposals.find((candidate) => candidate.key === key)
        if (accepted?.phase._tag === 'Accepted') break
        await Bun.sleep(25)
      } while (Date.now() < deadline)
      expect(accepted.phase._tag).toBe('Accepted')
    }
    const proposal = async (key, value) => {
      const line = { line: 'Proposal', key }
      put('draft.yaml', { ...line, move: 'open', input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value } })
      await apply(['onboard', 'submit', await basis(), '--file=draft.yaml'], live.token, key + ' open')
      put('draft.yaml', { ...line, move: 'submit', input: { value } })
      const submitted = await apply(['onboard', 'submit', await basis(), '--file=draft.yaml'], live.token, key + ' submit')
      const phase = (await events()).find(({ number }) => number === submitted.number)?.line
      expect(phase).toBe('Proposal')
      const start = Date.now()
      await acceptProposal(key)
      measures.push([key + ' accept', Date.now() - start])
    }
    await proposal('proposal:direction', drafted)
    await proposal('proposal:staffing', { _tag: 'Staffing', staff: [local, worker],
      subscriptions: [subscription] })
    const question = 'Which wording should the work use?'
    put('question.yaml', { key: 'question:wording', text: question, owner: { _tag: 'Project' },
      expects: { _tag: 'ShortAnswer' } })
    const asked = await apply(['question', 'owner', await basis(), '--file=question.yaml'], live.token, 'question')
    // The page shows the question read-only; the owner tells the host, which relays Answer.
    const card = browser.page.getByRole('article', { name: question })
    await card.waitFor()
    expect(await card.innerText()).toContain('To answer, tell the host.')
    expect(await card.locator('form, input, select, textarea, button').count()).toBe(0)
    let started = Date.now()
    const answerResponse = await submit({
      read: (await state()).read, line: 'Question', owner: { _tag: 'Project' }, key: 'question:wording', _tag: 'answer',
      move: 'answer', input: { answer: { _tag: 'ShortAnswer', text: 'Use the local wording.' } },
    })
    expect(answerResponse.status).toBe(200)
    const answerBody = await answerResponse.json()
    const answered = answerBody.events.at(-1).number
    await browser.read(answered)
    await card.waitFor({ state: 'hidden' })
    expect(answered).toBeGreaterThan(asked.number)
    measures.push(['answer', Date.now() - started])
    const reply = await ok(['wait', '--on=' + asked.number], live)
    expect(reply).toContain('Answer to project/question:wording')
    expect(reply).toContain('Use the local wording.')
    expect(reply).toContain('Nothing is due.')
    expect(reply.indexOf('Use the local wording.')).toBeLessThan(reply.indexOf('Nothing is due.'))
    const replyBasis = /Continue with work wait <token> (--on=\d+)/u.exec(reply)[1]
    const repeatWait = spawnCall(['wait', replyBasis], live)
    try {
      await repeatWait.waitFor((text) => text.includes('Nothing is due.'), 'idle wait lines')
      expect(repeatWait.out()).not.toContain('Answer to project/question:wording')
    } finally {
      await repeatWait.stop()
    }


    const button = (name) => browser.page.getByRole('button', { name, exact: true })
    // The view-only stepper walks the drafted steps to the one acceptance.
    for (const [name, heading] of [
      ['Draft roles', '2. Roles'],
      ['Draft staff', '3. Staff'],
      ['Draft the workflow', '4. Workflow'],
      ['Review everything', '5. Activate'],
    ]) {
      await button(name).click()
      await browser.page.getByRole('heading', { name: heading, exact: true }).waitFor()
    }
    started = Date.now()
    await button('Accept and activate').click()
    // Activation starts work: the page moves to the board and the project is Started with
    // its bound host, with no separate Start work owner control.
    await browser.page.locator('.board-page').waitFor({ timeout: 10000 })
    await until(async () => (await state()).phase._tag === 'Started', 'project Started')
    measures.push(['activation to binding', Date.now() - started])
    const hostToken = await until(() => existsSync(join(captures, 'host')) && readFileSync(join(captures, 'host'), 'utf8').trim(), 'host credential')
    expect(readFileSync(join(captures, 'host.intro'), 'utf8')).toContain('Accepted direction ' + drafted.name)
    expect(await ok(['wait'], { token: hostToken })).toContain('Session introduction for ' + local.name)
    live = await launchStaff(worker)
    expect(live.introduction).toContain('Role ' + pipeline.name)
    expect(live.introduction).not.toContain(pipeline.responsibility.value.summary.lead)
    for (const point of pipeline.responsibility.value.summary.points)
      expect(live.introduction).not.toContain('- ' + point)
    expect(live.introduction).toContain(pipeline.responsibility.value.introduction)
    for (const duty of pipeline.responsibility.value.duties)
      expect(live.introduction).toContain('- ' + duty)
    expect(live.introduction).toContain('Accepted direction ' + drafted.name)
    expect(live.introduction).toContain(drafted.brief)
    for (const stage of drafted.stages)
      expect(live.introduction).toContain(stage.brief)
    expect(live.introduction).not.toContain(drafted.summary.lead)
    expect(live.introduction).not.toContain(drafted.standards[0].summary.lead)
    for (const point of drafted.standards[0].summary.points)
      expect(live.introduction).not.toContain('- ' + point)
    const project = await state()
    const acceptedProposal = project.proposals.find(({ key }) => key === 'proposal:direction')
    const accepted = {
      kind: 'Direction',
      name: acceptedProposal.subject.value.name,
      number: acceptedProposal.phase.number,
    }
    const acceptedValue = acceptedProposal.subject.value
    const prompt = acceptedValue.standards[0].rules[1]
    writeFileSync(join(dir, 'sample.md'), 'Local first result\n')
    const task = async (key, name) => {
      put('task.yaml', { key, name, summary: { lead: 'Write the local result', points: ['Write the local result'] }, brief: 'Write the local result', stage: 'Write the result',
        direction: accepted, reviewer: 'role:pipeline',
        labels: [], artifact: { _tag: 'None' }, run: { _tag: 'None' } })
      await apply(['send', await basis(), '--file=task.yaml'], hostToken, name + ' open')
    }
    const key = 'task:first'
    const name = 'Local first result'
    await task(key, name)
    const report = async (key, input, label) => {
      put('report.yaml', input)
      return apply(['report', key, await basis(), '--file=report.yaml'], live.token, label)
    }
    const workBrief = await ok(['wait'], live)
    for (const rule of acceptedValue.standards[0].rules) expect(workBrief).toContain(rule.brief)
    const beforeCrash = await report(key, {}, 'begin')
    const finish = async (attempt, result, outcome, work = { key, name, returned: true }) => {
      const { key, name, returned: expectingReturn = true, found } = work
      // A result after an attempt the app stopped states what that attempt left (B20).
      const resultReport = await report(key, { attempt, answer: 'A local sample',
        ...(found ? { found: { _tag: found, evidence: [taskEvidence(result)] } } : {}),
        files: [{ path: 'sample.md',
          image: { _tag: 'Present', contents: result + '\n' }, changed: [{ first: 1, last: 1 }] }] }, 'result')
      await browser.phase(name, pipeline.name, 'Reviewing')
      const before = new Set(readdirSync(captures))
      await apply(['wait'], live.token, 'assign task review')
      const child = await fresh(before)
      expect(await ok(['wait'], { token: child.token })).toContain('Clear wording')
      const { name: directionName, brief } = acceptedValue
      put('facts.yaml', { outcomes: [
        { _tag: 'Holds', criterion: { _tag: 'Direction', name: directionName, brief }, evidence: taskEvidence(result) },
        { _tag: outcome, criterion: prompt, evidence: taskEvidence(result) },
      ], findings: [] })
      await apply(['review', key, await basis(), '--file=facts.yaml'], child.token, 'task review')
      if (outcome === 'Breaks' && expectingReturn) {
        const stale = await call(['report', key, '--on=' + resultReport.number, '--file=report.yaml'], live)
        expect(stale.code).toBe(1)
        expect(stale.err).toContain('Stale')
        const returned = await ok(['wait', '--on=' + resultReport.number, '--noguide'], live)
        expect(returned).toContain('Task ' + key + ' returned')
        expect(returned).toContain('Clear wording · Breaks')
        expect(returned.indexOf('Task ' + key + ' returned')).toBeLessThan(returned.indexOf('work report'))
      }
      return child.token
    }
    const child = await finish(1, 'Local first result', 'Breaks')
    await browser.phase(name, pipeline.name, 'Working')
    await (await openTask(name)).getByRole('heading', { name: 'Review feedback' }).waitFor()
    expect((await state()).tasks.find((task) => task.key === key).retryCount).toBe(1)
    expect((await call(['wait'], { token: child })).code).toBe(1)

    Bun.spawnSync([realTmux, '-L', bootstrapSocket(dir), 'kill-session', '-t', '=boot-' + live.key.slice(8)])
    await browser.phase(name, pipeline.name, 'Sent')
    const oldReport = await submit({ read: beforeCrash.number, line: 'Task', key, move: 'next', input: {} })
    expect(oldReport.status).toBe(403)
    expect((await oldReport.json()).code).toBe('WrongActor')
    for (const route of ['api/onboarding', 'api/activation', 'api/staffing', 'api/act'])
      expect((await submit({}, route)).status).toBe(404)
    const old = live
    live = await launchStaff(worker)
    expect((await call(['wait'], old)).code).toBe(1)
    expect(await ok(['wait', old.continuation], live)).toContain('Session introduction for ' + worker.name)
    const due = await ok(['wait', live.continuation, '--noguide'], live)
    expect(due).toContain('work report')
    expect(due).not.toContain('Session introduction')
    await report(key, {}, 'restart begin')
    expect(await ok(['wait'], live)).not.toContain('Session introduction')
    writeFileSync(join(dir, 'sample.md'), 'Local second result\n')
    await finish(2, 'Local second result', 'Holds', { key, name, found: 'Partly' })
    await browser.phase(name, pipeline.name, 'Done')
    const done = (await state()).tasks.find((task) => task.key === key)
    expect(done.phase.result.attempt.number).toBe(2)
    expect(done.phase.outcomes.map(({ _tag }) => _tag)).toEqual(['Holds', 'Holds', 'Holds'])

    await task('task:raise', 'Wrong cut')
    await report('task:raise', {}, 'begin later task')
    await report('task:raise', { attempt: 1, reason: 'WrongTask', evidence: [taskEvidence('Local second result')] }, 'raise')
    await browser.phase('Wrong cut', pipeline.name, 'Raised')
    expect(await ok(['brief', 'task:raise'])).toContain('Reason: WrongTask')
    const wrongCut = await openTask('Wrong cut')
    await wrongCut.getByText('Tell the host what you decide about this raise: drop the task.', { exact: true }).waitFor()
    expect(await wrongCut.getByRole('button', { name: 'Take as is' }).count()).toBe(0)
    expect(await wrongCut.getByRole('button', { name: 'Drop task' }).count()).toBe(0)
    expect(await wrongCut.locator('form, input, select, textarea').count()).toBe(0)
    put('act.yaml', {
      key: 'act:drop-wrong-cut', words: 'Drop the wrong cut and prepare a different brief.',
      move: { _tag: 'Drop', task: 'task:raise', why: 'The sender will prepare a different brief.',
        found: { _tag: 'Partly', evidence: [taskEvidence('Local second result')] } },
    })
    await apply(['act', 'relay', await basis(), '--file=act.yaml'], hostToken, 'relay drop wrong cut')
    await browser.phase('Wrong cut', pipeline.name, 'Dropped')

    const raisedKey = 'task:review-fix'
    const raisedName = 'Reviewed fix'
    await task(raisedKey, raisedName)
    await report(raisedKey, {}, 'begin fix fixture')
    await finish(1, 'Local second result', 'Breaks', { key: raisedKey, name: raisedName })
    await finish(1, 'Local second result', 'Breaks', { key: raisedKey, name: raisedName, returned: false })
    await browser.phase(raisedName, pipeline.name, 'Raised')
    const assessment = await ok(['wait'], live)
    expect(assessment).toContain('work assess')
    put('assessment.yaml', { missed: 'Guidance', why: 'The rule needs to distinguish a clear result from a verbose one.' })
    const wrongRole = await call(['assess', raisedKey, await basis(), '--file=assessment.yaml'], { token: hostToken })
    expect(wrongRole.code).toBe(1)
    expect(wrongRole.err).toContain('WrongActor')
    await apply(['assess', raisedKey, await basis(), '--file=assessment.yaml'], live.token, 'assessment')
    const fixDraft = {
      ...drafted, standards: drafted.standards.map((standard) => ({
        ...standard, rules: standard.rules.map((rule) => rule.name === prompt.name
          ? { ...rule, brief: 'Make the result clear and concise.' } : rule),
      })),
    }
    put('fix.yaml', { line: 'Proposal', key: 'proposal:fix', move: 'submit', input: { subject: { _tag: 'Fix', task: raisedKey }, value: fixDraft } })
    const beforeFixReview = new Set(readdirSync(captures))
    await apply(['onboard', 'submit', await basis(), '--file=fix.yaml'], live.token, 'submit fix')
    const fixReviewer = await fresh(beforeFixReview)
    expect(await ok(['wait'], { token: fixReviewer.token })).toContain('Make the result clear and concise.')
    const assignedFix = (await state()).proposals.find(({ key }) => key === 'proposal:fix')
    expect(assignedFix.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
    const raisedCard = await openTask(raisedName)
    expect(await raisedCard.getByRole('button', { name: 'Take as is' }).count()).toBe(0)
    expect(await raisedCard.getByRole('textbox', { name: 'Why accept the finished result?' }).count()).toBe(0)
    expect(await raisedCard.innerText()).toContain('Tell the host what you decide about this raise')
    put('act.yaml', {
      key: 'act:take-as-is', words: 'The finished example serves the current purpose.',
      move: { _tag: 'TakeAsIs', task: raisedKey, why: 'The finished example serves the current purpose.' },
    })
    await apply(['act', 'relay', await basis(), '--file=act.yaml'], hostToken, 'relay take as is')
    await browser.phase(raisedName, pipeline.name, 'Done')
    expect(await raisedCard.getByText('Taken as is · The finished example serves the current purpose.').count()).toBe(1)
    expect((await state()).proposals.find(({ key }) => key === 'proposal:fix').phase._tag).toBe('Removed')
    const childKey = fixReviewer.token.split('.')[1]
    expect(Bun.spawnSync([realTmux, '-L', bootstrapSocket(dir), 'has-session', '-t', '=boot-' + childKey]).exitCode).not.toBe(0)
    expect((await call(['wait'], { token: fixReviewer.token })).code).toBe(1)

    const treePart = (key, title, order = { _tag: 'Independent' }) => ({
      task: key, name: title, summary: { lead: 'Complete the assigned part.', points: ['Complete the assigned part.'] }, brief: 'Complete the assigned part.',
      stage: 'Write the result', order, why: 'This part fits one attempt.', reviewer: 'role:pipeline',
      labels: [], artifact: { _tag: 'None' },
    })
    put('split.yaml', { key: 'task:tree',
      name: 'Stage partition', summary: { lead: 'Work through the direction in order.', points: ['Work through the direction in order.'] }, brief: 'Work through the direction in order.', stage: 'Write the result',
      direction: accepted, reviewer: 'role:pipeline',
      labels: [], artifact: { _tag: 'None' }, run: { _tag: 'None' },
    partition: {
      why: 'Separate preparation from the remaining work.', reviewFit: 'Review the handoff in one pass.',
      parts: [treePart('task:prepare', 'Prepare'),
        treePart('task:write-check', 'Write and check', { _tag: 'Serial', after: ['task:prepare'], needs: 'Finished' })],
    } })
    // B30: a partition that closes a loop is refused when it is proposed, directly or
    // around two or three parts; nothing is opened.
    const looped = (parts) => ({
      key: 'task:tree',
      name: 'Stage partition', summary: { lead: 'Work through the direction in order.', points: ['Work through the direction in order.'] }, brief: 'Work through the direction in order.', stage: 'Write the result',
      direction: accepted, reviewer: 'role:pipeline',
      labels: [], artifact: { _tag: 'None' }, run: { _tag: 'None' },
      partition: { why: 'Separate the work.', reviewFit: 'Review the handoff in one pass.', parts },
    })
    const serial = (key, title, after) => treePart(key, title, { _tag: 'Serial', after, needs: 'Result' })
    for (const parts of [
      [treePart('task:tree', 'Prepare')],
      [serial('task:prepare', 'Prepare', ['task:prepare'])],
      [serial('task:prepare', 'Prepare', ['task:write']), serial('task:write', 'Write', ['task:prepare'])],
      [serial('task:prepare', 'Prepare', ['task:check']), serial('task:write', 'Write', ['task:prepare']),
        serial('task:check', 'Check', ['task:write'])],
    ]) {
      put('loop.yaml', looped(parts))
      const refused = await call(['send', await basis(), '--file=loop.yaml'], undefined)
      expect(refused.code).toBe(1)
      expect(refused.err).toMatch(/distinct task key|Serial order must name earlier distinct parts/u)
    }
    expect((await state()).tasks.some(({ key }) => key === 'task:tree')).toBe(false)
    const beforeOpen = await basis()
    await apply(['send', beforeOpen, '--file=split.yaml'], undefined, 'split before sending')
    const hostUpdate = await ok(['wait', beforeOpen], { token: hostToken })
    expect(hostUpdate).toContain('Task task:tree opened with parts')
    await browser.phase('Stage partition', pipeline.name, 'Split')
    await browser.phase('Prepare', pipeline.name, 'Sent')
    const secondPart = await openTask('Write and check')
    await secondPart.getByText('Waiting for the preceding part.').waitFor()
    await secondPart.getByText('Task brief', { exact: true }).click()
    await secondPart.getByRole('list', { name: 'Direction stages' }).getByText(/Check the result/).waitFor()
    put('begin.yaml', {})
    const early = await call(['report', 'task:write-check', await basis(), '--file=begin.yaml'], live)
    expect(early.err).toContain('preceding part')
    const duePart = await ok(['wait'], live)
    expect(duePart).toContain('Task task:prepare sent as part of task:tree.')

    const dropKey = 'task:cancel-work'
    const dropName = 'Cancel picked-up work'
    await task(dropKey, dropName)
    await report(dropKey, {}, 'claim work before dropping')
    await browser.phase(dropName, pipeline.name, 'Working')
    const dropCard = await openTask(dropName)
    await dropCard.getByText('Tell the host what you decide: request a drop.', { exact: true }).waitFor()
    expect(await dropCard.getByRole('textbox', { name: 'Why drop this task?' }).count()).toBe(0)
    expect(await dropCard.getByRole('button', { name: 'Request drop' }).count()).toBe(0)
    put('act.yaml', {
      key: 'act:request-drop', words: 'The work is no longer needed.',
      move: { _tag: 'Drop', task: dropKey, why: 'The work is no longer needed.', found: { _tag: 'None' } },
    })
    await apply(['act', 'relay', await basis(), '--file=act.yaml'], hostToken, 'relay request drop')
    await dropCard.getByText('Stop requested · dropped by sender · The work is no longer needed.').waitFor()
    const stopTask = await ok(['wait'], live)
    expect(stopTask).toContain('Stop this assignment')
    expect(stopTask).toContain('work stopped')
    const foundFile = join(dir, 'stopped.yaml')
    writeFileSync(foundFile, [
      '_tag: NotStarted',
      'evidence:',
      '  - source: { _tag: None }',
      '    observed:',
      '      _tag: Quote',
      '      file: sample.md',
      "      lines: { first: 1, last: 1 }",
      '      text: Local first result',
    ].join('\n'))
    await apply(['stopped', dropKey, await basis(), '--file=' + foundFile], live.token, 'confirm work stopped')
    await browser.phase(dropName, pipeline.name, 'Dropped')
    expect((await state()).sessions.find(({ key }) => key === live.key)._tag).toBe('Live')

    await apply(['session', 'end', live.key], undefined, 'owner ends staff')
    expect((await state()).sessions.find(({ key }) => key === live.key)._tag).toBe('Ended')
    const stopped = Bun.spawnSync([realTmux, '-L', bootstrapSocket(dir), 'has-session', '-t', '=boot-' + live.key.slice(8)])
    expect(stopped.exitCode).not.toBe(0)
    const beforeRestart = (await state()).read
    process.kill(webPid)
    await until(() => !existsSync(webRecord), 'server shutdown')
    // The installed projection stays on the page; the status names the lost connection.
    await browser.page.getByText('Project connection unavailable. Reconnecting…', { exact: true }).waitFor()
    await browser.read(beforeRestart)
    env.WORK_PORT = url.port
    await ok(['start', '--detach'])
    webPid = JSON.parse(readFileSync(webRecord, 'utf8')).pid
    await browser.page.getByText('Project connection unavailable. Reconnecting…', { exact: true }).waitFor({ state: 'hidden' })
    await browser.read(beforeRestart)
    const committed = await events()
    expect(committed.map(({ number }) => number)).toEqual(committed.map((_, index) => index + 1))
    expect((await state()).read).toBe(beforeRestart)
    const removedStart = await submit({ read: 1, line: 'Project', move: 'start', input: {} })
    expect(removedStart.status).toBe(400)
    expect((await removedStart.json()).code).toBe('InvalidInput')
    const stale = await submit({ read: 1, line: 'Project', move: 'next', input: { files: [
      { path: 'AGENTS.md', hash: 'a'.repeat(64), before: 'Unmarked' },
    ] } })
    expect(stale.status).toBe(409)
    expect(['Stale', 'WrongMove']).toContain((await stale.json()).code)
    for (const secret of [hostToken, live.token, child, fixReviewer.token]) {
      expect(JSON.stringify(committed)).not.toContain(secret)
      await browser.noSecret(secret)
      expect(readFileSync(webRecord + '.log', 'utf8')).not.toContain(secret)
    }
    console.log('Project feedback ms', JSON.stringify({ moves: measures }))
    expect(Math.max(...measures.filter(([label]) => label !== 'activation to binding').map(([, ms]) => ms))).toBeLessThan(2000)
  } finally {
    await browser?.close()
    stopPageServer(db, dir)
    Bun.spawnSync([realTmux, '-L', bootstrapSocket(dir), 'kill-server'])
    rmSync(scratch, { recursive: true, force: true })
  }
}, 90_000)
