// The checked props boundary, as a type-level test. The page draws a component only through
// its lowercase factory, whose argument is the component's props record. A missing required
// prop, or a spread that lost one, must be a compile error; the @ts-expect-error lines below
// fail the build when the mistake compiles instead.
import {
  EventNumber, type Project, type Question as ProjectQuestion, type QuestionEvent,
} from '../../../core/schema/project.ts'
import { questionCard, type QuestionCardProps } from './project-question.ts'

declare const project: Project
declare const question: ProjectQuestion
declare const owner: QuestionEvent['owner']

// Positive: every required field is present.
questionCard({ key: EventNumber.make(1), question, owner, project })

// @ts-expect-error QuestionCard reads project.tasks/proposals; a missing project must not compile.
questionCard({ key: EventNumber.make(1), question, owner })

declare const partial: Omit<QuestionCardProps, 'project'>
// @ts-expect-error A spread that lost the project must not compile.
questionCard(partial)
