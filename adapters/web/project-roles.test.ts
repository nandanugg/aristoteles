import { expect, test } from 'bun:test'
import { Result } from 'effect'
import { RoleKey } from '../../core/schema/project.ts'
import { responsibilityProposal } from './app/project-roles.ts'

test('responsibility proposal input carries the checked role key', () => {
  const key = RoleKey.make('role:host')
  const fields = new FormData()
  fields.set('icon', 'https://example.test/icons/host.svg')
  fields.set('lead', 'Review releases')
  fields.set('points', 'Verify each release candidate.')
  fields.set('introduction', 'Check every release candidate.')
  fields.set('duties', 'Verify the build\nConfirm the release notes')
  const decoded = responsibilityProposal(key, fields)
  expect(Result.isSuccess(decoded)).toBe(true)
  if (Result.isSuccess(decoded)) {
    expect(decoded.success).toMatchObject({
      _tag: 'Responsibility', role: key, icon: 'https://example.test/icons/host.svg',
      summary: { lead: 'Review releases', points: ['Verify each release candidate.'] },
      introduction: 'Check every release candidate.',
      duties: ['Verify the build', 'Confirm the release notes'],
    })
  }
})

test('responsibility proposal input requires an http or https icon URL', () => {
  const key = RoleKey.make('role:host')
  const fields = new FormData()
  fields.set('lead', 'Review releases')
  fields.set('points', 'Verify each release candidate.')
  fields.set('introduction', 'Check every release candidate.')
  fields.set('duties', 'Verify the build\nConfirm the release notes')
  expect(Result.isFailure(responsibilityProposal(key, fields))).toBe(true)
  fields.set('icon', 'not-a-url')
  expect(Result.isFailure(responsibilityProposal(key, fields))).toBe(true)
  fields.set('icon', 'http://example.test/icons/host.svg')
  expect(Result.isSuccess(responsibilityProposal(key, fields))).toBe(true)
})
