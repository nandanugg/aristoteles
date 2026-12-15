import { dirname, join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { Effect, Schema } from 'effect'
import { projectActivationFiles, projectActivationOperations, type ProjectBootstrap } from '../../adapters/live/activation.ts'
import { hostSessionCredentials } from '../../adapters/live/host-session.ts'
import { assignProposalReview } from '../../core/actions/proposal.ts'
import { observeSession } from '../../core/actions/staff-session.ts'
import {
  Address, ApprovedFiles, Name, ProposalKey, Rationale, StaffSessionKey, StaffingPlan, type Of, type Project,
} from '../../core/schema/project.ts'
import type { LaunchNonce } from '../files/credentials.ts'
import type { Journal } from '../../core/services/project.ts'
import { create, open, ownerInput, session, staff, subscription, startFixtureSession } from './project.probe.ts'
import { cliProposal, direction, evidence, proposeStaffing } from './proposal.probe.ts'
import type { Direction } from '../../core/schema/project.ts'

export const approvedText = 'Read the approved project instructions.\n'
export const newerText = 'The owner edited the instructions.\n'
export const hostKey = (number: number) => StaffSessionKey.make('session:' + number.toString(16).padStart(32, '0'))

export const agree = (
  journal: Journal, project: Project, files: Of<typeof ApprovedFiles>, _artifacts: readonly Of<typeof Name>[] = [],
) => ownerInput(journal, { read: project.read, line: 'Project', move: 'next', input: { files } })

export const readyProject = (
  path: string, host = staff, projectDirectory?: Journal['directory'], value: Direction = direction,
) => Effect.gen(function* () {
  const directory = dirname(dirname(path))
  const file = join(directory, 'AGENTS.md')
  writeFileSync(file, approvedText)
  const journal = yield* open(path, 'Create', projectDirectory)
  const project = (yield* create(journal, [], host)).state
  const plan = { staff: new Map([[host.key, host]]), subscriptions: new Map([[subscription.key, subscription]]) }
  const staffingKey = ProposalKey.make('proposal:staffing-' + project.read)
  const draftedStaffing = yield* proposeStaffing(journal, project, plan, staffingKey)
  const staffed = (yield* cliProposal(journal, draftedStaffing.state, {
    line: 'Proposal', key: staffingKey, move: 'submit',
    input: { value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } },
  })).state
  const onboarding = { ...session, key: StaffSessionKey.make('session:onboarding') }
  const live = yield* startFixtureSession(journal, staffed, onboarding)
  const proposalKey = ProposalKey.make('proposal:activation-direction')
  const line = { line: 'Proposal', key: proposalKey } as const
  const drafted = yield* cliProposal(journal, live.state, { line: 'Proposal', key: proposalKey, move: 'open', input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value } })
  const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value } })
  const proposal = submitted.state.proposals.get(proposalKey)
  if (!proposal) throw new Error('Missing activation direction')
  // Onboarding drafts wait for the owner directly; Accept and activate accepts them together.
  let current = submitted.state
  if (proposal.phase._tag === 'Reviewing') {
    const reviewing = yield* assignProposalReview(journal, proposal, onboarding, submitted.state.read)
    const reviewed = yield* cliProposal(journal, reviewing.state, {
      ...line, move: 'review', input: { findings: evidence('Holds'), risk: { _tag: 'Major', why: Rationale.make('The direction changes.') } },
    }, { _tag: 'Review', session: onboarding, ...line, queuedIn: proposal.changedIn })
    current = reviewed.state
  }
  const ready = yield* observeSession(journal, current, onboarding.key, 'Ended')
  const files = yield* projectActivationFiles(directory)
  return { journal, project: ready.state, files, file, directory }
})

export const fakeBootstrap = () => {
  const running = new Set<Of<typeof StaffSessionKey>>()
  const nonces = new Map<Of<typeof StaffSessionKey>, Of<typeof LaunchNonce>>()
  const provider: ProjectBootstrap = {
    observe: (key) => Effect.sync(() => running.has(key) ? 'Running' : 'Ended'),
    pane: (key) => Effect.sync(() => running.has(key) ? { _tag: 'Pane', id: Address.Pane.make('%' + Number.parseInt(key.slice(8), 16)) } as const : null),
    spawn: (key, nonce) => Effect.sync(() => { nonces.set(key, nonce); running.add(key) }),
    stop: (key) => Effect.sync(() => { running.delete(key) }),
  }
  return { provider, running, nonces }
}

export const readyActivation = (path: string, value: Direction = direction) => Effect.gen(function* () {
  const fixture = yield* readyProject(path, staff, undefined, value)
  const bootstrap = fakeBootstrap()
  const operations = projectActivationOperations(fixture.directory, fixture.journal, bootstrap.provider)
  const credentials = hostSessionCredentials(fixture.directory, fixture.journal, bootstrap.provider)
  return { ...fixture, ...bootstrap, operations, credentials }
})
