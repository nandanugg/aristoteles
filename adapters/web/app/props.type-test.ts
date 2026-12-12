// The checked props boundary, as a type-level test. The page draws a component only through
// its lowercase factory, whose argument is the component's props record. A missing required
// prop, or a spread that lost one, must be a compile error; the @ts-expect-error lines below
// fail the build when the mistake compiles instead.
import type { History } from '../../../core/state/history.ts'
import {
  EventNumber, type Of, type Project, type Question as ProjectQuestion, type QuestionEvent,
  type ReadPosition, type Refusal, type StoredEvent, type Submission, type Task,
} from '../../../core/schema/project.ts'
import { directionBody } from './project-directions.ts'
import { questionCard, type QuestionCardProps } from './project-question.ts'
import { staffView } from './project-staff.ts'
import { taskTree } from './task.ts'

declare const project: Project
declare const question: ProjectQuestion
declare const owner: QuestionEvent['owner']
declare const read: Of<typeof ReadPosition>
declare const answer: (submission: Submission) => Promise<Refusal | null>
declare const events: readonly StoredEvent[]
declare const history: History
declare const task: Task
declare const submit: (submission: Submission) => Promise<never>
declare const direction: Parameters<typeof directionBody>[0]['direction']

// Positive: every required field is present.
questionCard({ key: EventNumber.make(1), question, owner, project, read, submit: answer })
staffView({ project, history, events, openTerminal: () => {} })
taskTree({ task, project, history, events, submit, embedded: false })
directionBody({ direction, project })

// @ts-expect-error QuestionCard reads project.tasks/proposals; a missing project must not compile.
questionCard({ key: EventNumber.make(1), question, owner, read, submit: answer })

declare const partial: Omit<QuestionCardProps, 'project'>
// @ts-expect-error A spread that lost the project must not compile.
questionCard(partial)

// @ts-expect-error StaffView needs the terminal opener its session list reads.
staffView({ project, events })

declare const withoutHistory: Omit<Parameters<typeof taskTree>[0], 'history'>
// @ts-expect-error A spread that lost the history must not compile.
taskTree(withoutHistory)

// @ts-expect-error TaskTree needs the history its collected results read.
taskTree({ task, project, submit })

declare const withoutProjectRoleNames: Omit<Parameters<typeof directionBody>[0], 'project'>
// @ts-expect-error DirectionBody reads the project for its role names; a missing project must not compile.
directionBody(withoutProjectRoleNames)
