import {
  ReadPosition, actorFor, boundHostSession, pipelineStaff, senderOf, staffOfSession, taskReviewStaff, taskRole,
  type LiveSession, type Of, type Project, type StoredEvent,
} from '../../schema/project.ts'

export const lastSessionAct = (session: LiveSession, events: readonly StoredEvent[]): StoredEvent | undefined =>
  events.findLast((event) => event.actor._tag === 'Session' && event.actor.key === session.key &&
    // A review child and an assignment use the session's actor without advancing its read.
    !((event.line === 'Task' || event.line === 'Proposal') && event.from === 'Reviewing'))

export const sessionRead = (
  session: LiveSession, events: readonly StoredEvent[], on?: Of<typeof ReadPosition>,
): Of<typeof ReadPosition> => {
  const reservedIn = events.find((event) =>
    event.line === 'Session' && event.key === session.key && event.from === null)?.number ?? session.startedIn
  return ReadPosition.make(Math.max(reservedIn, on ?? lastSessionAct(session, events)?.read ?? reservedIn))
}

export const sessionUpdates = (
  project: Project, session: LiveSession, events: readonly StoredEvent[], after: Of<typeof ReadPosition>,
): readonly StoredEvent[] => {
  const staff = staffOfSession(project, session)
  if (!staff) return []
  const addressed = (actor: ReturnType<typeof actorFor>) => actor?._tag === 'Staff' && actor.key === staff.key
  const pipeline = pipelineStaff(project)?.key === staff.key
  const boundHost = boundHostSession(project)?.key === session.key
  return events.filter((event) => {
    if (event.number <= after || event.number > project.read) return false
    switch (event.line) {
      case 'Project': {
        if (event.move === 'apply') {
          if (event.input._tag === 'Version') {
            const { version } = event.input
            return version.kind !== 'Role' || pipeline || boundHost ||
              staff.roles.some((role) => String(role) === String(version.name))
          }
          const proposal = event.input._tag === 'Proposal' ? project.proposals.get(event.input.proposal) : undefined
          if (proposal?.phase._tag !== 'Accepted') return false
          const value = proposal.subject.value
          switch (value._tag) {
            case 'Role': {
              const { change } = value
              switch (change._tag) {
                case 'Edited': return staff.roles.includes(change.role)
                case 'Added':
                case 'Removed': return pipeline || boundHost
                default: {
                  const _never: never = change
                  return _never
                }
              }
            }
            case 'Settings': return pipeline || boundHost
            // A direction's artifact change is the whole project's admission basis.
            case 'Direction': return true
            case 'Staffing': return value.staff.has(staff.key) || addressed(actorFor(project, proposal.proposer))
            case 'Contract': return false
            default: {
              const _never: never = value
              return _never
            }
          }
        }
        return event.from === 'Activating' && event.move === 'next' && event.input.session === session.key
      }
      case 'Session':
        return event.key === session.key && (event.from === 'Starting' && event.move === 'next' || event.from === 'Paused' || event.from === 'Live')
      case 'Act': {
        const act = project.acts.get(event.key)
        return !!act && act.relayedBy === session.key
      }
      case 'Question': {
        if (event.from === null) return addressed(event.input.to)
        const { owner, key } = event
        const questions = owner._tag === 'Project' ? project.questions : owner._tag === 'Proposal'
          ? project.proposals.get(owner.key)?.questions : project.tasks.get(owner.key)?.questions
        const question = questions?.get(key)
        return !!question && addressed(question.from)
      }
      case 'Proposal': {
        const proposal = project.proposals.get(event.key)
        if (!proposal) return false
        if (proposal.subject._tag === 'Contract' && proposal.phase._tag === 'Accepted' &&
            event.from === 'Reviewing' && event.move === 'next') {
          const parent = project.tasks.get(proposal.subject.parent)
          return !!parent && (staff.roles.includes(taskRole(parent)) ||
            (parent.work._tag === 'Parent' && parent.work.partition.parts.some(({ task: part }) => {
              const child = project.tasks.get(part)
              return child !== undefined && staff.roles.includes(taskRole(child))
            })))
        }
        if (proposal.subject._tag === 'Fix' && pipeline && (event.move === 'submit' || event.move === 'sendBack' ||
            event.move === 'remove' || event.move === 'accept' || event.move === 'release')) return true
        if (event.from === 'WaitingForOwner' && event.move === 'accept')
          return proposal.phase._tag === 'Accepted' && proposal.subject.value._tag === 'Direction'
        if (event.from === 'Reviewing' && event.move === 'assign')
          return event.actor._tag === 'Session' && event.actor.key === session.key
        return (event.move === 'sendBack' || event.move === 'remove') && addressed(actorFor(project, proposal.proposer))
      }
      case 'Task': {
        const task = project.tasks.get(event.key)
        if (!task) return false
        if (event.from === 'Reviewing' && event.move === 'assign')
          return event.actor._tag === 'Session' && event.actor.key === session.key
        const assignee = staff.roles.includes(taskRole(task))
        const sender = senderOf(project, task)
        const sentBy = sender?._tag === 'Staff' && sender.key === staff.key
        if (event.from === null)
          return assignee || sentBy || (boundHost && event.input._tag === 'Partition')
        if (event.move === 'split' || event.move === 'joinParts' || event.move === 'redistribute')
          return assignee || sentBy || boundHost
        if (event.move === 'drop' || event.move === 'stop' || event.move === 'stopped' || event.move === 'close')
          return assignee || sentBy || boundHost || taskReviewStaff(project, task)?.key === staff.key
        if (event.from === 'Done' && event.move === 'back') return assignee || sentBy || boundHost
        if (event.from === 'ReadyToReview' && event.move === 'recheck')
          return assignee || sentBy || boundHost || taskReviewStaff(project, task)?.key === staff.key
        if (event.from === 'Reviewing' && event.move === 'recheck')
          return assignee || sentBy || boundHost || taskReviewStaff(project, task)?.key === staff.key
        if (event.from === 'Split' && event.move === 'next')
          return assignee || sentBy || boundHost || taskReviewStaff(project, task)?.key === staff.key
        if (event.from === 'ReadyToReview' || event.move === 'release') return taskReviewStaff(project, task)?.key === staff.key
        if (event.from === 'Raised') return pipeline || assignee || sentBy || boundHost
        if (event.move === 'track') return assignee
        if (event.move === 'raise') return pipeline || assignee || sentBy || boundHost
        if (event.from === 'Reviewing') return assignee || boundHost
        return assignee && event.move === 'restart'
      }
    }
  })
}

// The session-task lookup is the one history uses; words and the runner read the same set.
export { heldTasks } from '../../state/history.ts'
