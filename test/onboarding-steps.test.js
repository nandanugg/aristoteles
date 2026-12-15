// The W5 onboarding page is view-only: a five-step stepper over the host's drafted
// directions, roles, staff and workflow, then the one acceptance, "Accept and activate".
// Every change goes through the host; the tests below read the page and prove the one
// owner control actually submits the acceptance the engine expects.
import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readOpenProject } from '../core/actions/staff-session.ts'
import {
  Direction, OpeningRole, ProposalKey, ProposalValue, ReadPosition, Staff, StaffingPlan,
} from '../core/schema/project.ts'
import { staffInstructionLabel, staffInstructionWords } from '../adapters/words/project.ts'
import {
  open, owner, ownerInput, session, staff, startFixtureSession, startTestServer, subscription,
  withJournal,
} from '../src/store/project.probe.ts'
import { cliProposal, direction } from '../src/store/proposal.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const privateText = {
  directionBrief: 'PRIVATE DIRECTION BRIEF: the host instruction for the staff',
  stageBrief: 'PRIVATE STAGE BRIEF: only the staff read this',
  standardLead: 'PRIVATE STANDARD SUMMARY LEAD',
  standardPoint: 'PRIVATE STANDARD SUMMARY POINT',
  standardBrief: 'PRIVATE STANDARD BRIEF',
  ruleBrief: 'PRIVATE RULE BRIEF',
  label: 'PrivateLabel',
  artifact: 'PrivateArtifact',
  artifactBrief: 'PRIVATE ARTIFACT BRIEF',
  handsOver: 'PRIVATE RELATION HANDSOVER',
  expectsBack: 'PRIVATE RELATION EXPECTSBACK',
  secondBrief: 'PRIVATE SECOND DIRECTION BRIEF',
  secondStageBrief: 'PRIVATE SECOND STAGE BRIEF',
  secondHandsOver: 'PRIVATE SECOND RELATION HANDSOVER',
  secondExpectsBack: 'PRIVATE SECOND RELATION EXPECTSBACK',
  roleIntroduction: 'PRIVATE ROLE INTRODUCTION',
  roleDuty: 'PRIVATE ROLE DUTY',
  hostIntroduction: 'PRIVATE HOST INTRODUCTION',
  hostDuty: 'PRIVATE HOST DUTY',
  pipelineIntroduction: 'PRIVATE PIPELINE INTRODUCTION',
  pipelineDuty: 'PRIVATE PIPELINE DUTY',
}

const openingRole = (key, name, lead, point, introduction, duty) =>
  Schema.decodeUnknownSync(OpeningRole)({
    key, name, icon: `http://127.0.0.1:1/${name.toLowerCase()}.svg`,
    responsibility: { number: 1, acceptedIn: 1, value: {
      summary: { lead, points: [point] },
      introduction, duties: [duty],
    } },
  })
const hostRole = openingRole('role:host', 'Host', 'Turns the owner’s words into work.',
  'The host opens every task.', privateText.hostIntroduction, privateText.hostDuty)
const pipelineRole = openingRole('role:pipeline', 'Pipeline', 'Judges every raised problem.',
  'The pipeline sends the fix to the right place.', privateText.pipelineIntroduction, privateText.pipelineDuty)

const relationSummary = (lead, point) => ({ lead, points: [point] })

const richDirection = Schema.decodeUnknownSync(Direction)({
  ...direction,
  name: 'Write a document',
  summary: {
    lead: 'Every result names the evidence that supports it.',
    points: [
      'Each result cites the observation behind its claim.',
      'The evidence is written before the result is accepted.',
    ],
  },
  brief: privateText.directionBrief,
  source: { _tag: 'Company', repository: 'https://example.test/directions', commit: 'a'.repeat(40), folder: 'docs' },
  labels: [privateText.label],
  artifacts: [{ name: privateText.artifact, brief: privateText.artifactBrief, access: 'Write', count: 'One' }],
  stages: [
    { name: 'Write', role: 'role:host', brief: privateText.stageBrief, where: { _tag: 'Project' } },
    { name: 'Review', role: 'role:pipeline', brief: privateText.stageBrief, where: { _tag: 'Project' } },
  ],
  relations: [
    {
      name: 'Write completion', from: 'Write', to: 'Review', kind: 'Completion',
      summary: relationSummary('The written document goes to review.', 'The reviewer reads the document.'),
      handsOver: privateText.handsOver, expectsBack: privateText.expectsBack,
    },
    {
      name: 'Review completion', from: 'Review', to: 'Write', kind: 'Completion',
      summary: relationSummary('The review returns to writing.', 'The writer reads the decision.'),
      handsOver: privateText.handsOver, expectsBack: privateText.expectsBack,
    },
    {
      name: 'Next round', from: 'Review', to: 'Write', kind: 'Delegation',
      summary: relationSummary('The next round starts from the review.', 'The writer starts the next revision.'),
      handsOver: privateText.handsOver, expectsBack: privateText.expectsBack,
    },
  ],
  standards: [{
    _tag: 'Standard', name: 'Evidence',
    summary: { lead: privateText.standardLead, points: [privateText.standardPoint] },
    brief: privateText.standardBrief, scope: { _tag: 'Everywhere' },
    rules: [{
      _tag: 'Rule', name: 'Tests pass', brief: privateText.ruleBrief,
      verification: { _tag: 'Command', text: 'bun test' }, knownBreaks: [],
      examples: {
        holds: [{ _tag: 'MadeUp', text: 'All tests pass.' }],
        breaks: [{ _tag: 'MadeUp', text: 'One test fails.' }],
      },
    }],
  }],
})

const secondDirection = Schema.decodeUnknownSync(Direction)({
  ...richDirection,
  name: 'Approve a document',
  summary: {
    lead: 'Only checked work is approved.',
    points: ['The approval names the evidence it read.'],
  },
  brief: privateText.secondBrief,
  labels: [],
  artifacts: [],
  stages: [
    { name: 'Approve', role: 'role:pipeline', brief: privateText.secondStageBrief, where: { _tag: 'Project' } },
    { name: 'Send back', role: 'role:host', brief: privateText.secondStageBrief, where: { _tag: 'Project' } },
  ],
  relations: [{
    name: 'Approval completion', from: 'Approve', to: 'Send back', kind: 'Completion',
    summary: relationSummary('The approval returns to the host.', 'The host reads the decision.'),
    handsOver: privateText.secondHandsOver, expectsBack: privateText.secondExpectsBack,
  }],
  standards: [],
})

const checkerRole = Schema.decodeUnknownSync(ProposalValue)({
  _tag: 'Role', name: 'Checker', icon: 'http://127.0.0.1:1/checker.svg',
  summary: {
    lead: 'Checks every result against the evidence.',
    points: ['It names each unmet rule.', 'It sends a failing result back with feedback.'],
  },
  introduction: privateText.roleIntroduction,
  duties: [privateText.roleDuty],
})

const hostStaff = Schema.decodeUnknownSync(Staff)({
  ...staff,
  key: 'staff:host-one', name: 'Host One', model: 'host-model',
  launch: 'Already running: this is the host session',
  roles: [hostRole.key, pipelineRole.key], brief: { _tag: 'None' },
  subagents: { _tag: 'Present', count: 2, model: 'host-submodel', roles: [hostRole.key, pipelineRole.key] },
  checks: [{ _tag: 'Started' }, { _tag: 'Watched' }],
  why: 'Your voice in the work.',
})
const trialStaff = Schema.decodeUnknownSync(Staff)({
  ...staff,
  key: 'staff:trial', name: 'Trial Two', model: 'trial-model', launch: 'agent --trial',
  roles: ['role:checker'], brief: { _tag: 'Present', text: 'Keep the answer brief.' },
  subagents: { _tag: 'None' },
  checks: [{ _tag: 'Started' }], why: 'Checks the result independently.',
})
const staffingPlan = {
  staff: new Map([[hostStaff.key, hostStaff], [trialStaff.key, trialStaff]]),
  subscriptions: new Map([[subscription.key, subscription]]),
}

// An onboarding draft waits for the owner directly: open and submit append one proposal each.
const waiting = (journal, project, key, value) => Effect.gen(function* () {
  const line = { line: 'Proposal', key: ProposalKey.make(key) }
  const opened = yield* cliProposal(journal, project, {
    ...line, move: 'open',
    input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value },
  })
  const submitted = yield* cliProposal(journal, opened.state, {
    ...line, move: 'submit', input: { value },
  })
  if (!submitted.state.proposals.has(line.key)) throw new Error('Missing proposal ' + key)
  return submitted.state
})

const stepButton = (page, id) => page.locator(`ol.stepper button[data-step="${id}"]`)
const panelHeading = (page) => page.locator('.stephead h2')
const detailsOpen = (locator) => locator.evaluateAll((nodes) => nodes.map((node) => node.open))
const textContent = (locator) => locator.evaluate((node) => node.textContent)

test('the W5 onboarding page is view-only and every owner control is the stepper and one acceptance', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* ownerInput(journal, {
      read: 0, line: 'Project', move: 'open',
      input: {
        owner,
        roles: { host: hostRole, pipeline: pipelineRole, work: [] },
        staff: hostStaff, subscription,
      },
    })
    const openingLive = { ...session, staff: hostStaff.key }
    const live = yield* startFixtureSession(journal, created.state, openingLive)
    let project = yield* waiting(journal, live.state, 'proposal:direction', richDirection)
    project = yield* waiting(journal, project, 'proposal:second-direction', secondDirection)
    project = yield* waiting(journal, project, 'proposal:checker', checkerRole)
    const plan = { _tag: 'Staffing', ...Schema.encodeSync(StaffingPlan)(staffingPlan) }
    project = yield* waiting(journal, project, 'proposal:staffing', plan)

    const workspace = dirname(dirname(path))
    expect(Bun.spawnSync(['git', 'init', '-q', workspace]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', workspace, 'config', 'user.name', owner.name]).exitCode).toBe(0)
    writeFileSync(join(workspace, 'AGENTS.md'), 'Read the approved project instructions.\n')

    const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
    let browser
    let poll
    try {
      browser = yield* Effect.promise(() => openProjectPage(server.url.href))
      const page = browser.page
      yield* Effect.promise(() => browser.read(Number(project.read)))
      yield* Effect.promise(() => page.emulateMedia({ reducedMotion: 'reduce' }))

      yield* Effect.promise(() => page.getByRole('heading', { name: 'Onboarding', exact: true }).waitFor())
      yield* Effect.promise(() => page.locator('header.lean .crumb').waitFor())
      expect(yield* Effect.promise(() => page.getByText('View only · changes go through the host', { exact: false }).count())).toBe(0)
      expect(yield* Effect.promise(() => page.getByText('To change anything, tell the host.', { exact: false }).count())).toBe(0)

      // There is one stepper, never the old role=tab interface, and only the first step is open.
      const stepper = page.locator('ol.stepper')
      yield* Effect.promise(() => stepper.waitFor())
      expect(yield* Effect.promise(() => stepper.locator('li').count())).toBe(5)
      const steps = [
        ['direction', 'Directions', 'What good work looks like'],
        ['roles', 'Roles', 'Who does what'],
        ['staff', 'Staff', 'Who serves each role'],
        ['workflow', 'Workflow', 'How work moves'],
        ['activate', 'Activate', 'Start the project'],
      ]
      for (const [id, title, hint] of steps) {
        const text = yield* Effect.promise(() => stepButton(page, id).innerText())
        expect(text).toContain(title)
        expect(text).toContain(hint)
      }
      expect(yield* Effect.promise(() => page.getByRole('tab').count())).toBe(0)
      expect(yield* Effect.promise(() => stepButton(page, 'direction').getAttribute('aria-current'))).toBe('step')
      expect(yield* Effect.promise(() => stepButton(page, 'direction').isDisabled())).toBe(false)
      for (const id of ['roles', 'staff', 'workflow', 'activate'])
        expect(yield* Effect.promise(() => stepButton(page, id).isDisabled())).toBe(true)
      expect(yield* Effect.promise(() => page.getByRole('button', { name: 'Accept', exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => page.getByRole('button', { name: 'Accept all', exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => page.getByRole('button', { name: 'Send back', exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => page.getByRole('button', { name: 'Revise', exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => page.locator('form').count())).toBe(0)
      expect(yield* Effect.promise(() => page.locator('input, select, textarea').count())).toBe(0)
      expect(yield* Effect.promise(() => panelHeading(page).innerText())).toBe('1. Directions')
      expect(yield* Effect.promise(() => page.locator('.directions-step .sintro').innerText()))
        .toBe('Directions are the principles that guide the work and every result it produces.')

      // Directions start folded; there is no bulk foldbar, and each column summary toggles
      // on its own (with reduced motion respected).
      expect(yield* Effect.promise(() => page.locator('.foldbar').count())).toBe(0)
      expect(yield* Effect.promise(() => page.getByRole('button', { name: 'Open all', exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => page.getByRole('button', { name: 'Fold all', exact: true }).count())).toBe(0)
      let directions = page.locator('details.col')
      expect(yield* Effect.promise(() => directions.count())).toBe(2)
      expect(yield* Effect.promise(() => detailsOpen(directions))).toEqual([false, false])
      const first = directions.first()
      yield* Effect.promise(() => first.locator('summary').click())
      expect(yield* Effect.promise(() => first.evaluate((node) => node.open))).toBe(true)
      expect(yield* Effect.promise(() => detailsOpen(directions))).toEqual([true, false])
      yield* Effect.promise(() => first.locator('summary').click())
      expect(yield* Effect.promise(() => detailsOpen(directions))).toEqual([false, false])
      yield* Effect.promise(() => first.locator('summary').click())
      expect(yield* Effect.promise(() => detailsOpen(directions))).toEqual([true, false])
      const firstText = yield* Effect.promise(() => first.innerText())
      expect(firstText).toContain(richDirection.summary.lead)
      for (const point of richDirection.summary.points) expect(firstText).toContain(point)
      expect(firstText).toContain('Company: https://example.test/directions')
      expect(firstText).toContain('docs')

      // The direction step opens the summary and the sequence, never the owner's brief,
      // standards, rules, labels, artifacts, stage wording or private staff text.
      let content = yield* Effect.promise(() => page.content())
      for (const secret of [
        privateText.directionBrief, privateText.stageBrief, privateText.standardLead,
        privateText.standardPoint, privateText.standardBrief, privateText.ruleBrief,
        privateText.label, privateText.artifact, privateText.artifactBrief,
        privateText.handsOver, privateText.expectsBack, privateText.secondBrief,
        privateText.secondStageBrief, privateText.secondHandsOver, privateText.secondExpectsBack,
        privateText.roleIntroduction, privateText.roleDuty,
        privateText.hostIntroduction, privateText.hostDuty, privateText.pipelineIntroduction,
        privateText.pipelineDuty, hostStaff.name, trialStaff.name, hostStaff.model, trialStaff.model,
      ]) expect(content).not.toContain(secret)

      const enlarge = page.getByRole('button', { name: 'Enlarge the sequence of Write a document', exact: true })
      yield* Effect.promise(() => enlarge.waitFor())
      yield* Effect.promise(() => enlarge.click())
      let dialog = page.getByRole('dialog', { name: 'How the work runs', exact: true })
      yield* Effect.promise(() => dialog.waitFor())
      expect(yield* Effect.promise(() => dialog.evaluate((node) => node.classList.contains('full')))).toBe(true)
      expect(yield* Effect.promise(() => dialog.locator('svg.seq').count())).toBe(1)
      const modalText = yield* Effect.promise(() => dialog.innerText())
      expect(modalText).toContain('Scope of Write a document')
      expect(modalText).toContain('Host')
      expect(modalText).toContain('Pipeline')
      for (const name of ['Write completion', 'Review completion', 'Next round'])
        expect(modalText).toContain(name)
      expect(modalText).not.toContain(privateText.handsOver)
      expect(modalText).not.toContain(privateText.expectsBack)
      yield* Effect.promise(() => page.keyboard.press('Escape'))
      yield* Effect.promise(() => dialog.waitFor({ state: 'hidden' }))
      yield* Effect.promise(() => enlarge.click())
      dialog = page.getByRole('dialog', { name: 'How the work runs', exact: true })
      yield* Effect.promise(() => dialog.waitFor())
      yield* Effect.promise(() => dialog.getByRole('button', { name: 'Close', exact: true }).click())
      yield* Effect.promise(() => dialog.waitFor({ state: 'hidden' }))

      // Draft roles: the owner's one control on this step moves on; it is not an acceptance.
      yield* Effect.promise(() => page.getByRole('button', { name: 'Draft roles', exact: true }).click())
      expect(yield* Effect.promise(() => panelHeading(page).innerText())).toBe('2. Roles')
      expect(yield* Effect.promise(() => stepButton(page, 'roles').getAttribute('aria-current'))).toBe('step')
      expect(yield* Effect.promise(() => stepButton(page, 'roles').isDisabled())).toBe(false)
      expect(yield* Effect.promise(() => page.locator('ol.stepper li.done').count())).toBe(1)

      // Roles: icon or its initial placeholder, name and owner-facing summary only.
      const roleCards = page.locator('.roles-step .card')
      expect(yield* Effect.promise(() => roleCards.count())).toBe(3)
      const roleExpectations = [
        { name: 'Host', summary: hostRole.responsibility.value.summary, initial: 'H' },
        { name: 'Pipeline', summary: pipelineRole.responsibility.value.summary, initial: 'P' },
        { name: 'Checker', summary: checkerRole.summary, initial: 'C' },
      ]
      for (const { name, summary, initial } of roleExpectations) {
        const card = roleCards.filter({ hasText: name }).first()
        expect(yield* Effect.promise(() => card.count())).toBe(1)
        const cardText = yield* Effect.promise(() => card.innerText())
        expect(cardText).toContain(summary.lead)
        for (const point of summary.points)
          expect(yield* Effect.promise(() => card.getByText(point, { exact: true }).count())).toBe(1)
        expect(yield* Effect.promise(() => textContent(card.locator('.role-mark')))).toBe(initial)
      }
      expect(yield* Effect.promise(() => page.locator('.roles-step .role-icon').count())).toBe(3)
      expect(yield* Effect.promise(() => page.locator('.roles-step .role-mark').count())).toBe(3)
      // A broken role icon URL shows the initial placeholder on the same card.
      yield* Effect.promise(() => roleCards.filter({ hasText: 'Checker' }).first()
        .locator('.role-mark').waitFor({ state: 'visible' }))
      expect(yield* Effect.promise(() => page.locator('.roles-step button, .roles-step input, ' +
        '.roles-step select, .roles-step textarea, .roles-step form').count())).toBe(0)
      content = yield* Effect.promise(() => page.content())
      for (const secret of [
        privateText.roleIntroduction, privateText.roleDuty, privateText.hostIntroduction,
        privateText.hostDuty, privateText.pipelineIntroduction, privateText.pipelineDuty,
        hostStaff.name, trialStaff.name, hostStaff.model, trialStaff.model,
      ]) expect(content).not.toContain(secret)

      // Draft staff: the host first, one status pill each and no way to edit staff on the page.
      yield* Effect.promise(() => page.getByRole('button', { name: 'Draft staff', exact: true }).click())
      expect(yield* Effect.promise(() => panelHeading(page).innerText())).toBe('3. Staff')
      const staffSection = page.locator('.staff-step')
      const staffCards = staffSection.locator('.scard')
      expect(yield* Effect.promise(() => staffCards.count())).toBe(2)
      const hostCard = staffCards.first()
      expect(yield* Effect.promise(() => hostCard.getByText('Host', { exact: true }).count())).toBe(1)
      expect(yield* Effect.promise(() => hostCard.locator('h3').innerText())).toBe(hostStaff.name)
      expect(yield* Effect.promise(() => hostCard.innerText())).toContain(hostStaff.launch)
      expect(yield* Effect.promise(() => hostCard.locator('.staff-check-state').innerText())).toBe('2 of 5 checks')
      expect(yield* Effect.promise(() => hostCard.locator('.staff-check-state').getAttribute('title')))
        .toBe('Open checks: Answered, Stopped, Metered')
      const trialCard = staffCards.nth(1)
      expect(yield* Effect.promise(() => trialCard.locator('h3').innerText())).toBe(trialStaff.name)
      expect(yield* Effect.promise(() => trialCard.locator('code.launch').innerText())).toBe(trialStaff.launch)
      expect(yield* Effect.promise(() => trialCard.locator('.staff-check-state').innerText())).toBe('1 of 5 checks')
      expect(yield* Effect.promise(() => trialCard.locator('.staff-check-state').getAttribute('title')))
        .toBe('Open checks: Answered, Watched, Stopped, Metered')
      expect(yield* Effect.promise(() => staffSection.getByText('0 of 5', { exact: false }).count())).toBe(0)
      expect(yield* Effect.promise(() => staffSection.getByText('Starts with', { exact: true }).count())).toBe(2)
      const noneWords = staffInstructionWords(hostStaff)
      const presentWords = staffInstructionWords(trialStaff)
      expect(noneWords).toBe('None')
      expect(presentWords).toBe('Keep the answer brief.')
      expect(yield* Effect.promise(() => staffSection.getByText(staffInstructionLabel, { exact: true }).count())).toBe(2)
      expect(yield* Effect.promise(() => staffSection.getByText(noneWords, { exact: true }).count())).toBe(1)
      expect(yield* Effect.promise(() => hostCard.getByText(staffInstructionLabel, { exact: true }).count())).toBe(1)
      expect(yield* Effect.promise(() => hostCard.getByText(noneWords, { exact: true }).count())).toBe(1)
      expect(yield* Effect.promise(() => trialCard.getByText(staffInstructionLabel, { exact: true }).count())).toBe(1)
      expect(yield* Effect.promise(() => trialCard.getByText(presentWords, { exact: true }).count())).toBe(1)
      expect(yield* Effect.promise(() => trialCard.getByText(noneWords, { exact: true }).count())).toBe(0)
      const howToAdd = yield* Effect.promise(() => staffSection.locator('.howadd').innerText())
      expect(howToAdd).toContain('The host is your first staff member.')
      expect(howToAdd).toContain('tell the host')
      expect(howToAdd).toContain(`${staffInstructionLabel}: keep each answer under 200 lines.`)
      expect(yield* Effect.promise(() => staffSection.locator('button, input, select, textarea, form').count())).toBe(0)

      // Draft the workflow: role cards, relation arrows and the staff sidebar, all read-only.
      yield* Effect.promise(() => page.getByRole('button', { name: 'Draft the workflow', exact: true }).click())
      expect(yield* Effect.promise(() => panelHeading(page).innerText())).toBe('4. Workflow')
      expect(yield* Effect.promise(() => stepButton(page, 'workflow').getAttribute('aria-current'))).toBe('step')
      expect(yield* Effect.promise(() => page.locator('ol.stepper li.done').count())).toBe(3)
      const workflow = page.locator('.wstep')
      yield* Effect.promise(() => workflow.waitFor())
      expect(yield* Effect.promise(() => workflow.locator('g.node').count())).toBe(3)
      const canvas = page.locator('svg.cv')
      const hostNode = canvas.locator('g.node[data-role-key="role:host"]')
      const pipelineNode = canvas.locator('g.node[data-role-key="role:pipeline"]')
      const checkerNode = canvas.locator('g.node[data-role-key="role:checker"]')
      expect(yield* Effect.promise(() => hostNode.getAttribute('aria-label')))
        .toBe('Role Host, host-submodel (subagent)')
      expect(yield* Effect.promise(() => pipelineNode.getAttribute('aria-label')))
        .toBe('Role Pipeline, host-submodel (subagent)')
      expect(yield* Effect.promise(() => checkerNode.getAttribute('aria-label')))
        .toBe('Role Checker, trial-model')
      const canvasText = yield* Effect.promise(() => textContent(canvas))
      expect(canvasText).toContain('host-submodel (subagent)')
      expect(canvasText).toContain('trial-model')
      expect(canvasText).not.toContain(hostStaff.name)
      expect(canvasText).not.toContain(trialStaff.name)

      const relations = canvas.locator('g.rel')
      expect(yield* Effect.promise(() => relations.count())).toBe(4)
      const relationLabels = yield* Effect.promise(() => relations.locator('text').allTextContents())
      for (const name of ['Write completion', 'Review completion', 'Next round', 'Approval completion'])
        expect(relationLabels).toContain(name)
      const boxes = (selector) => page.locator(selector).evaluateAll((nodes) => nodes.map((node) => {
        const rect = node.getBoundingClientRect()
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      }))
      const overlaps = (left, right) =>
        left.x < right.x + right.width && left.x + left.width > right.x &&
        left.y < right.y + right.height && left.y + left.height > right.y
      const pills = yield* Effect.promise(() => boxes('svg.cv g.rel rect.pill'))
      for (let i = 0; i < pills.length; i += 1)
        for (let j = i + 1; j < pills.length; j += 1)
          expect(overlaps(pills[i], pills[j])).toBe(false)
      const cards = yield* Effect.promise(() => boxes('svg.cv g.node rect.bg'))
      for (const pill of pills) for (const card of cards) expect(overlaps(pill, card)).toBe(false)

      // Hovering a role or relation shows only its human summary.
      const tip = page.locator('.onboarding-tip')
      const tipBox = () => tip.evaluate((node) => {
        const rect = node.getBoundingClientRect()
        return {
          left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
          width: rect.width, height: rect.height,
        }
      })
      const settle = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())))
      const viewport = yield* Effect.promise(() => page.evaluate(() => ({
        width: window.innerWidth, height: window.innerHeight,
      })))
      const hostBounds = yield* Effect.promise(() => hostNode.boundingBox())
      const cursorX = hostBounds.x + hostBounds.width / 2
      const cursorY = hostBounds.y + hostBounds.height * 0.6
      yield* Effect.promise(() => page.mouse.move(cursorX, cursorY))
      yield* Effect.promise(() => tip.waitFor({ state: 'visible' }))
      yield* Effect.promise(() => settle())
      let tipText = yield* Effect.promise(() => tip.innerText())
      expect(tipText).toContain('Role · Host')
      expect(tipText).toContain(hostRole.responsibility.value.summary.lead)
      for (const point of hostRole.responsibility.value.summary.points) expect(tipText).toContain(point)
      for (const secret of [
        privateText.directionBrief, privateText.standardLead, privateText.roleIntroduction,
        privateText.roleDuty, privateText.hostIntroduction, privateText.hostDuty,
        privateText.pipelineIntroduction, privateText.pipelineDuty,
      ]) expect(tipText).not.toContain(secret)
      const tipBounds = yield* Effect.promise(() => tipBox())
      // There is room above the cursor: the tooltip sits 14px above it, clamped in the viewport.
      expect(cursorY - tipBounds.height - 14).toBeGreaterThanOrEqual(8)
      expect(tipBounds.bottom).toBeLessThanOrEqual(cursorY - 14 + 0.5)
      expect(Math.abs(tipBounds.top - (cursorY - tipBounds.height - 14))).toBeLessThanOrEqual(1)
      expect(tipBounds.left).toBeGreaterThanOrEqual(8 - 0.5)
      expect(tipBounds.left + tipBounds.width).toBeLessThanOrEqual(viewport.width - 8 + 0.5)
      // Moving the pointer within the node moves the tooltip with it.
      const moveX = hostBounds.x + hostBounds.width * 0.7
      const moveY = hostBounds.y + hostBounds.height * 0.8
      yield* Effect.promise(() => page.mouse.move(moveX, moveY))
      yield* Effect.promise(() => settle())
      const movedBounds = yield* Effect.promise(() => tipBox())
      expect(Math.abs(movedBounds.top - tipBounds.top)).toBeGreaterThan(4)
      expect(Math.abs(movedBounds.left - tipBounds.left)).toBeGreaterThan(4)
      expect(Math.abs(movedBounds.top - (moveY - movedBounds.height - 14))).toBeLessThanOrEqual(1)
      const expectedLeft = Math.min(Math.max(moveX + 14, 8), viewport.width - movedBounds.width - 8)
      expect(Math.abs(movedBounds.left - expectedLeft)).toBeLessThanOrEqual(1)
      yield* Effect.promise(() => page.keyboard.press('Escape'))
      yield* Effect.promise(() => tip.waitFor({ state: 'hidden' }))

      const writeCompletion = canvas.locator(
        'g.rel[aria-label="Relation Write completion (Completion): Host to Pipeline"]')
      yield* Effect.promise(() => writeCompletion.hover())
      yield* Effect.promise(() => tip.waitFor({ state: 'visible' }))
      tipText = yield* Effect.promise(() => tip.innerText())
      expect(tipText).toContain('Relation · Write completion')
      expect(tipText).toContain('The written document goes to review.')
      expect(tipText).toContain('The reviewer reads the document.')
      expect(tipText).not.toContain(privateText.handsOver)
      expect(tipText).not.toContain(privateText.expectsBack)
      // Near the top edge there is no room above, so the tooltip moves below the cursor.
      yield* Effect.promise(() => writeCompletion.dispatchEvent('pointermove', {
        clientX: 200, clientY: 4, pointerType: 'mouse', bubbles: true,
      }))
      yield* Effect.promise(() => settle())
      let edgeBounds = yield* Effect.promise(() => tipBox())
      expect(Math.abs(edgeBounds.top - (4 + 18))).toBeLessThanOrEqual(1)
      expect(edgeBounds.bottom).toBeLessThanOrEqual(viewport.height - 8 + 0.5)
      // Near the right edge the tooltip clamps so its right edge stays 8px inside the viewport.
      yield* Effect.promise(() => writeCompletion.dispatchEvent('pointermove', {
        clientX: viewport.width - 4, clientY: 300, pointerType: 'mouse', bubbles: true,
      }))
      yield* Effect.promise(() => settle())
      edgeBounds = yield* Effect.promise(() => tipBox())
      expect(edgeBounds.left).toBeGreaterThanOrEqual(8 - 0.5)
      expect(edgeBounds.left + edgeBounds.width).toBeLessThanOrEqual(viewport.width - 8 + 0.5)
      expect(Math.abs(edgeBounds.right - (viewport.width - 8))).toBeLessThanOrEqual(1)
      yield* Effect.promise(() => page.keyboard.press('Escape'))
      yield* Effect.promise(() => tip.waitFor({ state: 'hidden' }))

      const sidebar = workflow.locator('aside')
      expect(yield* Effect.promise(() => sidebar.locator('.bindh').innerText())).toBe('Staff and their roles')
      const staffRows = sidebar.locator('.sc')
      expect(yield* Effect.promise(() => staffRows.count())).toBe(2)
      const hostRowText = yield* Effect.promise(() => staffRows.first().innerText())
      expect(hostRowText).toContain(hostStaff.name)
      expect(hostRowText).toContain('Host')
      expect(hostRowText).toContain('Pipeline')
      expect(hostRowText).toContain('subagent')
      const trialRowText = yield* Effect.promise(() => staffRows.nth(1).innerText())
      expect(trialRowText).toContain(trialStaff.name)
      expect(trialRowText).toContain('Checker')
      expect(trialRowText).not.toContain('subagent')
      expect(yield* Effect.promise(() => workflow.locator('button, input, select, textarea, form').count())).toBe(0)

      // Review everything: the counts match what the steps showed, and the only control is
      // the single acceptance. No artifacts, instruction files or settings are shown.
      yield* Effect.promise(() => page.getByRole('button', { name: 'Review everything', exact: true }).click())
      expect(yield* Effect.promise(() => panelHeading(page).innerText())).toBe('5. Activate')
      expect(yield* Effect.promise(() => stepButton(page, 'activate').getAttribute('aria-current'))).toBe('step')
      expect(yield* Effect.promise(() => page.locator('ol.stepper li.done').count())).toBe(4)
      const activation = page.locator('section[aria-label="Activate"]')
      yield* Effect.promise(() => activation.waitFor())
      const counts = yield* Effect.promise(() => activation.locator('[aria-label="Onboarding counts"] li').evaluateAll(
        (nodes) => nodes.map((node) => [node.querySelector('b').textContent, node.querySelector('span').textContent])))
      expect(counts).toEqual([
        ['2', 'directions'], ['3', 'roles'], ['2', 'staff'], ['4', 'relations'],
      ])
      expect(yield* Effect.promise(() => activation.locator('p.lead').innerText())).toBe('Activating starts the work.')
      const activationText = yield* Effect.promise(() => activation.innerText())
      for (const absent of [
        'Approved artifacts', 'Approved files', 'Review activation files', 'activation files',
        'Settings', 'CLI', staffInstructionLabel, 'AGENTS.md',
        'Read the approved project instructions.', privateText.artifact,
        privateText.directionBrief, privateText.standardLead,
      ]) expect(activationText).not.toContain(absent)
      expect(yield* Effect.promise(() => activation.locator('button').count())).toBe(1)
      const accept = activation.getByRole('button', { name: 'Accept and activate', exact: true })
      expect(yield* Effect.promise(() => accept.isDisabled())).toBe(false)

      // The one owner control submits the acceptance; the journal then holds Project.next,
      // every onboarding draft is accepted and the phase leaves Onboarding.
      yield* Effect.promise(() => accept.click())
      poll = yield* open(path, 'Read')
      let after = yield* readOpenProject(poll)
      for (let attempt = 0; attempt < 400 && after.phase._tag === 'Onboarding'; attempt += 1) {
        yield* Effect.sleep(25)
        after = yield* readOpenProject(poll)
      }
      expect(after.phase._tag).not.toBe('Onboarding')
      const proposals = [...after.proposals.values()]
      expect(proposals.length).toBe(4)
      for (const proposal of proposals) expect(proposal.phase._tag).toBe('Accepted')
      const events = yield* poll.eventsAfter(ReadPosition.make(0))
      const acceptedAt = events.find((event) =>
        event.line === 'Project' && event.move === 'next' && event.from === 'Onboarding')
      expect(acceptedAt).toBeDefined()
      expect(acceptedAt.input.files.map(({ path: file }) => file)).toContain('AGENTS.md')

      // R19: once the project is started the page takes no owner decision; no form or owner
      // control remains in the main views.
      yield* Effect.promise(() => page.waitForFunction((read) =>
        Number(document.querySelector('[data-read]')?.getAttribute('data-read') ?? 0) >= read,
      Number(after.read)))
      expect(yield* Effect.promise(() => page.locator('main form, main input, main select, main textarea').count())).toBe(0)
      for (const name of ['Accept', 'Send back', 'Remove', 'Answer', 'Add budget', 'Take as is', 'Drop'])
        expect(yield* Effect.promise(() => page.locator('main').getByRole('button', { name, exact: true }).count())).toBe(0)
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
  })))), 90_000)
