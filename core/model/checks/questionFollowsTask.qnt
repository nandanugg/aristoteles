// A question lives only on a current task. The sender replaces a part or drops the
// task; the same append drops the task's open question (B9). The drop is an explicit
// Question event in the journal, and a later answer is refused.
//
// `dropEvent` is the guard: the mutant changes the question state directly and omits
// the explicit event, so the journal no longer explains the state.
//
// Registered check (human intervention, dependency failure).
module questionFollowsTaskCase {
  const dropEvent: bool
  type Task = Sent | Replaced | TaskDropped
  type Question = Open | Answered | Dropped
  type Event = Replace | DropTask | DropQuestion | Answer
  var state: { task: Task, question: Question, journal: List[Event], refused: bool }

  action init = state' = { task: Sent, question: Open, journal: [], refused: false }

  // Retiring the task drops its open question; the state follows the task.
  pure def dropped(question: Question): Question =
    if (question == Open) Dropped else question
  pure def questionEvent(question: Question): List[Event] =
    if (dropEvent and question == Open) [DropQuestion] else []

  action replace = all {
    state.task == Sent,
    state' = { task: Replaced, question: dropped(state.question),
      journal: state.journal.concat([Replace]).concat(questionEvent(state.question)),
      refused: state.refused },
  }
  action dropTask = all {
    state.task == Sent,
    state' = { task: TaskDropped, question: dropped(state.question),
      journal: state.journal.concat([DropTask]).concat(questionEvent(state.question)),
      refused: state.refused },
  }
  action answer = all {
    state.task == Sent, state.question == Open,
    state' = { ...state, question: Answered, journal: state.journal.append(Answer) },
  }
  // An answer after the drop is refused: the recipient is no longer owed the question.
  action lateAnswer = all {
    state.question == Dropped,
    state' = { ...state, refused: true },
  }
  action step = any { replace, dropTask, answer, lateAnswer, state' = state }

  val retired = state.task == Replaced or state.task == TaskDropped
  pure def hasDropEvent(journal: List[Event]): bool =
    journal.foldl(false, (found, event) => found or event == DropQuestion)
  val Safety = all {
    retired implies state.question != Open,
    retired and state.question == Dropped implies hasDropEvent(state.journal),
  }
  val Success = state.task == Replaced and state.question == Dropped and
    state.journal == [Replace, DropQuestion]
  val Fault = state.task == TaskDropped and state.question == Dropped and state.refused
}

module questionFollowsTask {
  import questionFollowsTaskCase(dropEvent = true).* from "./questionFollowsTask"
}

module questionFollowsTaskMutant {
  import questionFollowsTaskCase(dropEvent = false).* from "./questionFollowsTask"
}
