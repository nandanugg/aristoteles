import { describe, expect, test } from 'bun:test'
import { AnswerKind, Markdown, OptionText, QuestionKey, ReadPosition } from '../../core/schema/project.ts'
import { answerFromForm, questionAnswerSubmission } from './app/project-question.ts'

describe('project question form', () => {
  test('checks choice indexes against the question subject', () => {
    const expects = AnswerKind.make({ _tag: 'OneChoice', options: [OptionText.make('keep'), OptionText.make('change')] })
    const valid = new FormData()
    valid.set('answer-0', '1')
    const invalid = new FormData()
    invalid.set('answer-0', '7')

    expect(answerFromForm(expects, valid)).toMatchObject({ _tag: 'OneChoice', picked: 1 })
    expect(answerFromForm(expects, invalid)).toBeNull()
  })

  test('creates a checked Question line submission owned by its subject', () => {
    const answer = { _tag: 'Markdown' as const, text: Markdown.make('Use the existing guide.') }
    const submission = questionAnswerSubmission(
      { owner: { _tag: 'Project' }, key: QuestionKey.make('question:fixture') },
      ReadPosition.make(4),
      answer,
    )
    expect(submission).toMatchObject({ line: 'Question', move: 'answer', owner: { _tag: 'Project' }, input: { answer } })
  })
})
