// Brief 12 §5: a fake host does onboarding from the text `work guide` prints. Every YAML
// input below is taken from a guide block; the test fills only the values the guide says to
// replace. If a step needs a shape or command the guides do not print, extraction fails.
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Effect, Schema } from 'effect'
import { assignProposalReview } from '../core/actions/proposal.ts'
import { readOpenProject } from '../core/actions/staff-session.ts'
import { projectActivationFiles, projectActivationOperations, resumeProjectActivation } from '../adapters/live/activation.ts'
import { ApprovedFiles, ProposalKey, hostRole, staffOf, staffedIn } from '../core/schema/project.ts'
import { open, ownerInput } from '../src/store/project.probe.ts'
import { cliProposal, evidence } from '../src/store/proposal.probe.ts'
import { ownerAuthority } from '../src/store/question.probe.ts'

const bin = resolve(import.meta.dir, '../bin/work.js')
const ROOT = resolve(import.meta.dir, '..')
const run = (args, dir, env = {}) => Bun.spawnSync([process.execPath, bin, ...args], {
  cwd: dir, env: { ...process.env, WORK_DIR: dir, ...env },
})

const yamlBlocks = (text) => [...text.matchAll(/```yaml\n([\s\S]*?)```/gu)]
  .map((match) => ({ body: match[1], value: Bun.YAML.parse(match[1]) }))
const block = (text, schema) => {
  const found = yamlBlocks(text).filter(({ body }) =>
    body.split('\n').some((line) => line.trim() === `# schema: ${schema}`))
  expect(found, 'guide prints a complete ' + schema + ' example').toHaveLength(1)
  return found[0].value
}

const proposal = (value, key) => ({ ...value, key })

const submitAndAccept = (journal, project, input, live, kind) => Effect.gen(function* () {
  const staff = { _tag: 'Staff', session: live }
  const line = { line: 'Proposal', key: input.key }
  const opened = yield* cliProposal(journal, project, input, staff)
  const submitted = yield* cliProposal(journal, opened.state,
    { ...line, move: 'submit', input: { value: input.input.value } }, staff)
  const proposal = submitted.state.proposals.get(ProposalKey.make(input.key))
  if (!proposal) throw new Error('The guide proposal did not open: ' + input.key)
  const assigned = yield* assignProposalReview(journal, proposal, live, submitted.state.read)
  const reviewed = yield* cliProposal(journal, assigned.state,
    { ...line, move: 'review', input: { facts: evidence('Holds', kind) } },
    { _tag: 'Review', session: live, ...line, queuedIn: proposal.changedIn })
  return (yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} }, ownerAuthority)).state
})

test('a fake host onboards using only work guide topics and their examples', () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const onboarding = run(['guide', 'onboarding'], ROOT).stdout.toString()
    const staffing = run(['guide', 'staffing'], ROOT).stdout.toString()
    for (const command of [
      'work onboard open --file=project.yaml', 'work onboard check --file=project.yaml',
      'work onboard submit', 'work session start', 'work session launch',
    ]) expect(onboarding + staffing, command).toContain(command)

    const dir = mkdtempSync(join(tmpdir(), 'guide-rehearsal-'))
    try {
      expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
      expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
      const db = join(dir, '.work', 'journal.db')
      mkdirSync(join(dir, '.work'), { recursive: true })

      const opening = block(onboarding, 'Opening')
      opening.owner = { _tag: 'Human', name: 'Owner' }
      opening.staff.model = 'test-model'
      opening.staff.launch = 'sleep 1'
      writeFileSync(join(dir, 'project.yaml'), Bun.YAML.stringify(opening))
      const env = { ARISTOTELES_DB: db }
      const checked = run(['onboard', 'check', '--file=project.yaml', '--noguide'], dir, env)
      expect({ code: checked.exitCode, err: checked.stderr.toString() }).toMatchObject({ code: 0 })
      const opened = run(['onboard', 'open', '--file=project.yaml', '--noguide'], dir, env)
      expect({ code: opened.exitCode, err: opened.stderr.toString() }).toMatchObject({ code: 0 })

      // The pasted host runs plain work in its own pane. That is the only setup command the
      // host runs; it reserves and acknowledges itself, and the owner runs nothing.
      const socketName = 'rehearsal-' + Math.random().toString(36).slice(2)
      expect(Bun.spawnSync(['tmux', '-L', socketName, 'new-session', '-d', '-s', 'host', 'sleep', '60']).exitCode).toBe(0)
      const pane = Bun.spawnSync(['tmux', '-L', socketName, 'list-panes', '-F', '#{pane_id}', '-t', 'host'])
        .stdout.toString().trim()
      const socket = Bun.spawnSync(['tmux', '-L', socketName, 'list-panes', '-F', '#{socket_path}', '-t', 'host'])
        .stdout.toString().split('\n')[0]
      const self = run(['session', 'start', '--noguide'], dir, { ...env, TMUX: socket, TMUX_PANE: pane })
      expect({ code: self.exitCode, err: self.stderr.toString() }).toMatchObject({ code: 0 })
      expect(self.stdout.toString()).toContain('Host session session:')
      expect(self.stdout.toString()).toContain('ARISTOTELES_TOKEN=run.')
      expect(self.stdout.toString()).not.toContain('work session ack')
      expect(self.stdout.toString()).not.toContain('work session collect')
      const sessionKey = /Host session (session:[a-f0-9]{32})/u.exec(self.stdout.toString())?.[1]
      expect(sessionKey).toBeString()
      const token = /ARISTOTELES_TOKEN=(\S+)/u.exec(self.stdout.toString())?.[1]
      expect(token).toBeString()
      const journal = yield* open(db, 'Create', pathToFileURL(dir))
      const project = yield* readOpenProject(journal)
      const hostStatus = run(['status', '--noguide'], dir,
        { ...env, TMUX: socket, TMUX_PANE: pane, ARISTOTELES_TOKEN: token })
      expect({ code: hostStatus.exitCode, err: hostStatus.stderr.toString() }).toMatchObject({ code: 0 })
      const live = project.sessions.get(sessionKey)
      if (live?._tag !== 'Live') throw new Error('The host session did not become live')
      const started = { state: project }

      const direction = proposal(block(onboarding, 'ProposalSubmission'), 'proposal:direction')
      const plan = proposal(block(staffing, 'ProposalSubmission'), 'proposal:staffing')
      // The guide says to replace the owner's name: a Human staffing entry is the owner.
      for (const member of plan.input.value.staff)
        if (member._tag === 'Human') member.name = opening.owner.name
      const directed = yield* submitAndAccept(journal, started.state, direction, live, 'Direction')
      const staffed = yield* submitAndAccept(journal, directed, plan, live, 'Staffing')

      const accepted = [...staffed.proposals.values()].filter(({ phase }) => phase._tag === 'Accepted')
      expect(accepted.map(({ subject }) => subject.value._tag).sort()).toEqual(['Direction', 'Staffing'])

      writeFileSync(join(dir, 'AGENTS.md'), 'Review the local output.\n')
      const approved = yield* projectActivationFiles(dir)
      const activating = yield* ownerInput(journal, {
        read: staffed.read, line: 'Project', move: 'next', input: { files: approved, targets: [] },
      })
      const provider = {
        observe: () => Effect.succeed('Ended'), pane: () => Effect.succeed(null),
        spawn: () => Effect.void, stop: () => Effect.void,
      }
      const ops = projectActivationOperations(dir, journal, provider)
      const resumed = yield* Effect.result(resumeProjectActivation(journal, ops, 'resume'))
      expect((yield* readOpenProject(journal)).phase._tag).toBe('Active')
      Bun.spawnSync(['tmux', '-L', socketName, 'kill-server'])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }))), 60_000)
