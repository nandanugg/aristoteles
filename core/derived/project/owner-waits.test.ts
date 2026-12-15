import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { Authority, submit } from '../../actions/project.ts'
import { ownerWaits, taskProblemWords } from './owner-waits.ts'
import { availableSteps, nextStep } from './next-step.ts'
import { waitKind } from './wait-kind.ts'
import {
  AttemptNumber, boundHostSession, Markdown, ProposalKey, Rationale, RelayedActKey, StaffingPlan, staffedIn, StaffSessionKey,
  QuestionKey, unsettledAttempt, type Project,
} from '../../schema/project.ts'
import { observeSession, startChild } from '../../actions/staff-session.ts'
import {
  create, open, ownerInput, session, staff, staffInput, startSession, subscription, withJournal,
} from '../../../src/store/project.probe.ts'
import { cliQuestion, staffAuthorityOf } from '../../../src/store/question.probe.ts'
import { cliProposal, proposeStaffing, settingsValue } from '../../../src/store/proposal.probe.ts'
import {
  activateTasks, commandOutcomes, promptDirection, reportReview, resultInput, reviewAs, send, taskKey,
  toWorking,
} from '../../../src/store/task.probe.ts'

test('a relayed act applies at once and leaves no owner relay wait', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state, promptDirection)
    const host = boundHostSession(active)
    expect(host?.key).toBe(session.key)
    const sent = (yield* send(journal, active.read)).state
    const key = RelayedActKey.make('act:waits-test')
    const relayed = yield* submit(journal, { read: sent.read, line: 'Act', key,
      move: 'relay', input: { words: Markdown.make('Drop this task.'),
        move: { _tag: 'Drop', task: taskKey, why: Rationale.make('The owner drops it.'), found: { _tag: 'None' } } } })
      .pipe(Effect.provideService(Authority, {
        actor: Effect.succeed({ _tag: 'Host', session: host! } as const),
      }))
    const project = relayed.state as Project
    expect(project.tasks.get(taskKey)?.phase._tag).toBe('Dropped')
    expect(project.acts.get(key)).toMatchObject({ phase: { _tag: 'Applied' }, words: 'Drop this task.' })
    const steps = availableSteps(project, project.owner)
    const waits = ownerWaits(project, project.owner)
    expect(waits.map(({ subject }) => subject._tag)).not.toContain('Act')
    expect(waits.map(({ subject, for: duty }) => ({ subject: subject._tag, duty })))
      .toEqual(steps.map(({ subject, for: duty }) => ({ subject: subject._tag, duty })))
    const next = nextStep(project, project.owner, [])
    if (steps[0]) expect(next).toMatchObject({
      _tag: 'Available', subject: { _tag: steps[0].subject._tag }, for: steps[0].for,
    })
    else expect(next).toEqual({ _tag: 'Awaiting' })
  })))))

test('every open owner question waits, and the next step is the oldest', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state, promptDirection)
    const ask = (read: typeof active.read, key: string, text: string) => staffInput(journal, {
      read, line: 'Question', owner: { _tag: 'Project' },
      key: QuestionKey.make(key), move: 'open',
      input: { to: { _tag: 'Human' }, text: Markdown.make(text), expects: { _tag: 'ShortAnswer' } },
    })
    const first = yield* ask(active.read, 'question:first', 'First question?')
    const second = yield* ask(first.state.read, 'question:second', 'Second question?')
    const project = second.state as Project
    const questions = ownerWaits(project, project.owner)
      .flatMap(({ subject }) => subject._tag === 'Question' ? [subject.question.key] : [])
    expect(questions).toEqual([QuestionKey.make('question:first'), QuestionKey.make('question:second')])
    expect(nextStep(project, project.owner, [])).toMatchObject({
      _tag: 'Available',
      subject: { _tag: 'Question', question: { key: QuestionKey.make('question:first') } },
      for: 'Answer',
    })
  })))))

test('owner waits list carries the activation row once every onboarding proposal is submitted', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const plan = {
      staff: new Map([[staff.key, staff]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    }
    const staffingKey = ProposalKey.make('proposal:onboarding-staffing')
    const draftedStaffing = yield* proposeStaffing(journal, opened.state, plan, staffingKey)
    const staffed = (yield* cliProposal(journal, draftedStaffing.state, {
      line: 'Proposal', key: staffingKey, move: 'submit',
      input: { value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } },
    })).state
    const directionKey = ProposalKey.make('proposal:onboarding-direction')
    const draftedDirection = yield* cliProposal(journal, staffed, {
      line: 'Proposal', key: directionKey, move: 'open',
      input: { subject: { _tag: 'Onboarding' }, value: promptDirection, previous: { _tag: 'None' } },
    })
    const ready = (yield* cliProposal(journal, draftedDirection.state, {
      line: 'Proposal', key: directionKey, move: 'submit', input: { value: promptDirection },
    })).state
    expect(ready.phase._tag).toBe('Onboarding')
    const waits = ownerWaits(ready as Project, ready.owner)
    expect(waits).toHaveLength(1)
    expect(waits[0]).toMatchObject({ subject: { _tag: 'Project' } })
    expect(waitKind(waits[0]!)).toBe('Activation')
    // Activation becomes due when its last gating onboarding draft was submitted, not when the
    // project line last changed.
    const direction = [...ready.proposals.values()].find(({ subject }) => subject.value._tag === 'Direction')
    if (direction?.phase._tag !== 'WaitingForOwner') throw new Error('Missing waiting onboarding direction')
    expect(waits[0]?.changedIn).toBe(direction.changedIn)
  })))))

test('an activation row sorts after a question asked before the last onboarding submission', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const plan = {
      staff: new Map([[staff.key, staff]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    }
    const staffingKey = ProposalKey.make('proposal:onboarding-staffing')
    const draftedStaffing = yield* proposeStaffing(journal, opened.state, plan, staffingKey)
    const staffed = (yield* cliProposal(journal, draftedStaffing.state, {
      line: 'Proposal', key: staffingKey, move: 'submit',
      input: { value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } },
    })).state
    const key = StaffSessionKey.make('session:' + '1'.repeat(32))
    const started = (yield* startSession(journal, staffed, {
      key, staff: staff.key, address: session.address, staffedIn: staffedIn(staffed),
    })).state
    const live = started.sessions.get(key)
    if (live?._tag !== 'Live') throw new Error('Missing live host session')
    const asked = yield* cliQuestion(journal, staffAuthorityOf(live), 'question', 'owner', started.read,
      Bun.YAML.stringify({ key: QuestionKey.make('question:before-activation'), text: 'Before activation?',
        expects: { _tag: 'ShortAnswer' }, owner: { _tag: 'Project' } }))
    const directionKey = ProposalKey.make('proposal:onboarding-direction')
    const draftedDirection = yield* cliProposal(journal, asked.state, {
      line: 'Proposal', key: directionKey, move: 'open',
      input: { subject: { _tag: 'Onboarding' }, value: promptDirection, previous: { _tag: 'None' } },
    })
    const ready = (yield* cliProposal(journal, draftedDirection.state, {
      line: 'Proposal', key: directionKey, move: 'submit', input: { value: promptDirection },
    })).state
    const waits = ownerWaits(ready as Project, ready.owner)
    // The question became due before the direction was submitted, so it stays ahead of the
    // activation row rather than being overtaken by the project line's older event number.
    expect(waits.map(({ subject }) => subject._tag)).toEqual(['Question', 'Project'])
    expect(waits[0]?.changedIn).toBeLessThan(waits[1]!.changedIn)
  })))))

test('an owner-sent unsettled dropped task waits with the finding reason', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const requested = (yield* ownerInput(journal, {
      read: working.state.read, line: 'Task', key: taskKey, move: 'drop',
      input: { why: Rationale.make('The owner stopped it.'), found: { _tag: 'None' } },
    })).state
    const dropped = (yield* observeSession(journal, requested, session.key, 'Ended')).state
    const task = dropped.tasks.get(taskKey)!
    expect(unsettledAttempt(task)).toBe(AttemptNumber.make(1))
    expect(taskProblemWords(task)).toEqual([
      Rationale.make('Attempt 1 has no reported result; its sender reports what it found to settle the drop.'),
    ])
    expect(ownerWaits(dropped, dropped.owner)).toContainEqual(expect.objectContaining({
      subject: { _tag: 'Task', task: expect.objectContaining({ key: taskKey }) },
      for: 'Stop',
    }))
  })))))

for (const [missed, kind] of [['Guidance', 'Guidance'], ['Staff', 'System']] as const)
  test('a raised task is a ' + kind + ' problem when the pipeline says ' + missed, () =>
    withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const working = yield* toWorking(journal, promptDirection, settingsValue(0))
      const reported = yield* staffInput(journal, { ...resultInput(working.state.read), read: working.state.read })
      const entered = yield* commandOutcomes(journal, reported.state.read)
      const assigned = yield* startChild(journal, entered.state, taskKey, session, 'Review')
      const raised = yield* reportReview(journal, assigned.state, 'Breaks', { line: 'Task', key: taskKey },
        reviewAs(assigned.state))
      const assessed = yield* staffInput(journal, {
        read: raised.state.read, line: 'Task', key: taskKey, move: 'assess',
        input: { missed, why: Rationale.make('The pipeline judged the raise.') },
      })
      const waits = ownerWaits(assessed.state, assessed.state.owner)
      const task = waits.find(({ subject }) => subject._tag === 'Task')
      expect(task).toBeDefined()
      expect(task && waitKind(task)).toBe(kind)
      const problem = task?.subject._tag === 'Task' ? task.subject.task : undefined
      expect(problem ? taskProblemWords(problem) : []).toEqual(problem?.phase._tag === 'Raised'
        ? [Rationale.make('the tries ran out'),
          Rationale.make('assessed · ' + (missed === 'Staff' ? 'the staff missed it' : 'the guidance missed it') +
            ' · The pipeline judged the raise.')]
        : [])
    })))))
