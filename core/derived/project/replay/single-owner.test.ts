// The singleOwner witness: one accountable owner makes every coordination decision, staffing
// is AI staff only, and nobody else can access the project. Each trace action is driven
// against the real engine: a coordination act is a real owner move (proposal accept, settings
// change, start, wide relay, budget decision, end), a person trying to serve a workflow role
// is refused by the staffing schema, and the workflow review is an owner-reviewed stage. The
// mutant lets another Human perform a coordination act; the engine's refusal is the
// disagreement it proves.
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit, type AuthenticatedActor } from '../../../actions/project.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { readOpenProject, observeSession } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  acceptStaffing, cliProposal, evidence, proposeSettings, settingsValue,
} from '../../../../src/store/proposal.probe.ts'
import {
  activateTasks, artifactQuote, draftFor, promptDirection,
} from '../../../../src/store/task.probe.ts'
import {
  create, host, open, owner, pipeline, role, session, staff, staffInput, subscription, withJournal,
} from '../../../../src/store/project.probe.ts'
import { ownerAuthority } from '../../../../src/store/question.probe.ts'
import {
  AiStaff, Direction, Markdown, Name, ProposalKey, Rationale, RelayedActKey, StaffingPlan, TaskKey, hostRole,
  staffOf, taskPromptCriteria,
  type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { readTrace } from './driver.ts'
import { picked, type Plain } from './itf.probe.ts'
import { expectConsistent } from './derivation.probe.ts'

const check = 'singleOwner'
const kinds = ['success', 'fault', 'mutant'] as const
const actOrder = ['Accept', 'Settings', 'Start', 'Relay', 'Budget', 'End'] as const

const maker = role('maker')
const hostStaff = Schema.decodeUnknownSync(AiStaff)({ ...staff, roles: [host.key, pipeline.key, maker.key], subagents: 2 })
const plan: StaffingPlan = {
  staff: new Map([[hostStaff.key, hostStaff]]),
  subscriptions: new Map([[subscription.key, subscription]]),
}
// The direction's stage is reviewed by the owner.
const ownerDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  stages: promptDirection.stages.map((stage) => ({ ...stage, reviewer: { _tag: 'Owner' as const } })),
})

const tagOf = (value: Plain | null): string => {
  if (typeof value === 'string') return value
  if (typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Map) &&
      'tag' in value) return String(value.tag)
  throw new Error('Missing a tag in ' + JSON.stringify(value))
}

type ModelState = {
  readonly staffed: string
  readonly done: number
  readonly actors: readonly string[]
  readonly reviewed: boolean
  readonly refused: readonly number[]
}
const model = (step: { readonly state: unknown }): ModelState => step.state as ModelState

const human = (name: string): AuthenticatedActor =>
  ({ _tag: 'Human', actor: { _tag: 'Human' }, name: Name.make(name) })
const staffActor: AuthenticatedActor = { _tag: 'Staff', session }
const hostActor = (project: Project): AuthenticatedActor => {
  const live = [...project.sessions.values()].find((item) => item._tag === 'Live' && item.staff === hostStaff.key)
  if (live?._tag !== 'Live') throw new Error('Missing the host session')
  return { _tag: 'Host', session: live }
}
const authorityFor = (actor: string): AuthenticatedActor =>
  actor === 'Owner' ? ownerAuthority : actor === 'OtherHuman' ? human('Other') : staffActor
const as = (actor: AuthenticatedActor) =>
  Effect.provideService(Authority, { actor: Effect.succeed(actor) })

const line = (key: Of<typeof TaskKey>) => ({ line: 'Task' as const, key })
const resultAt = (read: Project['read'], key: Of<typeof TaskKey>) => ({
  read, ...line(key), move: 'next' as const,
  input: {
    attempt: 1, summary: 'Result',
    files: [{ path: 'output', image: { _tag: 'Present' as const, contents: '7' }, changed: [{ first: 1, last: 1 }] }],
  },
})
const facts = (project: Project, key: Of<typeof TaskKey>, verdict: 'Holds' | 'Breaks') => {
  const task = project.tasks.get(key)
  if (!task) throw new Error('Missing the stage')
  return {
    outcomes: taskPromptCriteria(project, task).map((criterion) => ({
      _tag: criterion._tag === 'Rule' ? verdict : 'Holds' as const, criterion, evidence: artifactQuote,
    })),
    findings: [],
  }
}

// The owner's Direction proposal stays waiting for the owner; accept is its own act.
const proposeDirection = (journal: Journal, project: Project, key: Of<typeof ProposalKey>) => Effect.gen(function* () {
  const reviewer = staffOf(project, hostRole(project).key)
  const live = [...project.sessions.values()].find((item) => item._tag === 'Live' && item.staff === reviewer?.key)
  if (live?._tag !== 'Live') throw new Error('Missing the host session')
  const at = { line: 'Proposal', key } as const
  const opened = yield* cliProposal(journal, project, { ...at, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: ownerDirection,
  } })
  const submitted = yield* cliProposal(journal, opened.state, { ...at, move: 'submit', input: { value: ownerDirection } })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) throw new Error('Missing the direction proposal')
  const assigned = yield* assignProposalReview(journal, proposal, live, submitted.state.read)
  const reviewed = yield* cliProposal(journal, assigned.state, { ...at, move: 'review',
    input: { facts: evidence('Holds', 'Direction') } },
  { _tag: 'Review', session: live, ...at, queuedIn: proposal.changedIn })
  return { state: reviewed.state, key }
})

for (const kind of kinds) test('single owner witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = (yield* create(journal, [maker])).state
    let project: Project = yield* acceptStaffing(journal, created, plan)
    project = yield* activateTasks(journal, project, ownerDirection)
    // No person serves a workflow role: staffing is AI staff only.
    let staffed = 'Owner'
    let done = 0
    const actors = new Set<string>()
    const refused = new Set<number>()
    let reviewed = false
    let stageKey: Of<typeof TaskKey> | undefined
    const pending = new Map<string, Of<typeof ProposalKey>>()
    const pendingAct = new Map<string, Of<typeof RelayedActKey>>()
    let stepIndex = 0
    let mutantRefused = false

    // One coordination act, by one actor. Returns whether the engine took it.
    const coordinate = (act: string, actor: string) => Effect.gen(function* () {
      const authority = authorityFor(actor)
      // A non-owner is refused for the actor, never for a later phase guard.
      const refusal = (code?: string) => {
        if (actor !== 'Owner') expect(code).toBe('WrongActor')
        refused.add(actor === 'OtherHuman' ? 1 : 2)
      }
      switch (act) {
        case 'Accept':
        case 'Settings':
        case 'Budget': {
          let key = pending.get(act)
          if (key === undefined) {
            if (act === 'Accept') {
              const proposed = yield* proposeDirection(journal, project,
                ProposalKey.make('proposal:single-owner-accept-' + stepIndex))
              project = proposed.state
              key = proposed.key
            } else {
              const proposed = yield* proposeSettings(journal, project,
                act === 'Budget' ? settingsValue(2, 5) : settingsValue(1, 7),
                ProposalKey.make('proposal:single-owner-' + act.toLowerCase() + '-' + stepIndex))
              project = proposed.state
              key = proposed.key
            }
            pending.set(act, key)
          }
          const took = yield* Effect.result(cliProposal(journal, project,
            { line: 'Proposal', key, move: 'accept', input: {} }, authority))
          if (Result.isFailure(took)) { refusal(took.failure.code); return false }
          project = took.success.state
          pending.delete(act)
          done += 1
          actors.add(actor)
          return true
        }
        case 'Start':
        case 'End': {
          // Ending the project is the engine's move once every session is Ended. The
          // mutant's End is driven to the same point so its refusal is the actor's.
          if (act === 'End' && (actor === 'Owner' || kind === 'mutant')) {
            for (const item of [...project.sessions.values()]) {
              if (item._tag === 'Ended') continue
              project = (yield* observeSession(journal, project, item.key, 'Ended')).state
            }
          }
          const took = yield* Effect.result(submit(journal,
            { read: project.read, line: 'Project', move: act === 'Start' ? 'start' : 'end', input: {} }).pipe(as(authority)))
          if (Result.isFailure(took)) { refusal(took.failure.code); return false }
          project = took.success.state
          done += 1
          actors.add(actor)
          return true
        }
        case 'Relay': {
          let key = pendingAct.get(act)
          if (key === undefined) {
            key = RelayedActKey.make('act:single-owner-' + stepIndex)
            const relayed = yield* submit(journal, { read: project.read, line: 'Act', key, move: 'relay',
              input: { words: Markdown.make('End the work.'), move: { _tag: 'End' } } }).pipe(as(hostActor(project)))
            project = relayed.state
            pendingAct.set(act, key)
          }
          const took = yield* Effect.result(submit(journal,
            { read: project.read, line: 'Act', key, move: 'decline',
              input: { why: Rationale.make('Not now.') } }).pipe(as(authority)))
          if (Result.isFailure(took)) { refusal(took.failure.code); return false }
          project = took.success.state
          pendingAct.delete(act)
          done += 1
          actors.add(actor)
          return true
        }
        default: throw new Error('Unknown coordination act: ' + act)
      }
    })

    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    for (const step of trace.states.slice(1)) {
      stepIndex += 1
      if (step.action === '') continue
      switch (step.action) {
        case 'staff': {
          // A person cannot serve a workflow role: the staffing schema refuses the entry.
          const person = tagOf(picked(step.picks.person))
          const attempted = Schema.decodeUnknownResult(StaffingPlan)({
            staff: new Map<unknown, unknown>([
              [hostStaff.key, hostStaff],
              ['staff:person', { _tag: 'Human', key: 'staff:person', name: person === 'Owner' ? 'The owner' : 'Another person', roles: [maker.key] }],
            ]),
            subscriptions: new Map([[subscription.key, subscription]]),
          })
          expect(Result.isFailure(attempted)).toBe(true)
          refused.add(3)
          break
        }
        case 'ownerAct': {
          const took = yield* coordinate(actOrder[done]!, 'Owner')
          expect(took).toBe(true)
          break
        }
        case 'otherAct': {
          const actor = tagOf(picked(step.picks.actor))
          const took = yield* coordinate(actOrder[done]!, actor)
          expect(took).toBe(false)
          if (kind === 'mutant' && actor === 'OtherHuman') mutantRefused = true
          break
        }
        case 'review': {
          if (stageKey === undefined) {
            const key = TaskKey.make('task:single-owner-review')
            const { key: task, ...draft } = draftFor(project, key, host, pipeline)
            const sent = (yield* submit(journal, {
              read: project.read, line: 'Task', key: task, move: 'open',
              input: { _tag: 'Brief', ...draft, reviewer: { _tag: 'Owner' } },
            }).pipe(as({ _tag: 'Host', session }))).state
            const begun = (yield* staffInput(journal, { read: sent.read, ...line(key), move: 'next', input: {} }, session)).state
            const finished = (yield* staffInput(journal, resultAt(begun.read, key), session)).state
            project = (yield* recordTaskCommands(journal, key, finished.read, [])).state
            stageKey = key
          }
          const took = yield* Effect.result(submit(journal, {
            read: project.read, ...line(stageKey), move: 'review',
            input: { facts: facts(project, stageKey, 'Holds') },
          }).pipe(as(ownerAuthority)))
          expect(Result.isSuccess(took)).toBe(true)
          project = Result.getOrThrow(took).state
          reviewed = true
          break
        }
        default: throw new Error('Unknown single owner witness action: ' + step.action)
      }
      if (mutantRefused) break
      const ended = project.phase._tag === 'Ended'
      if (!ended) project = yield* readOpenProject(journal)
      expectConsistent(project)
      const expected = model(step)
      expect(staffed).toBe(expected.staffed)
      expect(done).toBe(expected.done)
      expect([...actors].sort()).toEqual([...expected.actors].sort())
      expect(reviewed).toBe(expected.reviewed)
      expect([...refused].sort((a, b) => a - b)).toEqual([...expected.refused].sort((a, b) => a - b))
      if (ended) break
    }
    if (kind === 'success') {
      expect(done).toBe(6)
      expect(reviewed).toBe(true)
      expect(refused.size).toBe(0)
    }
    if (kind === 'fault') {
      expect([...refused].sort()).toEqual([1, 2, 3])
      expect(done).toBe(6)
      expect(reviewed).toBe(true)
    }
    if (kind === 'mutant') expect(mutantRefused).toBe(true)
  })))))
