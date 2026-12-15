// Brief 10 S1: one scripted real-browser rehearsal from an empty project. Fake agents only:
// the launch template is a local script that acks and collects the bootstrap and then sleeps;
// no AI CLI and no token leaves the local capture directory. The walkthrough is separate from
// project-first-task.test.js, which owns the performance and race coverage.
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { bootstrapSocket } from '../adapters/live/bootstrap.ts'
import { owner } from '../src/store/project.probe.ts'
import { openWalkthrough, submissionConflict } from './browser/project-walkthrough.check.js'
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
const quote = (word) => "'" + word.replaceAll("'", "'\\''") + "'"
const git = (cwd, ...args) => expect(Bun.spawnSync(['git', '-C', cwd, ...args]).exitCode).toBe(0)
const excerpt = (text) => ({ _tag: 'Quote', file: 'sample.md', lines: { first: 1, last: 1 }, text })
const taskEvidence = (text) => ({ source: { _tag: 'None' }, observed: excerpt(text) })
const plainQuote = (text) => ({ _tag: 'Quote', file: 'sample.md', lines: { first: 1, last: 1 }, text })

test('the page walks the whole onboarding and task flow with fake agents', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'project-walkthrough-'))
  const dir = join(scratch, 'repo')
  const db = join(dir, '.work', 'test')
  const captures = join(scratch, 'launches')
  const path = join(scratch, 'bin')
  mkdirSync(dir)
  mkdirSync(captures, { mode: 0o700 })
  mkdirSync(path)
  expect(statSync(captures).mode & 0o777).toBe(0o700)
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
  sleep 1
  printf '%s' "$TMUX_PANE" > ${quote(captures)}/host.pane
  ${quote(process.execPath)} ${quote(bin)} session ack "$ARISTOTELES_BOOTSTRAP_SESSION" > ${quote(captures)}/host.intro || exit
  ${quote(process.execPath)} ${quote(bin)} session collect "$ARISTOTELES_BOOTSTRAP_SESSION" --noguide > ${quote(captures)}/host || exit
else
  key=$(printf '%s' "$ARISTOTELES_SESSION" | cut -c 9-)
  if [ -n "$ARISTOTELES_LAUNCH_NONCE" ]; then
    ${quote(process.execPath)} ${quote(bin)} session ack "$ARISTOTELES_SESSION" > ${quote(captures)}/"$key.intro" || exit
  fi
  printf '%s' "$ARISTOTELES_TOKEN" > ${quote(captures)}/"$key.token"
  date +%s%3N > ${quote(captures)}/"$key.started"
fi
exec sleep 900
`, { mode: 0o700 })
  expect(statSync(launch).mode & 0o777).toBe(0o700)
  const env = { ...process.env, PATH: path + ':' + process.env.PATH, WORK_DIR: dir, WORK_NO_OPEN: '1' }
  for (const key of ['TMUX', 'TMUX_PANE', 'ARISTOTELES_SESSION', 'ARISTOTELES_TOKEN']) delete env[key]
  const call = async (args, token) => {
    const childEnv = { ...env, ...(token ? { ARISTOTELES_TOKEN: token } : {}) }
    // A host token authenticates the address of the host's own runner. The rehearsal runs
    // outside that process, so it reads the pane the fake launch recorded.
    try { childEnv.TMUX_PANE = readFileSync(join(captures, 'host.pane'), 'utf8').trim() } catch {}
    try {
      const marker = JSON.parse(readFileSync(join(dir, '.work', 'test', 'current-host'), 'utf8'))
      if (marker?.address?._tag === 'Pane') childEnv.TMUX_PANE = marker.address.id
      if (marker?.address?._tag === 'Thread') childEnv.T3CODE_THREAD_ID = marker.address.id
    } catch {}
    // Before activation the runner is the starting process's own address.
    if (!childEnv.TMUX_PANE && !childEnv.T3CODE_THREAD_ID) childEnv.TMUX_PANE = '%1'
    const child = Bun.spawn([process.execPath, bin, ...args], {
      cwd: dir, env: childEnv,
      stdout: 'pipe', stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { out: out.replaceAll('\r', ''), err, code }
  }
  const ok = async (args, token) => {
    const result = await call(args, token)
    expect(result.err + (result.code ? result.out : '')).toBe('')
    expect(result.code).toBe(0)
    return result.out
  }
  const put = (name, input) => writeFileSync(join(dir, name), Bun.YAML.stringify(input))
  const secrets = []
  let browser
  let webPid
  let iconServer
  try {
    iconServer = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: () => new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>',
        { headers: { 'content-type': 'image/svg+xml' } }),
    })
    const icon = (name) => `http://127.0.0.1:${iconServer.port}/${name}.svg`
    git(dir, 'init', '-q')
    writeFileSync(join(dir, 'AGENTS.md'), 'Review the local output.\n')
    writeFileSync(join(dir, 'aristoteles.yaml'), 'models:\n  local:\n    skills: .claude/skills\n')
    await ok(['skill', 'install'])
    const responsibility = (summary, introduction, duties) => ({
      number: 1, acceptedIn: 1, value: { summary: { lead: summary, points: [summary] }, introduction, duties },
    })
    const hostRole = { key: 'role:host', name: 'Host', icon: icon('host'),
      responsibility: responsibility('Send scoped work', 'Read the project and establish the scope.',
        ['Send a task with one role drawn from an accepted direction.']) }
    const pipelineRole = { key: 'role:pipeline', name: 'Pipeline', icon: icon('pipeline'),
      responsibility: responsibility('Review raised work', 'Read the raised result and its evidence.',
        ['Record the cause of a raised finding.']) }
    const writerRole = { key: 'role:writer', name: 'Writer', icon: icon('writer'),
      responsibility: responsibility('Write the result', 'Read the brief and the direction.', ['Write the result.']) }
    put('project.yaml', {
      owner,
      roles: { host: hostRole, pipeline: pipelineRole, work: [writerRole] },
      staff: { _tag: 'Staff', key: 'staff:mira', name: 'Mira', model: 'local',
        launch: launch + ' {session}', brief: { _tag: 'None' },
        subagents: { _tag: 'Present', count: 2, model: 'local', roles: ['role:host', 'role:pipeline', 'role:writer'] },
        roles: ['role:host', 'role:pipeline', 'role:writer'],
        subscription: 'subscription:local', why: 'Runs the local walkthrough.' },
      subscription: { key: 'subscription:local', account: 'test', plan: 'fixed',
        usageWindow: 300, sessions: { _tag: 'Unlimited' }, estimate: { _tag: 'NoEstimate' } },
    })
    await ok(['onboard', 'open', '--project=test', '--file=project.yaml'])
    const web = await ok(['start', '--detach'])
    const url = new URL(/Project page (http:[^\s]+)/u.exec(web)?.[1])
    const record = readdirSync(join(dir, '.work', 'test', 'project-ui')).find((name) => name.endsWith('.json'))
    const webRecord = join(dir, '.work', 'test', 'project-ui', record)
    webPid = JSON.parse(readFileSync(webRecord, 'utf8')).pid
    trackPageServer(db, dir)
    const snapshot = async () => await (await fetch(new URL('api/project/snapshot', url))).json()
    const state = async () => (await snapshot()).project
    const staffing = async () => {
      const rows = (await snapshot()).guidance.filter(({ key }) => String(key).startsWith('Staffing/staffing@'))
      const latest = rows.sort((left, right) =>
        Number(String(right.key).slice(String(right.key).lastIndexOf('@') + 1)) -
        Number(String(left.key).slice(String(left.key).lastIndexOf('@') + 1)))[0]
      return latest?.value
    }
    const basis = async () => '--on=' + (await state()).read
    const events = async () => (await fetch(new URL('api/project/events?after=0', url))).json()
    const fresh = async (before) => {
      const file = await until(() => readdirSync(captures).find((name) => name.endsWith('.started') && !before.has(name)), 'fresh child')
      const suffix = file.slice(0, -'.started'.length)
      const tokenFile = join(captures, suffix + '.token')
      const token = readFileSync(tokenFile, 'utf8')
      expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
      expect(existsSync(join(captures, suffix + '.issued'))).toBe(true)
      secrets.push(token)
      return { token, started: Number(readFileSync(join(captures, suffix + '.started'), 'utf8')) }
    }
    const apply = async (args, token, label) => {
      const text = await ok(args, token)
      const numbers = [...text.matchAll(/Committed event (\d+)/gu)].map((match) => Number(match[1]))
      if (!numbers.length) throw new Error(label + ' printed no committed event: ' + text)
      const number = Math.max(...numbers)
      await browser.read(number)
      return { number, text }
    }
    const launchStaff = async (staffKey) => {
      const launched = await ok(['session', 'launch', staffKey])
      const key = /Staff session (session:[a-f0-9]+)/u.exec(launched)?.[1]
      const suffix = key.slice(8)
      const tokenFile = join(captures, suffix + '.token')
      const token = await until(() => existsSync(tokenFile) && readFileSync(tokenFile, 'utf8'), 'staff token')
      expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
      const intro = readFileSync(join(captures, suffix + '.intro'), 'utf8').trimEnd()
      secrets.push(token)
      return { key, token, intro }
    }

    browser = await openWalkthrough(url.href)
    const page = browser.page
    const screen = {
      opening: page.locator('section[aria-label="Opening"]'),
      onboarding: page.locator('section[aria-label="Onboarding"]'),
      board: page.locator('.board-page'),
      staff: page.locator('.staff-stage'),
      directions: page.locator('section[aria-label="Directions"]'),
      waits: page.locator('section[aria-label="Waits for you"]'),
      terminals: page.locator('section[aria-label="Terminals"]'),
    }
    const phase = async (name, role, expected) => {
      const wantedState = expected === 'ReadyToReview' ? 'Ready to review' : expected
      const deadline = Date.now() + 4000
      let shown = { count: 0 }
      for (;;) {
        shown = await page.evaluate(({ wanted }) => {
          const cards = [...document.querySelectorAll('article.card.task')]
            .filter((card) => card.getAttribute('aria-label') === wanted)
          if (cards.length !== 1) return { count: cards.length }
          const card = cards[0]
          return {
            count: 1,
            state: card.querySelector('.card-head .state')?.textContent?.trim(),
            forLine: card.querySelector('.for')?.textContent?.trim(),
            visible: card.offsetParent !== null,
          }
        }, { wanted: name })
        if (shown.count === 1 && shown.visible === true && shown.state === wantedState &&
            shown.forLine?.includes(role)) return
        if (Date.now() > deadline) break
        await Bun.sleep(50)
      }
      expect(shown).toMatchObject({ count: 1, visible: true, state: wantedState })
      expect(shown.forLine).toContain(role)
    }
    const cardText = (name) => page.evaluate((wanted) => {
      const card = [...document.querySelectorAll('article.card.task')]
        .find((candidate) => candidate.getAttribute('aria-label') === wanted)
      return card?.innerText ?? ''
    }, name)
    // A B2 row opens its task panel under it; interactions with result, raise and form details
    // need that panel, and a second click would close it again.
    const openTaskCard = async (name) => {
      const card = page.getByRole('article', { name, exact: true })
      if (await card.locator('.task-open').getAttribute('aria-expanded') !== 'true')
        await card.locator('.task-open').click()
      return card
    }
    const detailControls = (card) => card.locator('.task-detail')
      .locator('form, input, select, textarea, button').count()
    const boardText = () => page.evaluate(() => document.querySelector('.board-page')?.innerText ?? '')
    const waitsText = () => page.evaluate(() => document.querySelector('section[aria-label="Waits for you"]')?.innerText ?? '')
    const actText = (key) => page.evaluate((wanted) => document.getElementById(wanted)?.innerText ?? '', key)
    const buttonShown = (name, text) => page.evaluate(({ wanted, button }) => {
      const card = [...document.querySelectorAll('article.card.task')]
        .find((candidate) => candidate.getAttribute('aria-label') === wanted)
      return [...(card?.querySelectorAll('button') ?? [])].some((one) => one.textContent?.trim() === button)
    }, { wanted: name, button: text })
    // The fixture records an owner submission through the shipped owner submission route.
    const submitOnPage = async (request) => {
      const current = await state()
      await browser.read(current.read)
      const response = await fetch(new URL('api/project/submissions', url), {
        method: 'POST', headers: { origin: url.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ read: current.read, ...request }),
      })
      expect(response.status).toBe(200)
      const payload = await response.json()
      await browser.read(payload.events.at(-1).number)
      return payload
    }
    const relay = async (key, move, words) => {
      put('act.yaml', { key, words, move })
      return apply(['act', 'relay', await basis(), '--file=act.yaml'], hostToken, key)
    }
    const acceptOnPage = async (key) => {
      await submitOnPage({ line: 'Proposal', key, move: 'accept', input: {} })
      let accepted
      const deadline = Date.now() + 5000
      do {
        accepted = (await state()).proposals.find((candidate) => candidate.key === key)
        if (accepted?.phase._tag === 'Accepted') break
        await Bun.sleep(50)
      } while (Date.now() < deadline)
      expect(accepted.phase._tag).toBe('Accepted')
      return { accepted, version: accepted.phase.number }
    }
    const report = async (task, input, label) => {
      put('report.yaml', input)
      return apply(['report', typeof task === 'string' ? task : task.key, await basis(), '--file=report.yaml'], hostToken, label)
    }
    const sendTask = async (draft, label) => {
      put('task.yaml', draft)
      return apply(['send', await basis(), '--file=task.yaml'], hostToken, label)
    }
    // An onboarding draft waits for the owner directly: submit is the whole review.
    const submitProposal = async (key, value, token = hostToken) => {
      put('draft.yaml', { line: 'Proposal', key, move: 'submit', input: { value } })
      const submitted = await apply(['onboard', 'submit', await basis(), '--file=draft.yaml'], token, key + ' submit')
      return { submitted }
    }
    const propose = async (key, value, token = hostToken) => {
      put('draft.yaml', { line: 'Proposal', key, move: 'open',
        input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value } })
      await apply(['onboard', 'submit', await basis(), '--file=draft.yaml'], token, key + ' open')
      await submitProposal(key, value, token)
    }
    let hostToken
    let openingStaff
    let hostLive
    let writer
    let pipeline
    let checker
    let accepted
    let promptRule

    await browser.step('W01 setup', async () => {
      await browser.read(1)
      await browser.visit('Onboarding', screen.onboarding)
      await page.getByRole('heading', { name: /^Set up /u }).waitFor()
      await screen.onboarding.getByRole('heading', { name: '1. Directions', exact: true }).waitFor()
      const stepper = screen.onboarding.locator('.stepper button')
      expect(await stepper.count()).toBe(5)
      await screen.onboarding.getByText('View only · changes go through the host', { exact: true }).waitFor()
      expect(await page.getByRole('button', { name: 'Open the project' }).count()).toBe(0)
      expect(await page.getByRole('button', { name: 'Add direction', exact: true }).count()).toBe(0)
      expect(await page.getByRole('tab').count()).toBe(0)
    })

    await browser.step('W02 steps-open', async () => {
      // The first step is open; the stepper unlocks a step only after the previous one is seen.
      expect(await page.locator('.stepper [data-step="direction"]').getAttribute('aria-current')).toBe('step')
      for (const step of ['roles', 'staff', 'workflow', 'activate'])
        await expect(page.locator(`.stepper [data-step="${step}"]`).isDisabled()).resolves.toBe(true)
      await screen.onboarding.getByText('The host is drafting the directions.', { exact: true }).waitFor()
      expect(await screen.onboarding.locator('section[aria-label="Roles"]').count()).toBe(0)
      expect(await screen.onboarding.locator('section[aria-label="Staffing"]').count()).toBe(0)
    })

    await browser.step('W03 opened', async () => {
      await browser.visit('Onboarding', screen.onboarding)
      await screen.onboarding.getByRole('heading', { name: '1. Directions', exact: true }).waitFor()
      expect(await screen.onboarding.getByRole('article', { name: /^Local|^Writer|^Stage/u }).count()).toBe(0)
      const project = await state()
      const openingPlan = await staffing()
      openingStaff = openingPlan.staff[0]
      expect(openingStaff.name).toBe('Mira')
      const roles = project.roles
      writer = roles.work.find((role) => role.name === 'Writer')
      pipeline = roles.pipeline
      expect(roles.host._tag).toBeUndefined()
      expect(openingStaff.roles).toEqual(expect.arrayContaining([writer.key, pipeline.key]))
      expect(openingPlan.subscriptions.length).toBe(1)
    })

    await browser.step('W04 terminals-empty', async () => {
      await browser.go('terminal', screen.terminals)
      await browser.visit('Terminals', screen.terminals)
      await screen.terminals.getByText('No staff session yet.', { exact: true }).waitFor()
    })

    await browser.step('W05 directions-empty', async () => {
      await browser.go('directions', screen.directions)
      await browser.visit('Directions', screen.directions)
      await screen.directions.getByText('No direction is accepted yet. The host drafts one during onboarding.', { exact: true }).waitFor()
    })

    await browser.step('W06 waits-empty', async () => {
      await browser.go('waits', screen.waits)
      await browser.visit('Waits for you', screen.waits)
      await screen.waits.getByText('Nothing waits for you.', { exact: true }).waitFor()
    })

    await browser.step('W10 host-live', async () => {
      await browser.go('onboarding', screen.onboarding)
      hostLive = await launchStaff(openingStaff.key)
      hostToken = hostLive.token
      expect(hostLive.intro).toContain('Session introduction for Mira')
      expect(hostLive.intro).toContain('Host')
      expect(hostLive.intro).toContain('Pipeline')
      expect(hostLive.intro).toContain('No accepted directions yet.')
      expect(hostLive.intro).toContain(hostLive.key)
    }, { timeout: 15000 })

    const relation = (name, from, to, kind) => ({
      name, from, to, kind,
      summary: { lead: name + ' relation.', points: ['Keep the handoff explicit.'] },
      handsOver: 'Hand over the current result.', expectsBack: 'Report the checked result.',
    })
    const direction = () => ({
      _tag: 'Direction', name: 'Local walkthrough direction',
      summary: { lead: 'Keep the local result short and checked.', points: ['Every result names the evidence that supports it.'] },
      brief: 'A direction for the local walkthrough.',
      source: { _tag: 'Local' },
      stages: [
        { name: 'Prepare the result', role: writer.key, brief: 'Prepare the result.', where: { _tag: 'Project' } },
        { name: 'Write the result', role: writer.key, brief: 'Write the result.', where: { _tag: 'Project' } },
        { name: 'Check the result', role: pipeline.key, brief: 'Check the result.', where: { _tag: 'Project' } },
      ],
      relations: [
        relation('Hand off', 'Prepare the result', 'Write the result', 'Delegation'),
        relation('Review prepared', 'Prepare the result', 'Check the result', 'Completion'),
        relation('Review written', 'Write the result', 'Check the result', 'Completion'),
        relation('Check completion', 'Check the result', 'Prepare the result', 'Completion'),
      ],
      standards: [{
        _tag: 'Standard', name: 'Local evidence', summary: { lead: 'Show the evidence.', points: ['Each claim cites the file it came from.'] }, brief: 'Show the evidence.', scope: { _tag: 'Everywhere' },
        rules: [
          { _tag: 'Rule', name: 'File exists', brief: 'The result file exists.',
            verification: { _tag: 'Command', text: 'test -f sample.md' },
            knownBreaks: [plainQuote('A break seen before')],
            examples: { holds: [{ _tag: 'MadeUp', text: 'All tests pass.' }],
              breaks: [{ _tag: 'MadeUp', text: 'One test fails.' }] } },
          { _tag: 'Rule', name: 'Clear wording', brief: 'The wording is clear.',
            verification: { _tag: 'Prompt', question: 'Is the wording clear?', source: excerpt('Local first result') },
            knownBreaks: [],
            examples: { holds: [{ _tag: 'MadeUp', text: 'Clear.' }],
              breaks: [{ _tag: 'MadeUp', text: 'Unclear.' }] } },
        ],
      }],
    })

    // One direction column, opened to its owner summary and its sequence thumbnail.
    const directionColumn = async (name = 'Local walkthrough direction') => {
      const column = screen.onboarding.locator('details.col').filter({ hasText: name }).first()
      await column.waitFor()
      if (!(await column.evaluate((element) => element.open))) await column.locator('summary').click()
      return column
    }

    await browser.step('W11 direction-open', async () => {
      await propose('proposal:direction', direction())
      await browser.read((await state()).read)
      const column = screen.onboarding.locator('details.col').filter({ hasText: 'Local walkthrough direction' }).first()
      await browser.visit('Direction', column)
      await column.getByRole('heading', { name: 'Local walkthrough direction', exact: true }).waitFor()
      // The step starts folded, and the sequence is a thumbnail beside the summary.
      expect(await column.evaluate((element) => element.open)).toBe(false)
      await column.locator('summary').click()
      await column.getByText('Keep the local result short and checked.', { exact: true }).waitFor()
      await column.getByText('Every result names the evidence that supports it.', { exact: true }).waitFor()
      await column.getByText('HOW THE WORK RUNS', { exact: true }).waitFor()
      await column.getByRole('img', { name: 'Sequence of Local walkthrough direction' }).waitFor()
    }, { timeout: 15000 })

    await browser.step('W12 direction-details', async () => {
      const column = await directionColumn()
      // The owner sees only the summary and the sequence: no brief, standards, rules, labels,
      // artifacts or facts, and no Accept, Remove or Send back control.
      const text = await column.innerText()
      for (const hidden of ['A direction for the local walkthrough.', 'Show the evidence.', 'Local evidence',
        'File exists', 'Known break', 'Audit trail'])
        expect(text).not.toContain(hidden)
      expect(await screen.onboarding.getByRole('button', { name: 'Accept', exact: true }).count()).toBe(0)
      expect(await screen.onboarding.getByRole('button', { name: 'Remove', exact: true }).count()).toBe(0)
      expect(await screen.onboarding.getByRole('button', { name: 'Send back', exact: true }).count()).toBe(0)
      expect(await screen.onboarding.getByRole('textbox', { name: 'What should change?', exact: true }).count()).toBe(0)
      // The thumbnail opens the same diagram full screen, with the direction's scope marked.
      await column.getByRole('button', { name: 'Enlarge the sequence of Local walkthrough direction', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'How the work runs', exact: true })
      await browser.visit('Direction sequence', dialog)
      await dialog.getByText('Scope of Local walkthrough direction', { exact: true }).waitFor()
      await dialog.getByText('Inside the dashed area is what this direction covers; faded steps belong to the direction named beside them. Blue sends work on, orange brings it back.', { exact: true }).waitFor()
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
    }, { timeout: 15000 })

    await browser.step('W13 direction-send-back', async () => {
      const column = await directionColumn()
      // The page offers no Send back for an onboarding draft; the owner's send back reaches the
      // journal as the checked submission.
      const beforeSendBack = (await state()).read
      await submitOnPage({ line: 'Proposal', key: 'proposal:direction', move: 'sendBack',
        input: { why: 'Mention the local file.' } })
      expect(await screen.onboarding.getByText('Revising', { exact: true }).count()).toBe(0)
      const returned = await ok(['wait', '--on=' + beforeSendBack, '--noguide'], hostToken)
      expect(returned).toContain('Proposal proposal:direction returned')
      expect(returned).toContain('Mention the local file.')
      const revised = { ...direction(), summary: { lead: 'Keep the local result short, checked and named.', points: ['Each result names the file and check that prove it.'] } }
      await submitProposal('proposal:direction', revised)
      await browser.read((await state()).read)
      const revisedColumn = await directionColumn()
      await revisedColumn.getByText('Keep the local result short, checked and named.', { exact: true }).waitFor()
      await revisedColumn.getByText('Each result names the file and check that prove it.', { exact: true }).waitFor()
      expect(await column.innerText()).not.toContain('Revising')
    }, { timeout: 15000 })

    await browser.step('W14 direction-accept', async () => {
      const { version } = await acceptOnPage('proposal:direction')
      const acceptedProposal = (await state()).proposals.find((proposal) => proposal.key === 'proposal:direction')
      accepted = { kind: 'Direction', name: acceptedProposal.subject.value.name,
        number: acceptedProposal.phase.number }
      promptRule = acceptedProposal.subject.value.standards[0].rules[1]
      expect(version).toBe(accepted.number)
    })

    await browser.step('W51 directions', async () => {
      await browser.go('directions', screen.directions)
      await browser.visit('Directions', screen.directions)
      await screen.directions.getByText('Local walkthrough direction', { exact: true }).waitFor()
      await screen.directions.getByText('Accepted · v' + accepted.number, { exact: true }).waitFor()
      const history = screen.directions.getByRole('region', { name: 'Version history' })
      await history.getByText(`v${accepted.number} · Local walkthrough direction`, { exact: true }).waitFor()
      await history.getByText('Onboarding', { exact: true }).waitFor()
      await screen.directions.locator('.review-card').filter({ hasText: 'Local walkthrough direction' }).click()
      const dialog = page.getByRole('dialog', { name: 'Direction', exact: true })
      await dialog.getByText(new RegExp('^Version ' + accepted.number + ' ·', 'u')).waitFor()
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      await browser.go('onboarding', screen.onboarding)
    })

    await browser.step('W20 role-proposal', async () => {
      const role = { _tag: 'Role', name: 'Checker', icon: icon('checker'),
        summary: { lead: 'Checks the result against the direction.', points: ['It names every unmet check.'] },
        introduction: 'Read every result before it is accepted.', duties: ['Check the result'] }
      await propose('proposal:checker', role)
      await browser.read((await state()).read)
      await screen.onboarding.getByRole('button', { name: 'Draft roles', exact: true }).click()
      await screen.onboarding.getByRole('heading', { name: '2. Roles', exact: true }).waitFor()
      const roles = screen.onboarding.locator('section[aria-label="Roles"]')
      const card = roles.locator('.card').filter({ hasText: 'Checker' }).first()
      await card.getByText('Checker', { exact: true }).waitFor()
      await card.getByText('Checks the result against the direction.', { exact: true }).waitFor()
      expect(await card.locator('img.role-icon').getAttribute('src')).toBe(icon('checker'))
      // Role cards carry icon, name and summary only: the staff instruction stays with the host.
      const roleText = await card.innerText()
      expect(roleText).not.toContain('Read every result before it is accepted.')
      expect(await card.getByRole('button').count()).toBe(0)
      expect(await roles.getByRole('button', { name: 'Revise', exact: true }).count()).toBe(0)
      expect(await roles.getByRole('heading', { name: 'What should change?', exact: true }).count()).toBe(0)
      expect(await roles.locator('form').count()).toBe(0)
      const { version } = await acceptOnPage('proposal:checker')
      const project = await state()
      checker = project.roles.work.find((candidate) => candidate.name === 'Checker')
      expect(checker).toMatchObject({ key: 'role:checker' })
      expect(version).toBe(project.proposals.find((proposal) => proposal.key === 'proposal:checker').phase.number)
      await browser.read((await state()).read)
      await roles.getByText('Checks the result against the direction.', { exact: true }).waitFor()
    }, { timeout: 15000 })

    await browser.step('W50a staff-unstaffed', async () => {
      await browser.go('staff', screen.staff)
      await browser.visit('Staff', screen.staff)
      await screen.staff.locator('section[aria-label="Roles"]').waitFor()
      await screen.staff.getByRole('heading', { name: 'Sessions', exact: true }).waitFor()
      await screen.staff.getByRole('heading', { name: 'Review queue', exact: true }).waitFor()
      await screen.staff.getByRole('heading', { name: 'Task groups', exact: true }).waitFor()
      await screen.staff.getByRole('heading', { name: 'Subscriptions', exact: true }).waitFor()
      const checkCard = screen.staff.getByRole('article', { name: 'Role Checker', exact: true })
      await checkCard.getByText('No staff yet', { exact: true }).waitFor()
      await checkCard.getByText('No task yet.', { exact: true }).waitFor()
      const pipelineCard = screen.staff.getByRole('article', { name: 'Role Pipeline', exact: true })
      await pipelineCard.getByText('Mira', { exact: true }).waitFor()
      await pipelineCard.getByText(/Live · pane %/u).waitFor()
      await screen.staff.getByText('No review waits.', { exact: true }).waitFor()
      await screen.staff.getByText('No task group yet.', { exact: true }).waitFor()
      await screen.staff.getByText('No estimate', { exact: false }).first().waitFor()
      await browser.go('onboarding', screen.onboarding)
    })

    await browser.step('W21 responsibility-proposal', async () => {
      const project = await state()
      const pipelineRole = project.roles.pipeline
      // The Staff screen visit remounted Onboarding, so walk to Roles again.
      await screen.onboarding.getByRole('button', { name: 'Draft roles', exact: true }).click()
      await screen.onboarding.getByRole('heading', { name: '2. Roles', exact: true }).waitFor()
      const roles = screen.onboarding.locator('section[aria-label="Roles"]')
      const pipelineCard = roles.locator('.card').filter({ hasText: 'Pipeline' }).first()
      await pipelineCard.getByText('Review raised work', { exact: true }).first().waitFor()
      // Onboarding revisions go through the host; the role cards have no edit control, and the
      // staff instruction is not shown.
      expect(await roles.getByRole('button', { name: 'Revise', exact: true }).count()).toBe(0)
      expect(await roles.getByRole('heading', { name: 'What should change?', exact: true }).count()).toBe(0)
      expect(await roles.locator('form').count()).toBe(0)
      expect(await pipelineCard.innerText()).not.toContain('Read the raised result and its evidence.')
      const responsibility = { _tag: 'Responsibility', role: pipelineRole.key, icon: icon('pipeline-updated'),
        summary: { lead: 'Turns project guidance into checked work and reviews.',
          points: ['Reads the direction first.', 'Checks every result.'] },
        introduction: 'Read the direction, prepare work, and check every result.',
        duties: ['Prepare proposals', 'Check every result'] }
      // A Responsibility proposal opens as the owner, not the host session.
      await submitOnPage({ line: 'Proposal', key: 'proposal:responsibility', move: 'open',
        input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: responsibility } })
      await submitOnPage({ line: 'Proposal', key: 'proposal:responsibility', move: 'submit',
        input: { value: responsibility } })
      let proposal
      const proposalDeadline = Date.now() + 5000
      do {
        proposal = (await state()).proposals.find((candidate) => candidate.subject.value._tag === 'Responsibility')
        if (proposal?.phase._tag === 'WaitingForOwner') break
        await Bun.sleep(50)
      } while (Date.now() < proposalDeadline)
      expect(proposal.phase._tag).toBe('WaitingForOwner')
      expect(proposal.subject.value).toMatchObject({ _tag: 'Responsibility', icon: icon('pipeline-updated') })
      const { version } = await acceptOnPage(proposal.key)
      expect(version).toBe(2)
      const updatedRoles = (await state()).roles
      expect(updatedRoles.pipeline).toMatchObject({ icon: icon('pipeline-updated') })
      await browser.read((await state()).read)
      // The card shows the new summary and icon, never the staff introduction or duties.
      const updated = roles.locator('.card').filter({ hasText: 'Pipeline' }).first()
      await updated.getByText('Turns project guidance into checked work and reviews.', { exact: true }).waitFor()
      await updated.getByText('Reads the direction first.', { exact: true }).waitFor()
      await updated.getByText('Checks every result.', { exact: true }).waitFor()
      const updatedText = await updated.innerText()
      expect(updatedText).not.toContain('Read the direction, prepare work, and check every result.')
      expect(updatedText).not.toContain('Prepare proposals')
      expect(updatedText).not.toContain('Check every result')
      expect(await updated.locator('img.role-icon').getAttribute('src')).toBe(icon('pipeline-updated'))
    }, { timeout: 15000 })

    const staffingPlan = async () => {
      const current = await staffing()
      const firstStored = current.staff.find((staff) => staff.key === openingStaff.key)
      if (!firstStored) throw new Error('Missing the opening staff')
      const { checks: _checks, ...first } = firstStored
      const subscription = current.subscriptions[0]
      const secondKey = 'staff:checker'
      const secondSubscription = { key: 'subscription:checker', account: 'checker',
        plan: 'fixed', usageWindow: 300, sessions: { _tag: 'Unlimited' }, estimate: { _tag: 'NoEstimate' } }
      const second = { _tag: 'Staff', key: secondKey, name: 'Rani', model: 'local-check',
        launch: launch + ' {session}', brief: { _tag: 'None' },
        subagents: { _tag: 'Present', count: 2, model: 'local-check', roles: [checker.key] },
        roles: [checker.key], subscription: secondSubscription.key, why: 'Checks the result independently.' }
      return { plan: { _tag: 'Staffing', staff: [first, second], subscriptions: [subscription, secondSubscription] },
        second, secondSubscription }
    }

    await browser.step('W22 staffing-question', async () => {
      const { plan } = await staffingPlan()
      put('draft.yaml', { line: 'Proposal', key: 'proposal:staffing', move: 'open',
        input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: plan } })
      await apply(['onboard', 'submit', await basis(), '--file=draft.yaml'], hostToken, 'staffing open')
      const question = 'Should the Checker use the same local model?'
      put('question.yaml', { key: 'question:staffing', owner: { _tag: 'Proposal', key: 'proposal:staffing' },
        text: question, expects: { _tag: 'ShortAnswer' } })
      const asked = await apply(['question', 'owner', await basis(), '--file=question.yaml'], hostToken, 'staffing question')
      await browser.read((await state()).read)
      await browser.go('waits', screen.waits)
      await browser.visit('Waits for you', screen.waits)
      await screen.waits.getByText('on Staffing arrangement', { exact: true }).waitFor()
      expect(await waitsText()).toContain('question')
      await browser.go('onboarding', screen.onboarding)
      // An open proposal question sits above the stepper on whatever step is current.
      const askedSection = screen.onboarding.locator('section.onboarding-questions')
      await askedSection.waitFor()
      const card = askedSection.getByRole('article', { name: question, exact: true })
      await card.getByText('Proposal · Staffing', { exact: true }).waitFor()
      await card.getByText('To answer, tell the host.', { exact: true }).waitFor()
      expect(await card.locator('fieldset[disabled]').count()).toBe(1)
      expect(await card.locator('form, input, select, textarea, button').count()).toBe(0)
      await submitOnPage({ line: 'Question', _tag: 'answer', owner: { _tag: 'Proposal', key: 'proposal:staffing' },
        key: 'question:staffing', move: 'answer',
        input: { answer: { _tag: 'ShortAnswer', text: 'Use the local model.' } } })
      await card.waitFor({ state: 'hidden' })
      const reply = await ok(['wait', '--on=' + asked.number, '--noguide'], hostToken)
      expect(reply).toContain('Answer to proposal:staffing/question:staffing')
      expect(reply).toContain('Use the local model.')
    }, { timeout: 15000 })

    await browser.step('W23a staffing-submit', async () => {
      const { plan } = await staffingPlan()
      await submitProposal('proposal:staffing', plan)
      await browser.read((await state()).read)
      await screen.onboarding.getByRole('button', { name: 'Draft roles', exact: true }).click()
      await screen.onboarding.getByRole('heading', { name: '2. Roles', exact: true }).waitFor()
      await screen.onboarding.getByRole('button', { name: 'Draft staff', exact: true }).click()
      await screen.onboarding.getByRole('heading', { name: '3. Staff', exact: true }).waitFor()
      const staffStep = screen.onboarding.locator('.staff-step')
      const cards = staffStep.locator('.sgrid article')
      await cards.first().waitFor()
      expect(await cards.count()).toBe(2)
      // The host is first; the new staff is shown with its checks and no staff editor.
      await cards.first().getByRole('heading', { name: 'Mira', exact: true }).waitFor()
      await cards.first().getByText('Host', { exact: true }).waitFor()
      const rani = staffStep.locator('article.scard').filter({ hasText: 'Rani' })
      await rani.getByRole('heading', { name: 'Rani', exact: true }).waitFor()
      await rani.getByText('Custom instruction', { exact: true }).waitFor()
      await staffStep.getByText(/of 5 checks/u).first().waitFor()
      expect(await staffStep.getByRole('button').count()).toBe(0)
      expect(await staffStep.locator('form, input, select, textarea, button').count()).toBe(0)
      expect(await page.getByRole('button', { name: 'New staff', exact: true }).count()).toBe(0)
      await browser.go('waits', screen.waits)
      await browser.visit('Waits for you', screen.waits)
      expect(await waitsText()).toContain('Accept and activate the onboarding drafts.')
      await screen.waits.getByRole('button', { name: 'Review everything', exact: true }).waitFor()
      await browser.go('onboarding', screen.onboarding)
    }, { timeout: 15000 })

    await browser.step('W23b staffing-accept', async () => {
      await acceptOnPage('proposal:staffing')
      const project = await state()
      const acceptedStaffing = project.proposals.find((proposal) => proposal.key === 'proposal:staffing')
      expect(acceptedStaffing.phase._tag).toBe('Accepted')
      // Reopen Staff from the remounted view-only page; the accepted plan is still the draft
      // the owner sees, with no editable staffing controls.
      await screen.onboarding.getByRole('button', { name: 'Draft roles', exact: true }).click()
      await screen.onboarding.getByRole('heading', { name: '2. Roles', exact: true }).waitFor()
      await screen.onboarding.getByRole('button', { name: 'Draft staff', exact: true }).click()
      await screen.onboarding.getByRole('heading', { name: '3. Staff', exact: true }).waitFor()
      const staffStep = screen.onboarding.locator('.staff-step')
      await staffStep.locator('article.scard').filter({ hasText: 'Mira' }).waitFor()
      await staffStep.locator('article.scard').filter({ hasText: 'Rani' }).waitFor()
      await staffStep.getByText('To add another, tell the host how to start it and any custom instruction', { exact: false }).waitFor()
      expect(await page.locator('section[aria-label="Staffing"]').count()).toBe(0)
      expect(await staffStep.getByLabel('Subagent model for Mira').count()).toBe(0)
      expect(await staffStep.locator('form, input, select, textarea, button').count()).toBe(0)
    })

    await browser.step('W23c staff-view-only', async () => {
      const staffStep = screen.onboarding.locator('.staff-step')
      const cards = staffStep.locator('.sgrid article')
      expect(await cards.count()).toBe(2)
      await cards.first().getByRole('heading', { name: 'Mira', exact: true }).waitFor()
      await cards.first().getByText('Host', { exact: true }).waitFor()
      for (const name of ['New staff', 'Remove staff', 'Add subscription', 'Send the staffing for review'])
        expect(await page.getByRole('button', { name, exact: true }).count()).toBe(0)
      expect(await staffStep.getByRole('button').count()).toBe(0)
      expect(await staffStep.locator('form, input, select, textarea, button').count()).toBe(0)
      expect(await page.getByRole('dialog', { name: 'Add subscription', exact: true }).count()).toBe(0)
    })

    await browser.step('W23d waits-activation', async () => {
      await browser.go('waits', screen.waits)
      await browser.visit('Waits for you', screen.waits)
      const text = await waitsText()
      expect(text).toContain('activation')
      expect(text).toContain('Accept and activate the onboarding drafts.')
      await screen.waits.getByRole('button', { name: 'Review everything', exact: true }).waitFor()
      await browser.go('onboarding', screen.onboarding)
    })

    await browser.step('W50b staff-after-staffing', async () => {
      await browser.go('staff', screen.staff)
      await browser.visit('Staff', screen.staff)
      const checkerCard = screen.staff.getByRole('article', { name: 'Role Checker', exact: true })
      await checkerCard.getByText('Rani', { exact: true }).waitFor()
      await checkerCard.getByText('No session', { exact: true }).waitFor()
      await checkerCard.getByText('No session yet', { exact: true }).waitFor()
      await checkerCard.getByText('2 · local-check · Checker', { exact: true }).waitFor()
      const writerCard = screen.staff.getByRole('article', { name: 'Role Writer', exact: true })
      await writerCard.getByText('Mira', { exact: true }).waitFor()
      await writerCard.getByText('2 · local · Host, Pipeline, Writer', { exact: true }).waitFor()
      await screen.staff.getByText('No review waits.', { exact: true }).waitFor()
      await screen.staff.getByText('No task group yet.', { exact: true }).waitFor()
      expect(await screen.staff.getByText('No estimate', { exact: false }).count()).toBeGreaterThan(0)
      await browser.go('onboarding', screen.onboarding)
    })

    await browser.step('W24 activation', async () => {
      const files = await (await fetch(new URL('api/project/activation-files', url))).json()
      expect(files.length).toBeGreaterThan(0)
      expect(files.some((file) => file.path === 'AGENTS.md')).toBe(true)
      // The view-only stepper walks the drafted steps to the one acceptance.
      await screen.onboarding.getByRole('button', { name: 'Draft roles', exact: true }).click()
      await screen.onboarding.getByRole('heading', { name: '2. Roles', exact: true }).waitFor()
      await screen.onboarding.getByRole('button', { name: 'Draft staff', exact: true }).click()
      await screen.onboarding.getByRole('heading', { name: '3. Staff', exact: true }).waitFor()
      await screen.onboarding.getByRole('button', { name: 'Draft the workflow', exact: true }).click()
      await screen.onboarding.getByRole('heading', { name: '4. Workflow', exact: true }).waitFor()
      // Workflow: role cards with their staff model, relation labels, and the staff sidebar.
      const canvas = screen.onboarding.getByRole('img', { name: 'Workflow: roles and the relations between them' })
      await canvas.waitFor()
      expect(await screen.onboarding.locator('svg[aria-label="Workflow: roles and the relations between them"] g.node').count()).toBe(4)
      await screen.onboarding.getByText('Hand off', { exact: true }).first().waitFor()
      await screen.onboarding.getByText('Staff and their roles', { exact: true }).waitFor()
      expect(await screen.onboarding.locator('.wstep aside .sc').count()).toBe(2)
      expect(await screen.onboarding.getByRole('button', { name: 'Accept all', exact: true }).count()).toBe(0)
      await screen.onboarding.getByRole('button', { name: 'Review everything', exact: true }).click()
      await screen.onboarding.getByRole('heading', { name: '5. Activate', exact: true }).waitFor()
      const activate = screen.onboarding.locator('section[aria-label="Activate"]')
      const counts = activate.locator('[aria-label="Onboarding counts"]')
      expect(await counts.locator('li').count()).toBe(4)
      await counts.getByText('directions', { exact: true }).waitFor()
      await counts.getByText('roles', { exact: true }).waitFor()
      await counts.getByText('staff', { exact: true }).waitFor()
      await counts.getByText('relations', { exact: true }).waitFor()
      await activate.getByText('Activating starts the work.', { exact: true }).waitFor()
      expect(await activate.locator('[aria-label="Approved files"]').count()).toBe(0)
      expect(await activate.locator('[aria-label="Approved artifacts"]').count()).toBe(0)
      expect(await activate.getByRole('button', { name: 'Review activation files', exact: true }).count()).toBe(0)
      await activate.getByRole('button', { name: 'Accept and activate', exact: true }).click()
      // Activation starts work: the page moves to the board and the project is Started with
      // its bound host, with no separate Start work owner control.
      await page.locator('.board-page').waitFor({ timeout: 10000 })
      await screen.board.getByText('No task yet.', { exact: true }).waitFor()
      const hostTokenFile = join(captures, 'host')
      const hostIntroFile = join(captures, 'host.intro')
      const newHostToken = await until(() => existsSync(hostTokenFile) && readFileSync(hostTokenFile, 'utf8').trim(), 'host credential')
      await until(() => existsSync(hostIntroFile), 'host introduction')
      expect((await state()).phase._tag).toBe('Started')
      await page.locator('button[aria-label="Settings"]').click()
      const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
      await settings.getByText('Step · Work is open.', { exact: true }).waitFor({ timeout: 10000 })
      expect(await settings.getByRole('button', { name: 'Start work', exact: true }).count()).toBe(0)
      await page.keyboard.press('Escape')
      await settings.waitFor({ state: 'hidden' })
      expect(readFileSync(hostIntroFile, 'utf8')).toContain('Accepted direction Local walkthrough direction')
      expect(await ok(['wait'], newHostToken)).toContain('Session introduction for Mira')
      secrets.push(newHostToken)
      hostToken = newHostToken
    }, { timeout: 15000 })

    await browser.step('W30 board-empty', async () => {
      await browser.go('board', screen.board)
      await browser.visit('Board', screen.board)
      await screen.board.locator('section[aria-label="Your turn"]').waitFor()
      await screen.board.getByRole('heading', { name: 'Your turn', exact: true }).waitFor()
      await screen.board.getByRole('heading', { name: 'The work', exact: true }).waitFor()
      await screen.board.getByText('Nothing waits on you.', { exact: true }).waitFor()
      await screen.board.getByText('No task yet.', { exact: true }).waitFor()
    })

    await browser.step('W31 first-task', async () => {
      await sendTask({ key: 'task:first', name: 'Local first result', summary: { lead: 'Write the local result', points: ['Write the local result'] }, brief: 'Write the local result',
        stage: 'Write the result', direction: accepted, reviewer: 'role:pipeline',
        labels: [], artifact: { _tag: 'None' }, run: { _tag: 'None' } }, 'first task')
      await browser.read((await state()).read)
      await phase('Local first result', writer.name, 'Sent')
      const card = page.getByRole('article', { name: 'Local first result', exact: true })
      await card.locator('.task-open').click()
      const forLine = await card.locator('p.for').innerText()
      expect(forLine).toContain('stage Write the result')
      expect(forLine).toContain('for Writer')
      expect(forLine).toContain('reviewer Pipeline')
      await card.getByText('Task brief', { exact: true }).click()
      const stages = card.getByRole('list', { name: 'Direction stages' })
      await stages.getByText(/Check the result/u).waitFor()
      expect(await stages.innerText()).not.toContain('reviewer')
      await card.getByText('The result file exists.', { exact: false }).waitFor()
      await card.getByText('The wording is clear.', { exact: false }).waitFor()
    }, { timeout: 15000 })

    await browser.step('W32 task-question', async () => {
      const question = 'Which wording should the first result use?'
      put('question.yaml', { key: 'question:first', owner: { _tag: 'Task', key: 'task:first' },
        text: question, expects: { _tag: 'ShortAnswer' } })
      const asked = await apply(['question', 'owner', await basis(), '--file=question.yaml'], hostToken, 'task question')
      await browser.read((await state()).read)
      const card = screen.board.getByRole('article', { name: question, exact: true })
      await card.getByText('Task · Local first result', { exact: true }).waitFor()
      await card.getByText('To answer, tell the host.', { exact: true }).waitFor()
      expect(await card.locator('fieldset[disabled]').count()).toBe(1)
      expect(await card.locator('form, input, select, textarea, button').count()).toBe(0)
      await browser.go('waits', screen.waits)
      await browser.visit('Waits for you', screen.waits)
      await screen.waits.getByText('on task Local first result', { exact: true }).waitFor()
      await screen.waits.getByText('question', { exact: true }).waitFor()
      await screen.waits.getByRole('article', { name: question, exact: true })
        .getByText('To answer, tell the host.', { exact: true }).waitFor()
      await browser.go('board', screen.board)
      await relay('act:answer-first', { _tag: 'Answer', owner: { _tag: 'Task', key: 'task:first' },
        key: 'question:first', answer: { _tag: 'ShortAnswer', text: 'Use the local wording.' } },
        'The owner chooses the local wording.')
      await card.waitFor({ state: 'hidden' })
      const reply = await ok(['wait', '--on=' + asked.number, '--noguide'], hostToken)
      expect(reply).toContain('Answer to task:first/question:first')
      expect(reply).toContain('Use the local wording.')
      await browser.go('waits', screen.waits)
      await screen.waits.getByText('Nothing waits for you.', { exact: true }).waitFor()
      await browser.go('board', screen.board)
    }, { timeout: 15000 })

    const assignReview = async () => {
      const before = new Set(readdirSync(captures))
      await apply(['wait'], hostToken, 'assign task review')
      const child = await fresh(before)
      const intro = await ok(['wait'], child.token)
      expect(intro).toContain(promptRule.name)
      const lines = intro.split('\n')
      const at = lines.indexOf('Criteria this review checks:')
      const criteria = []
      for (const line of lines.slice(at + 1)) {
        if (!line.startsWith('{')) break
        try { criteria.push(JSON.parse(line)) } catch { break }
      }
      expect(criteria.length).toBeGreaterThan(0)
      return { ...child, criteria }
    }
    const reviewTask = async (task, child, verdict, sample = 'Local first result') => {
      const reviewFacts = { outcomes: child.criteria
        .filter((criterion) => criterion._tag !== 'Rule' || criterion.verification._tag !== 'Command')
        .map((criterion) => ({
          _tag: criterion._tag === 'Direction' ? 'Holds' : verdict,
          criterion,
          evidence: taskEvidence(sample),
        })), findings: [] }
      put('facts.yaml', reviewFacts)
      return apply(['review', task.key, await basis(), '--file=facts.yaml'], child.token, task.key + ' ' + verdict)
    }
    const reportResult = async (task, attempt, answer, found) => {
      writeFileSync(join(dir, 'sample.md'), answer + '\n')
      return report(task.key, { attempt, answer, ...(found ? { found: { _tag: found, evidence: [taskEvidence(answer)] } } : {}),
        files: [{ path: 'sample.md', image: { _tag: 'Present', contents: answer + '\n' }, changed: [{ first: 1, last: 1 }] }] }, task.key + ' result')
    }

    await browser.step('W33a first-work', async () => {
      await report({ key: 'task:first' }, {}, 'first begin')
      await phase('Local first result', writer.name, 'Working')
      const first = page.getByRole('article', { name: 'Local first result', exact: true })
      await first.locator('.task-open').click()
      await first.getByText('Attempt 1', { exact: true }).waitFor()
      await reportResult({ key: 'task:first' }, 1, 'Local first result')
      await phase('Local first result', writer.name, 'Reviewing')
      await browser.go('staff', screen.staff)
      await browser.visit('Staff', screen.staff)
      await screen.staff.getByRole('region', { name: 'Review queue' }).getByText('No review waits.', { exact: true }).waitFor()
      await screen.staff.getByText('No task group yet.', { exact: true }).waitFor()
      await browser.go('board', screen.board)
    }, { timeout: 15000 })

    await browser.step('W33b first-review', async () => {
      const child = await assignReview()
      await phase('Local first result', writer.name, 'Reviewing')
      await reviewTask({ key: 'task:first' }, child, 'Holds')
      await phase('Local first result', writer.name, 'Done')
    }, { timeout: 15000 })

    await browser.step('W33c first-done', async () => {
      const card = page.locator('article.card.task[aria-label="Local first result"]')
      await card.locator('.task-open').click()
      const cardText = await page.evaluate(() => {
        const task = document.querySelector('article.card.task[aria-label="Local first result"]')
        const result = task?.querySelector('section[aria-label="Result"]')
        const board = document.querySelector('.board-page')
        return { card: task?.innerText ?? '', result: result?.innerText ?? '', board: board?.innerText ?? '' }
      })
      expect(cardText.card).toContain('Done')
      expect(cardText.result).toContain('Local first result')
      expect(cardText.card).toContain('File exists · Holds')
      expect(cardText.card).toContain('Local walkthrough direction · Holds')
      expect(cardText.card).toContain('Clear wording · Holds')
      await card.getByText('Earlier results from the journal · 1', { exact: true }).click()
      await card.getByText('Accepted · Reviewed', { exact: true }).waitFor()
      expect(cardText.board).toContain('Nothing waits on you.')
    })

    await browser.step('W34 task-take', async () => {
      await sendTask({ key: 'task:take', name: 'Take the wrong task', summary: { lead: 'Take the wrong local task', points: ['Take the wrong local task'] }, brief: 'Take the wrong local task',
        stage: 'Write the result', direction: accepted, reviewer: 'role:pipeline',
        labels: [], artifact: { _tag: 'None' }, run: { _tag: 'None' } }, 'task take')
      await report({ key: 'task:take' }, {}, 'take begin')
      await report({ key: 'task:take' }, { attempt: 1, reason: 'WrongTask',
        evidence: [taskEvidence('Local first result')] }, 'take raise')
      await phase('Take the wrong task', writer.name, 'Raised')
      const card = await openTaskCard('Take the wrong task')
      const text = await cardText('Take the wrong task')
      expect(text.toLowerCase()).toContain('raised · wrongtask')
      expect(text).toContain('Reported by the work with its evidence.')
      expect(text).toContain('Tell the host what you decide about this raise: drop the task.')
      expect(await detailControls(card)).toBe(0)
      expect(await buttonShown('Take the wrong task', 'Take as is')).toBe(false)
      expect(await buttonShown('Take the wrong task', 'Drop task')).toBe(false)
    }, { timeout: 15000 })

    await browser.step('W35 drop-with-found', async () => {
      const before = await openTaskCard('Take the wrong task')
      expect(await detailControls(before)).toBe(0)
      expect(await screen.board.getByRole('textbox', { name: 'Why drop this task?', exact: true }).count()).toBe(0)
      await relay('act:drop-take', { _tag: 'Drop', task: 'task:take',
        why: 'The sender will prepare a different brief.',
        found: { _tag: 'Partly', evidence: [taskEvidence('Local first result')] } },
        'The owner drops this task; the sender will prepare a different brief.')
      await phase('Take the wrong task', writer.name, 'Dropped')
      const card = await openTaskCard('Take the wrong task')
      const text = await cardText('Take the wrong task')
      expect(text).toContain('The sender will prepare a different brief.')
      expect(text).toContain('Found: Partly')
      expect(text).toContain('Local first result')
      await card.locator('details[aria-label="Relayed acts on this task"] summary').click()
      await card.locator('[id="act:drop-take"]').getByText('Relayed act act:drop-take · Applied', { exact: true }).waitFor()
    }, { timeout: 15000 })

    await browser.step('W36a task-as-is-raise', async () => {
      await sendTask({ key: 'task:as-is', name: 'Finished import', summary: { lead: 'Import the local result', points: ['Import the local result'] }, brief: 'Import the local result',
        stage: 'Write the result', direction: accepted, reviewer: 'role:pipeline',
        labels: [], artifact: { _tag: 'None' }, run: { _tag: 'None' } }, 'task as-is')
      await report({ key: 'task:as-is' }, {}, 'as-is begin')
      await reportResult({ key: 'task:as-is' }, 1, 'Local first result')
      await phase('Finished import', writer.name, 'Reviewing')
      let child = await assignReview()
      await reviewTask({ key: 'task:as-is' }, child, 'Breaks')
      await phase('Finished import', writer.name, 'Working')
      await openTaskCard('Finished import')
      await page.getByRole('article', { name: 'Finished import', exact: true })
        .getByRole('heading', { name: 'Review feedback', exact: true }).waitFor()
      await reportResult({ key: 'task:as-is' }, 1, 'Local first result')
      await phase('Finished import', writer.name, 'Reviewing')
      child = await assignReview()
      await reviewTask({ key: 'task:as-is' }, child, 'Breaks')
      await phase('Finished import', writer.name, 'Raised')
      await openTaskCard('Finished import')
      const text = await cardText('Finished import')
      expect(text.toLowerCase()).toContain('raised · misses')
      expect(text.toLowerCase()).toContain('retained result · attempt 1')
      expect(text).toContain('Tell the host what you decide about this raise: take the result as is, drop the task.')
      const raisedCard = page.getByRole('article', { name: 'Finished import', exact: true })
      expect(await detailControls(raisedCard)).toBe(0)
      expect(await buttonShown('Finished import', 'Take as is')).toBe(false)
      await browser.go('waits', screen.waits)
      await browser.visit('Waits for you', screen.waits)
      const waits = await waitsText()
      expect(waits).toContain('The result missed the rule again · Finished import')
      expect(waits).not.toContain('guidance problem')
      await browser.go('board', screen.board)
    }, { timeout: 15000 })

    await browser.step('W36b task-as-is', async () => {
      const card = await openTaskCard('Finished import')
      expect(await detailControls(card)).toBe(0)
      await relay('act:take-as-is', { _tag: 'TakeAsIs', task: 'task:as-is',
        why: 'The finished example serves the current purpose.' },
        'The owner takes the finished result as is.')
      await phase('Finished import', writer.name, 'Done')
      const done = await openTaskCard('Finished import')
      expect(await cardText('Finished import')).toContain('Taken as is · The finished example serves the current purpose.')
      await done.locator('details[aria-label="Relayed acts on this task"] summary').click()
      await done.locator('[id="act:take-as-is"]').getByText('Relayed act act:take-as-is · Applied', { exact: true }).waitFor()
    })

    await browser.step('W37a task-again-raise', async () => {
      await sendTask({ key: 'task:again', name: 'Retry the import', summary: { lead: 'Retry the local import', points: ['Retry the local import'] }, brief: 'Retry the local import',
        stage: 'Write the result', direction: accepted, reviewer: 'role:pipeline',
        labels: [], artifact: { _tag: 'None' }, run: { _tag: 'None' } }, 'task again')
      await report({ key: 'task:again' }, {}, 'again begin')
      await reportResult({ key: 'task:again' }, 1, 'Local first result')
      await phase('Retry the import', writer.name, 'Reviewing')
      let child = await assignReview()
      await reviewTask({ key: 'task:again' }, child, 'Breaks')
      await phase('Retry the import', writer.name, 'Working')
      await reportResult({ key: 'task:again' }, 1, 'Local first result')
      await phase('Retry the import', writer.name, 'Reviewing')
      child = await assignReview()
      await reviewTask({ key: 'task:again' }, child, 'Breaks')
      await phase('Retry the import', writer.name, 'Raised')
      const assessment = await ok(['wait'], hostToken)
      expect(assessment).toContain('work assess')
      put('assessment.yaml', { missed: 'Staff', why: 'The staff overlooked the rule.' })
      await apply(['assess', 'task:again', await basis(), '--file=assessment.yaml'], hostToken, 'assess again')
      await browser.read((await state()).read)
      const card = await openTaskCard('Retry the import')
      await card.getByText('Missed · Staff · The staff overlooked the rule.', { exact: true }).waitFor()
    }, { timeout: 15000 })

    await browser.step('W37b relayed-try-again', async () => {
      put('act.yaml', { key: 'act:try-again', words: 'The owner asks for one more local attempt.',
        move: { _tag: 'TryAgain', task: 'task:again' } })
      await apply(['act', 'relay', await basis(), '--file=act.yaml'], hostToken, 'relay try again')
      await browser.read((await state()).read)
      await phase('Retry the import', writer.name, 'Sent')
      const card = await openTaskCard('Retry the import')
      // The try-again result is the settled observation of attempt 1; a settled Sent attempt
      // is not announced again, so no observation form opens for it.
      expect(await card.getByRole('region', { name: 'Observation due' }).count()).toBe(0)
      await card.locator('details[aria-label="Relayed acts on this task"] summary').click()
      const act = card.locator('[id="act:try-again"]')
      await act.getByText('Relayed act act:try-again · Applied', { exact: true }).waitFor()
      await act.getByText('Words: The owner asks for one more local attempt.', { exact: true }).waitFor()
      await act.getByText('Applied in event', { exact: false }).waitFor()
      await report({ key: 'task:again' }, {}, 'again second begin')
      await phase('Retry the import', writer.name, 'Working')
      await reportResult({ key: 'task:again' }, 2, 'Local second result')
      await phase('Retry the import', writer.name, 'Reviewing')
      const child = await assignReview()
      await reviewTask({ key: 'task:again' }, child, 'Holds', 'Local second result')
      await phase('Retry the import', writer.name, 'Done')
    }, { timeout: 15000 })

    await browser.step('W38a relay-raise', async () => {
      await sendTask({ key: 'task:relay', name: 'Relay the result', summary: { lead: 'Relay the local result', points: ['Relay the local result'] }, brief: 'Relay the local result',
        stage: 'Write the result', direction: accepted, reviewer: 'role:pipeline',
        labels: [], artifact: { _tag: 'None' }, run: { _tag: 'None' } }, 'task relay')
      await report({ key: 'task:relay' }, {}, 'relay begin')
      await reportResult({ key: 'task:relay' }, 1, 'Local first result')
      await phase('Relay the result', writer.name, 'Reviewing')
      let child = await assignReview()
      await reviewTask({ key: 'task:relay' }, child, 'Breaks')
      await phase('Relay the result', writer.name, 'Working')
      await reportResult({ key: 'task:relay' }, 1, 'Local first result')
      await phase('Relay the result', writer.name, 'Reviewing')
      child = await assignReview()
      await reviewTask({ key: 'task:relay' }, child, 'Breaks')
      await phase('Relay the result', writer.name, 'Raised')
    }, { timeout: 15000 })

    await browser.step('W38b relay-drop', async () => {
      await browser.go('waits', screen.waits)
      await browser.visit('Waits for you', screen.waits)
      const row = screen.waits.locator('ol.waits-list > li').filter({ hasText: 'Relay the result' })
      await row.getByText('Tell the host what you decide: take the result as is, drop the task.', { exact: true }).waitFor()
      expect(await row.locator('form, input, select, textarea, button:has-text("Yes"), button:has-text("No")').count()).toBe(0)
      expect(await screen.waits.getByRole('button', { name: 'Yes', exact: true }).count()).toBe(0)
      expect(await screen.waits.getByRole('button', { name: 'No', exact: true }).count()).toBe(0)
      await relay('act:relay-drop', { _tag: 'Drop', task: 'task:relay',
        why: 'The owner prefers the local sample.',
        found: { _tag: 'Partly', evidence: [taskEvidence('Local first result')] } },
        'The owner stops this task; the sample is enough.')
      await browser.go('board', screen.board)
      await phase('Relay the result', writer.name, 'Dropped')
      await browser.go('waits', screen.waits)
      await browser.visit('Waits for you', screen.waits)
      await screen.waits.getByText('Nothing waits for you.', { exact: true }).waitFor()
      expect(await page.locator('[id="act:relay-drop"]').count()).toBe(0)
    }, { timeout: 15000 })

    await browser.step('W38c relay-applied', async () => {
      await browser.go('board', screen.board)
      const card = await openTaskCard('Relay the result')
      await card.getByText('Found: Partly', { exact: true }).waitFor()
      expect(await detailControls(card)).toBe(0)
      await card.locator('details[aria-label="Relayed acts on this task"] summary').click()
      const act = card.locator('[id="act:relay-drop"]')
      await act.getByText('Relayed act act:relay-drop · Applied', { exact: true }).waitFor()
      await act.getByText('Words: The owner stops this task; the sample is enough.', { exact: true }).waitFor()
      await act.getByText('Move: Drop task task:relay', { exact: true }).waitFor()
      expect(await act.getByRole('button').count()).toBe(0)
    }, { timeout: 15000 })

    await browser.step('W40 split', async () => {
      await browser.go('board', screen.board)
      const part = (key, name, order = { _tag: 'Independent' }) => ({
        task: key, name, summary: { lead: 'Complete the assigned part.', points: ['Complete the assigned part.'] }, brief: 'Complete the assigned part.', stage: 'Write the result', order,
        why: 'This part fits one attempt.', reviewer: 'role:pipeline',
        labels: [], artifact: { _tag: 'None' },
      })
      put('task.yaml', { key: 'task:tree', name: 'Stage partition', summary: { lead: 'Work through the direction in order.', points: ['Work through the direction in order.'] }, brief: 'Work through the direction in order.',
        stage: 'Write the result', direction: accepted, reviewer: 'role:pipeline',
        labels: [], artifact: { _tag: 'None' }, run: { _tag: 'None' },
        partition: { why: 'Separate preparation from the remaining work.',
          reviewFit: 'Review the handoff in one pass.',
          parts: [part('task:prepare', 'Prepare'),
            part('task:write-check', 'Write and check', { _tag: 'Serial', after: ['task:prepare'], needs: 'Finished' })] } })
      await apply(['send', await basis(), '--file=task.yaml'], undefined, 'split')
      await browser.read((await state()).read)
      await phase('Stage partition', writer.name, 'Split')
      await page.locator('ol[aria-label="Current task parts"]').waitFor()
      await phase('Prepare', writer.name, 'Sent')
      const second = await openTaskCard('Write and check')
      await second.getByText('Waiting for the preceding part.', { exact: true }).waitFor()
      await second.getByText('Task brief', { exact: true }).click()
      await second.getByRole('list', { name: 'Direction stages' }).getByText(/Check the result/u).waitFor()
    }, { timeout: 15000 })

    await browser.step('W41 early-start-refused', async () => {
      put('begin.yaml', {})
      const early = await call(['report', 'task:write-check', await basis(), '--file=begin.yaml'], hostToken)
      expect(early.code).toBe(1)
      expect(early.err).toContain('preceding part')
      await browser.read((await state()).read)
      await phase('Write and check', writer.name, 'Sent')
      const second = await openTaskCard('Write and check')
      await second.getByText('Waiting for the preceding part.', { exact: true }).waitFor()
    }, { timeout: 15000 })

    await browser.step('W42a prepare-done', async () => {
      await report({ key: 'task:prepare' }, {}, 'prepare begin')
      await phase('Prepare', writer.name, 'Working')
      await reportResult({ key: 'task:prepare' }, 1, 'Local first result')
      await phase('Prepare', writer.name, 'Reviewing')
      const child = await assignReview()
      await reviewTask({ key: 'task:prepare' }, child, 'Holds')
      await phase('Prepare', writer.name, 'Done')
      await phase('Stage partition', writer.name, 'Split')
      const second = await openTaskCard('Write and check')
      expect(await second.getByText('Waiting for the preceding part.', { exact: true }).count()).toBe(0)
    }, { timeout: 15000 })

    await browser.step('W42b second-part', async () => {
      const second = await openTaskCard('Write and check')
      await second.getByText('Waiting for the preceding part.', { exact: true }).waitFor({ state: 'hidden' })
      await report({ key: 'task:write-check' }, {}, 'write-check begin')
      await phase('Write and check', writer.name, 'Working')
    }, { timeout: 15000 })

    await browser.step('W43a waits-kinds', async () => {
      await browser.go('board', screen.board)
      const question = 'Which local result should the owner keep?'
      put('question.yaml', { key: 'question:waits', owner: { _tag: 'Project' }, text: question,
        expects: { _tag: 'ShortAnswer' } })
      await apply(['question', 'owner', await basis(), '--file=question.yaml'], hostToken, 'project question')
      await sendTask({ key: 'task:waits', name: 'Waits evidence', summary: { lead: 'Show the waits list.', points: ['Show the waits list.'] }, brief: 'Show the waits list.',
        stage: 'Write the result', direction: accepted, reviewer: 'role:pipeline',
        labels: [], artifact: { _tag: 'None' }, run: { _tag: 'None' } }, 'waits task')
      await report({ key: 'task:waits' }, {}, 'waits begin')
      await report({ key: 'task:waits' }, { attempt: 1, reason: 'Interference',
        evidence: [taskEvidence('Local first result')] }, 'waits raise')
      await browser.go('waits', screen.waits)
      await browser.visit('Waits for you', screen.waits)
      const rows = await page.evaluate(() =>
        document.querySelectorAll('section[aria-label="Waits for you"] ol.waits-list > li').length)
      expect(rows).toBe(2)
      const text = await waitsText()
      expect(text).toContain('on the project')
      expect(text).toContain('question')
      expect(text).toContain('Something interfered with the work · Waits evidence')
      expect(text).not.toContain('system problem')
      const badge = await page.evaluate(() => {
        const button = [...document.querySelectorAll('nav[aria-label="Project"] button')]
          .find((one) => one.textContent?.includes('Waits for you'))
        return button?.querySelector('.badge')?.textContent?.trim()
      })
      expect(badge).toBe('2')
    }, { timeout: 15000 })

    await browser.step('W43b waits-resolved', async () => {
      const taskRow = screen.waits.locator('ol.waits-list > li').filter({ hasText: 'Waits evidence' })
      await taskRow.getByRole('button', { name: 'Review the task on the board', exact: true }).click()
      await phase('Waits evidence', writer.name, 'Raised')
      await browser.go('board', screen.board)
      const card = await openTaskCard('Waits evidence')
      const cardBody = await cardText('Waits evidence')
      expect(cardBody).toContain('Tell the host what you decide about this raise')
      expect(await detailControls(card)).toBe(0)
      await relay('act:drop-waits', { _tag: 'Drop', task: 'task:waits',
        why: 'The interference is enough.',
        found: { _tag: 'Partly', evidence: [taskEvidence('Local first result')] } },
        'The owner drops the waiting task; the interference is enough.')
      await phase('Waits evidence', writer.name, 'Dropped')
      await browser.go('waits', screen.waits)
      await browser.visit('Waits for you', screen.waits)
      const question = screen.waits.getByRole('article', { name: 'Which local result should the owner keep?', exact: true })
      await question.getByText('To answer, tell the host.', { exact: true }).waitFor()
      expect(await question.locator('form, input, select, textarea, button').count()).toBe(0)
      await relay('act:answer-waits', { _tag: 'Answer', owner: { _tag: 'Project' },
        key: 'question:waits', answer: { _tag: 'ShortAnswer', text: 'Keep the local result.' } },
        'The owner keeps the local result.')
      await question.waitFor({ state: 'hidden' })
      await screen.waits.getByText('Nothing waits for you.', { exact: true }).waitFor()
      const sidebar = page.getByRole('button', { name: /Waits for you/u })
      expect(await sidebar.locator('.badge').count()).toBe(0)
    }, { timeout: 15000 })

    await browser.step('W52 terminals', async () => {
      await browser.go('terminal', screen.terminals)
      await browser.visit('Terminals', screen.terminals)
      const live = screen.terminals.locator('button.review-card[data-state="Live"]').first()
      await live.waitFor()
      await live.click()
      const dialog = page.getByRole('dialog', { name: /Terminal · Mira/u })
      await browser.visit('Terminal', dialog)
      await dialog.getByText(/pane %/u).waitFor()
      await dialog.getByText(/runs · open/u).waitFor({ timeout: 5000 })
      expect(await dialog.getByRole('button', { name: 'Page up', exact: true }).count()).toBe(0)
      expect(await dialog.getByRole('button', { name: 'Page down', exact: true }).count()).toBe(0)
      expect(await dialog.locator('.term-scroll').count()).toBe(0)
      expect(await dialog.locator('form, input, select').count()).toBe(0)
      expect(await dialog.locator('textarea').evaluateAll((nodes) =>
        nodes.filter((node) => !node.disabled && !node.readOnly).length)).toBe(0)
      await dialog.getByRole('button', { name: 'Fit to box', exact: true }).click()
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      const ended = screen.terminals.locator('button.review-card[data-state="Ended"]').first()
      await ended.waitFor()
      await ended.getByText(/· no address/u).waitFor()
      expect(await ended.isDisabled()).toBe(true)
    })

    await browser.step('W53a settings', async () => {
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
      await browser.visit('Settings', dialog)
      const facts = dialog.locator('[aria-label="Project facts"]')
      const factText = await facts.innerText()
      for (const words of ['Owner', 'the owner', 'Phase', 'Started', 'Read', 'Staffing', 'Accepted · version', 'Settings'])
        expect(factText).toContain(words)
      const tabs = dialog.getByRole('tablist', { name: 'Settings sections' })
      await tabs.getByRole('tab', { name: 'Settings', exact: true }).waitFor()
      await tabs.getByRole('tab', { name: 'Directions', exact: true }).waitFor()
      await tabs.getByRole('tab', { name: 'Agents', exact: true }).waitFor()
      const theme = dialog.getByRole('group', { name: 'Theme', exact: true })
      await theme.getByRole('button', { name: 'Dark', exact: true }).click()
      await expect(theme.getByRole('button', { name: 'Dark', exact: true }).getAttribute('aria-pressed')).resolves.toBe('true')
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')
      await theme.getByRole('button', { name: 'Light', exact: true }).click()
      await expect(theme.getByRole('button', { name: 'Light', exact: true }).getAttribute('aria-pressed')).resolves.toBe('true')
      const sound = dialog.getByRole('checkbox', { name: /Play a sound/u })
      await sound.check()
      expect(await sound.isChecked()).toBe(true)
      await sound.uncheck()
      const settingsSection = dialog.locator('section[aria-label="Project settings"]')
      const settingsText = await settingsSection.innerText()
      for (const words of ['Built-in defaults', 'Retry limit', 'Host wait']) expect(settingsText).toContain(words)
      expect(settingsText).toContain('read-only')
      expect(settingsText).not.toContain('Apply settings')
      expect(settingsText).not.toContain('Send for review')
      expect(await settingsSection.locator('form, input, select, textarea, button').count()).toBe(0)
      const rolesText = await dialog.locator('section[aria-label="Roles"]').innerText()
      for (const words of ['Pipeline', 'responsibility v1', 'Checker', 'responsibility v1']) expect(rolesText).toContain(words)
      const subscriptionsText = await dialog.locator('section[aria-label="Subscriptions"]').innerText()
      expect(subscriptionsText).toContain('fixed · test')
      expect(subscriptionsText).toContain('No estimate')
      expect(await dialog.innerText()).toContain('Step · Work is open.')
    })

    await browser.step('W53b settings-directions-agents', async () => {
      const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
      await dialog.getByRole('tab', { name: 'Directions', exact: true }).click()
      const directions = dialog.getByRole('region', { name: 'Current directions' })
      await directions.getByText('Local walkthrough direction', { exact: true }).waitFor()
      await directions.getByRole('button', { name: 'Open the direction', exact: true }).click()
      const directionDialog = page.getByRole('dialog', { name: 'Direction', exact: true })
      await browser.visit('Direction', directionDialog)
      await directionDialog.getByRole('region', { name: 'Stages' }).waitFor()
      await page.keyboard.press('Escape')
      await directionDialog.waitFor({ state: 'hidden' })
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      const gear = page.getByRole('dialog', { name: 'Settings', exact: true })
      await gear.getByRole('tab', { name: 'Agents', exact: true }).click()
      const agentsSection = gear.locator('section[aria-label="Agents"]')
      const agentsText = await agentsSection.innerText()
      for (const words of ['Mira', 'Rani', 'Session', 'Launch', 'Capacity', 'Subscription', 'No session yet'])
        expect(agentsText).toContain(words)
      expect(await agentsSection.locator('form, input, select, textarea, button').count()).toBe(0)
      await page.keyboard.press('Escape')
      await gear.waitFor({ state: 'hidden' })
    })

    await browser.step('W54 reconnect', async () => {
      await browser.go('board', screen.board)
      await browser.visit('Board', screen.board)
      await page.evaluate(() => { window.__walkthroughNoReload = true })
      const downRead = await browser.readNow()
      process.kill(webPid)
      await until(() => !existsSync(webRecord), 'server shutdown')
      await page.getByText('Project connection unavailable. Reconnecting…', { exact: true }).waitFor()
      await screen.board.getByRole('heading', { name: 'The work', exact: true }).waitFor()
      const externalQuestion = 'Which result did the disconnected owner keep?'
      put('question.yaml', { key: 'question:reconnect', owner: { _tag: 'Project' }, text: externalQuestion,
        expects: { _tag: 'ShortAnswer' } })
      const committed = await ok(['question', 'owner', '--on=' + downRead, '--file=question.yaml'], hostToken)
      const number = Math.max(...[...committed.matchAll(/Committed event (\d+)/gu)].map((match) => Number(match[1])))
      expect(Number.isFinite(number)).toBe(true)
      env.WORK_PORT = url.port
      await ok(['start', '--detach'])
      webPid = JSON.parse(readFileSync(webRecord, 'utf8')).pid
      trackPageServer(db, dir)
      await page.getByText('Project connection unavailable. Reconnecting…', { exact: true }).waitFor({ state: 'hidden' })
      await browser.read(number)
      expect(await browser.readNow()).toBeGreaterThanOrEqual(number)
      await browser.go('waits', screen.waits)
      await browser.visit('Waits for you', screen.waits)
      const externalCard = screen.waits.getByRole('article', { name: externalQuestion, exact: true })
      await externalCard.getByText('To answer, tell the host.', { exact: true }).waitFor()
      expect(await externalCard.locator('form, input, select, textarea, button').count()).toBe(0)
      expect(await page.evaluate(() => window.__walkthroughNoReload)).toBe(true)
    }, { timeout: 15000, allow: [
      // Only the page's event poll may fail while the server is down. A failed snapshot request
      // or any other /api/project request is still an unexpected failure.
      (failure) => failure.kind === 'requestfailed' && failure.url !== undefined &&
        new URL(failure.url).pathname === '/api/project/events',
      (failure) => failure.kind === 'console' &&
        /(ERR_CONNECTION_REFUSED|Failed to fetch|net::ERR_FAILED)/iu.test(failure.detail) &&
        failure.url !== undefined && new URL(failure.url).pathname === '/api/project/events',
    ] })

    await browser.step('W55 live-update', async () => {
      const external = screen.waits.getByRole('article', { name: 'Which result did the disconnected owner keep?', exact: true })
      await external.getByText('To answer, tell the host.', { exact: true }).waitFor()
      expect(await external.locator('form, input, select, textarea, button').count()).toBe(0)
      await relay('act:answer-reconnect', { _tag: 'Answer', owner: { _tag: 'Project' },
        key: 'question:reconnect', answer: { _tag: 'ShortAnswer', text: 'Keep the reconnected result.' } },
        'The owner keeps the reconnected result.')
      await external.waitFor({ state: 'hidden' })
      const question = 'Which result appears live on the waits screen?'
      put('question.yaml', { key: 'question:live', owner: { _tag: 'Project' }, text: question,
        expects: { _tag: 'ShortAnswer' } })
      await apply(['question', 'owner', await basis(), '--file=question.yaml'], hostToken, 'live question')
      await screen.waits.getByText(question, { exact: true }).waitFor()
      expect(await page.evaluate(() => window.__walkthroughNoReload)).toBe(true)
      await browser.go('board', screen.board)
      await sendTask({ key: 'task:live', name: 'Live update task', summary: { lead: 'Appear without a reload', points: ['Appear without a reload'] }, brief: 'Appear without a reload',
        stage: 'Write the result', direction: accepted, reviewer: 'role:pipeline',
        labels: [], artifact: { _tag: 'None' }, run: { _tag: 'None' } }, 'live task')
      await phase('Live update task', writer.name, 'Sent')
      expect(await page.evaluate(() => window.__walkthroughNoReload)).toBe(true)
      await browser.go('waits', screen.waits)
    }, { timeout: 15000 })

    await browser.step('W57 stale-refusal', async () => {
      let held
      let release
      let heldFinished
      const released = new Promise((resolve) => { release = resolve })
      const heldDone = new Promise((resolve) => { heldFinished = resolve })
      const continueRoute = async (route) => {
        try { await route.continue() } catch { /* the page or the unroute already handled it */ }
      }
      await page.route(/\/api\/project\/events\?/u, async (route) => {
        if (held !== undefined) return continueRoute(route)
        held = route
        try {
          await released
        } finally {
          await continueRoute(route)
          heldFinished()
        }
      })
      try {
        await until(() => held !== undefined, 'held page poll')
        const before = await browser.readNow()
        const question = screen.waits.getByRole('article', { name: 'Which result appears live on the waits screen?', exact: true })
        await question.getByText('To answer, tell the host.', { exact: true }).waitFor()
        expect(await question.locator('form, input, select, textarea, button').count()).toBe(0)
        put('act.yaml', { key: 'act:answer-live-first', words: 'The owner answers first.',
          move: { _tag: 'Answer', owner: { _tag: 'Project' }, key: 'question:live',
            answer: { _tag: 'ShortAnswer', text: 'The owner answered first.' } } })
        const answered = await ok(['act', 'relay', '--on=' + before, '--file=act.yaml'], hostToken)
        expect(answered).toContain('Committed event')
        // A stale page submission is refused and the page stays on its held read until the poll
        // resumes; the submission route still allows only Chromium's own 409 console line.
        const stale = await page.evaluate(async ({ endpoint, body }) => {
          const response = await fetch(endpoint, {
            method: 'POST', headers: { origin: location.origin, 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          const payload = await response.json()
          return { status: response.status, code: payload.code }
        }, { endpoint: new URL('api/project/submissions', url).href, body: {
          read: before, line: 'Question', owner: { _tag: 'Project' }, key: 'question:live', move: 'answer',
          input: { answer: { _tag: 'ShortAnswer', text: 'The page answered second.' } },
        } })
        expect(stale.status).toBe(409)
        expect(['WrongMove', 'Stale']).toContain(stale.code)
        await question.getByText('To answer, tell the host.', { exact: true }).waitFor()
        expect(await browser.readNow()).toBe(before)
        release()
        const answeredRead = (await state()).read
        await browser.read(answeredRead)
        await question.waitFor({ state: 'hidden' })
        await screen.waits.getByText('Nothing waits for you.', { exact: true }).waitFor()
      } finally {
        release()
        if (held !== undefined) await heldDone
        await page.unroute(/\/api\/project\/events\?/u).catch(() => {})
      }
    }, { timeout: 15000, allow: [submissionConflict] })

    await browser.step('W56 no-secrets', async () => {
      const committed = await events()
      expect(JSON.stringify(committed)).not.toContain('ARISTOTELES_TOKEN')
      for (const secret of [...secrets, hostLive.token]) {
        expect(JSON.stringify(committed)).not.toContain(secret)
        await browser.noSecret(secret)
        expect(readFileSync(webRecord + '.log', 'utf8')).not.toContain(secret)
      }
      await browser.assertClean()
      const reads = browser.readMarks
      for (let index = 1; index < reads.length; index += 1)
        expect(reads[index]).toBeGreaterThanOrEqual(reads[index - 1])
      for (const required of ['Onboarding', 'Board', 'Staff', 'Directions', 'Waits for you',
        'Terminals', 'Settings', 'Direction', 'Terminal'])
        expect([...browser.visited]).toContain(required)
      console.log('Walkthrough screens', [...browser.visited].join(', '))
      console.log('Walkthrough reads', reads.length, 'events', (await state()).read)
    })

    await browser.step('W58 settle', async () => {
      // Let the 50 ms poll and any last request settle before the final clean assertion.
      await Bun.sleep(300)
      await browser.assertClean()
    })
  } finally {
    // Detach the walkthrough listeners and start closing the browser before anything else, but
    // stop the page server independently of the browser teardown: a stuck browser close must
    // never leave a page server behind.
    const closing = browser?.close().catch(() => {}) ?? Promise.resolve()
    let cleanupError
    try {
      stopPageServer(db, dir)
    } catch (error) {
      cleanupError = error
    } finally {
      try { iconServer?.stop(true) } catch (error) { cleanupError ??= error }
      try {
        Bun.spawnSync([realTmux, '-L', bootstrapSocket(dir), 'kill-server'])
      } catch (error) {
        cleanupError ??= error
      }
      await closing
      try { rmSync(scratch, { recursive: true, force: true }) } catch (error) { cleanupError ??= error }
    }
    if (cleanupError) throw cleanupError
  }
}, 180_000)
