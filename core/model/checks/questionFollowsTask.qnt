// A question lives only on a current task. The sender replaces a part or drops the
// task; the same append drops the task's open question (B9). The question keeps its
// reason in the journal, and a later answer is refused.
//
// `dropWithTask` is the guard: the mutant leaves the question open, so a replaced or
// dropped task still owes an answer.
//
// Registered check (human intervention, dependency failure).
module questionFollowsTaskCase {
  const dropWithTask: bool
  type Task = Sent | Replaced | TaskDropped
  type Question = Open | Answered | Dropped
  type Event = Replace | DropTask | DropQuestion | Answer
  var state: { task: Task, question: Question, journal: List[Event], refused: bool }

  action init = state' = { task: Sent, question: Open, journal: [], refused: false }

  pure def dropped(question: Question): Question =
    if (not(dropWithTask)) question
    else if (question == Open) Dropped
    else question
  pure def dropEvent(question: Question): List[Event] =
    if (dropWithTask and question == Open) [DropQuestion] else []

  action replace = all {
    state.task == Sent,
    state' = { task: Replaced, question: dropped(state.question),
      journal: state.journal.concat([Replace]).concat(dropEvent(state.question)), refused: state.refused },
  }
  action dropTask = all {
    state.task == Sent,
    state' = { task: TaskDropped, question: dropped(state.question),
      journal: state.journal.concat([DropTask]).concat(dropEvent(state.question)), refused: state.refused },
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

  val Safety = (state.task == Replaced or state.task == TaskDropped) implies state.question != Open
  val Success = state.task == Replaced and state.question == Dropped
  val Fault = state.task == TaskDropped and state.question == Dropped and state.refused
}

module questionFollowsTask {
  import questionFollowsTaskCase(dropWithTask = true).* from "./questionFollowsTask"
}

module questionFollowsTaskMutant {
  import questionFollowsTaskCase(dropWithTask = false).* from "./questionFollowsTask"
}
