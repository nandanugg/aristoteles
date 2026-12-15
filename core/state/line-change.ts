import {
  actLine, edge, projectLine, proposalLine, questionLine, sessionLine, taskLine,
  type Project, type Projection, type QuestionEvent, type StoredEvent,
} from '../schema/project.ts'

const entriesUnchanged = <K, V>(before: ReadonlyMap<K, V>, after: ReadonlyMap<K, V>, addressed?: K): boolean => {
  if (before === after) return true
  for (const [key, value] of before) if (key !== addressed && after.get(key) !== value) return false
  for (const key of after.keys()) if (key !== addressed && !before.has(key)) return false
  return true
}

const rolesUnchanged = (before: Project['roles'], after: Project['roles']): boolean =>
  before.host === after.host && before.pipeline === after.pipeline &&
  entriesUnchanged(before.work, after.work)

const checkChange = (before: Project, after: Project, event: StoredEvent): boolean => {
  const addressed = event.line === 'Session' && event.move === 'report' && event.input._tag !== 'Reported'
    ? before.sessions.get(event.key)?.staff : undefined
  if (!entriesUnchanged(before.checks, after.checks, addressed)) return false
  if (event.line !== 'Session' || event.move !== 'report' || event.input._tag === 'Reported' || !addressed)
    return addressed === undefined
  const prior = before.checks.get(addressed)?.facts.map(({ _tag }) => _tag) ?? []
  const expected = prior.includes(event.input._tag) ? prior : [...prior, event.input._tag]
  const facts = after.checks.get(addressed)?.facts.map(({ _tag }) => _tag)
  return facts !== undefined && facts.length === expected.length &&
    facts.every((tag, index) => tag === expected[index])
}

const questionChange = (before: Project, after: Project, event: QuestionEvent): boolean => {
  const { owner, key, from, move, number } = event
  let previous = before.questions
  let current = after.questions
  if (owner._tag !== 'Project') {
    const left = owner._tag === 'Task' ? before.tasks.get(owner.key) : before.proposals.get(owner.key)
    const right = owner._tag === 'Task' ? after.tasks.get(owner.key) : after.proposals.get(owner.key)
    if (!left || !right) return false
    const { questions: oldQuestions, ...oldRecord } = left
    const { questions: newQuestions, ...newRecord } = right
    if (Object.keys(oldRecord).length !== Object.keys(newRecord).length ||
        Object.entries(oldRecord).some(([field, value]) => Reflect.get(newRecord, field) !== value)) return false
    previous = oldQuestions
    current = newQuestions
  }
  const question = current.get(key)
  return entriesUnchanged(previous, current, key) && (previous.get(key)?.state._tag ?? null) === from &&
    question?.changedIn === number && edge(questionLine, from ?? 'null', move, question.state._tag) === 'Allowed'
}

export const lineChange = (before: Projection, after: Project, event: StoredEvent): 'Allowed' | 'Blocked' => {
  const { from, number } = event
  if (!before) return event.line === 'Project' && from === null && after.changedIn === number &&
    after.tasks.size === 0 && after.proposals.size === 0 && after.sessions.size === 0 && after.questions.size === 0 &&
    after.acts.size === 0 && after.checks.size === 0 &&
    edge(projectLine, 'null', 'open', after.phase._tag) === 'Allowed' ? 'Allowed' : 'Blocked'

  const questionOwner = event.line === 'Question' ? event.owner : undefined
  if (!entriesUnchanged(before.tasks, after.tasks, event.line === 'Task' ? event.key
      : questionOwner?._tag === 'Task' ? questionOwner.key : undefined) ||
      !entriesUnchanged(before.proposals, after.proposals, event.line === 'Proposal' ? event.key
        : questionOwner?._tag === 'Proposal' ? questionOwner.key : undefined) ||
      !entriesUnchanged(before.sessions, after.sessions, event.line === 'Session' ? event.key : undefined) ||
      !entriesUnchanged(before.acts, after.acts, event.line === 'Act' ? event.key : undefined) ||
      (questionOwner?._tag !== 'Project' && !entriesUnchanged(before.questions, after.questions)))
    return 'Blocked'

  if (event.line !== 'Project' && (before.phase !== after.phase || before.changedIn !== after.changedIn ||
      !rolesUnchanged(before.roles, after.roles) ||
      before.owner !== after.owner || before.openedIn !== after.openedIn ||
      !checkChange(before, after, event))) return 'Blocked'

  switch (event.line) {
    case 'Project':
      return before.phase._tag === from && after.changedIn === number &&
        edge(projectLine, from, event.move, after.phase._tag) === 'Allowed' ? 'Allowed' : 'Blocked'
    case 'Session': {
      const current = after.sessions.get(event.key)
      return (before.sessions.get(event.key)?._tag ?? null) === from && current?.changedIn === number &&
        edge(sessionLine, from ?? 'null', event.move, current._tag) === 'Allowed' ? 'Allowed' : 'Blocked'
    }
    case 'Task': {
      const previous = before.tasks.get(event.key)
      const current = after.tasks.get(event.key)
      return (previous?.phase._tag ?? null) === from && current?.changedIn === number &&
        (previous ? entriesUnchanged(previous.questions, current.questions) : current.questions.size === 0) &&
        edge(taskLine, from ?? 'null', event.move, current.phase._tag) === 'Allowed' ? 'Allowed' : 'Blocked'
    }
    case 'Proposal': {
      const previous = before.proposals.get(event.key)
      const current = after.proposals.get(event.key)
      return (previous?.phase._tag ?? null) === from && current?.changedIn === number &&
        (previous ? entriesUnchanged(previous.questions, current.questions) : current.questions.size === 0) &&
        edge(proposalLine, from ?? 'null', event.move, current.phase._tag) === 'Allowed' ? 'Allowed' : 'Blocked'
    }
    case 'Question': return questionChange(before, after, event) ? 'Allowed' : 'Blocked'
    case 'Act': {
      const previous = before.acts.get(event.key)
      const current = after.acts.get(event.key)
      return (previous?.phase._tag ?? null) === from && current?.changedIn === number &&
        edge(actLine, from ?? 'null', event.move, current.phase._tag) === 'Allowed' ? 'Allowed' : 'Blocked'
    }
  }
}
