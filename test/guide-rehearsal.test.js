// Brief 12 §5: a fake host does onboarding from the text `work guide` prints. Every YAML
// input below is taken from a guide block; the test fills only the values the guide says to
// replace. If a step needs a shape or command the guides do not print, extraction fails.
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Effect, Schema } from 'effect'
import { readOpenProject } from '../core/actions/staff-session.ts'
import { projectActivationFiles, projectActivationOperations, resumeProjectActivation } from '../adapters/live/activation.ts'
import { ApprovedFiles, ProposalKey } from '../core/schema/project.ts'
import { open, ownerInput } from '../src/store/project.probe.ts'
import { cliProposal } from '../src/store/proposal.probe.ts'
import { ownerAuthority } from '../src/store/question.probe.ts'
import { stopPageServer, trackPageServer, watchPageServers } from './page-server.ts'

watchPageServers()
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

// An onboarding draft waits for the owner directly; the guide's submit is the whole review.
const submitAndAccept = (journal, project, input, live) => Effect.gen(function* () {
  const staff = { _tag: 'Staff', session: live }
  const line = { line: 'Proposal', key: input.key }
  const opened = yield* cliProposal(journal, project, input, staff)
  const submitted = yield* cliProposal(journal, opened.state,
    { ...line, move: 'submit', input: { value: input.input.value, risk: { _tag: 'None' } } }, staff)
  const proposal = submitted.state.proposals.get(ProposalKey.make(input.key))
  if (proposal?.phase._tag !== 'WaitingForOwner')
    throw new Error('The guide proposal did not reach the owner: ' + input.key)
  return (yield* cliProposal(journal, submitted.state, { ...line, move: 'accept', input: {} }, ownerAuthority)).state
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
      const db = join(dir, '.work', 'test')
      mkdirSync(join(dir, '.work'), { recursive: true })

      const socketName = 'rehearsal-' + Math.random().toString(36).slice(2)
      expect(Bun.spawnSync(['tmux', '-L', socketName, 'new-session', '-d', '-s', 'host', 'sleep', '60']).exitCode).toBe(0)
      const pane = Bun.spawnSync(['tmux', '-L', socketName, 'list-panes', '-F', '#{pane_id}', '-t', 'host'])
        .stdout.toString().trim()
      const socket = Bun.spawnSync(['tmux', '-L', socketName, 'list-panes', '-F', '#{socket_path}', '-t', 'host'])
        .stdout.toString().split('\n')[0]
      const env = { TMUX: socket, TMUX_PANE: pane }
      const opening = block(onboarding, 'Opening')
      opening.owner = { _tag: 'Human' }
      opening.staff.model = 'test-model'
      opening.staff.launch = 'sleep 1'
      writeFileSync(join(dir, 'project.yaml'), Bun.YAML.stringify(opening))
      const checked = run(['onboard', 'check', '--file=project.yaml', '--noguide'], dir, env)
      expect({ code: checked.exitCode, err: checked.stderr.toString() }).toMatchObject({ code: 0 })
      const opened = run(['onboard', 'open', '--project=test', '--file=project.yaml', '--noguide'], dir, env)
      expect({ code: opened.exitCode, err: opened.stderr.toString() }).toMatchObject({ code: 0 })

      // The pasted host runs plain work in its own pane. That is the only setup command the
      // host runs; it reserves and acknowledges itself, and the owner runs nothing.
      const self = run(['session', 'start', '--project=test', '--noguide'], dir, env)
      expect({ code: self.exitCode, err: self.stderr.toString() }).toMatchObject({ code: 0 })
      trackPageServer(db, dir)
      // This rehearsal drives the CLI, not the page. Stop the background page before
      // submitting so its guidance watcher cannot race the rehearsal.
      stopPageServer(db, dir)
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
      const directed = yield* submitAndAccept(journal, started.state, direction, live)
      const staffed = yield* submitAndAccept(journal, directed, plan, live)

      const accepted = [...staffed.proposals.values()].filter(({ phase }) => phase._tag === 'Accepted')
      expect(accepted.map(({ subject }) => subject.value._tag).sort()).toEqual(['Direction', 'Staffing'])

      writeFileSync(join(dir, 'AGENTS.md'), 'Review the local output.\n')
      const approved = yield* projectActivationFiles(dir)
      const activating = yield* ownerInput(journal, {
        read: staffed.read, line: 'Project', move: 'next', input: { files: approved },
      })
      const provider = {
        observe: () => Effect.succeed('Ended'), pane: () => Effect.succeed(null),
        spawn: () => Effect.void, stop: () => Effect.void,
      }
      const ops = projectActivationOperations(dir, journal, provider)
      const resumed = yield* Effect.result(resumeProjectActivation(journal, ops, 'resume'))
      expect((yield* readOpenProject(journal)).phase._tag).toBe('Active')

      // Start work, then rehearse a run/artifact example with the host token already bound
      // to its pane. The guide says to replace the keys, summary, brief, stage, labels,
      // artifact, run, and direction with the project's accepted values.
      const activated = yield* readOpenProject(journal)
      const working = yield* ownerInput(journal, {
        read: activated.read, line: 'Project', move: 'start', input: {},
      })
      const task = block(run(['guide', 'task'], ROOT).stdout.toString(), 'TaskDraft')
      const acceptedDirection = staffed.proposals.get(ProposalKey.make('proposal:direction'))
      if (acceptedDirection?.phase._tag !== 'Accepted') throw new Error('The direction was not accepted')
      Object.assign(task, {
        key: 'task:region',
        summary: { lead: 'Publish the pricing region and its review note.', points: ['Publish the pricing region and its review note.'] }, brief: 'Publish the pricing region and its review note.',
        stage: acceptedDirection.subject.value.stages[0].name,
        direction: {
          kind: 'Direction',
          name: acceptedDirection.subject.value.name,
          number: acceptedDirection.phase.number,
        },
        reviewer: 'role:pipeline',
        labels: [
          { name: 'item', value: 'pricing-region' },
          { name: 'region', value: 'eu' },
        ],
        artifact: { _tag: 'Named', name: 'deliverable', instance: 'pricing-site' },
        run: { _tag: 'None' },
      })
      writeFileSync(join(dir, 'task.yaml'), Bun.YAML.stringify(task))
      const sent = run(['send', '--on=' + String(working.state.read), '--file=task.yaml', '--noguide'], dir,
        { ...env, TMUX: socket, TMUX_PANE: pane, ARISTOTELES_TOKEN: token })
      expect({ code: sent.exitCode, err: sent.stderr.toString() }).toMatchObject({ code: 0 })
      expect(sent.stdout.toString()).toContain('Committed event')
      Bun.spawnSync(['tmux', '-L', socketName, 'kill-server'])
    } finally {
      stopPageServer(join(dir, '.work', 'test'), dir)
      rmSync(dir, { recursive: true, force: true })
    }
  }))), 60_000)

// The workload names stay out of every tracked file outside plan/. The Quint trace test double
// in derivation-conformance.test.ts may keep its own trace-check identifiers.
test('no private workload name appears outside plan/', () => {
  const names = ['Me' + 'tis', 'Demi' + 'urge', 'Dur' + 'ian', 'ora' + 'cle']
  const privateName = new RegExp(names.join('|'), 'giu')
  const binary = /\.(?:gz|png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf|zip|db|sqlite)$/iu
  const allowedFile = 'core/derived/project/replay/derivation-conformance.test.ts'
  const tracked = Bun.spawnSync(['git', 'ls-files'], { cwd: ROOT }).stdout.toString().split('\n')
  const found = []
  for (const path of tracked.filter((file) =>
    file.length > 0 && !file.startsWith('plan/') && !binary.test(file))) {
    const text = readFileSync(join(ROOT, path), 'utf8')
    const scanned = path === allowedFile
      ? text.replaceAll(new RegExp('[A-Za-z_]*' + names[3] + '[A-Za-z_]*', 'giu'), '')
      : text
    for (const match of scanned.matchAll(privateName)) found.push(path + ': ' + match[0])
  }
  expect(found).toEqual([])
})
