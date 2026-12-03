/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import { openingRoles } from './project-onboarding.ts'

describe('the opening form work roles', () => {
  test('refuses a half-filled pair instead of silently dropping it', () => {
    for (const pair of [['Writer', ''], ['', 'Writes the notes']] as const) {
      const result = openingRoles([pair])
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result))
        expect(String(result.failure)).toBe('Give every Work role both a name and its responsibility.')
    }
  })

  test('keeps every complete Work role pair in the opening', () => {
    const result = openingRoles([['Writer', 'Writes the notes']])
    expect(Result.isSuccess(result)).toBe(true)
    if (Result.isSuccess(result)) {
      const roles = [...result.success.values()]
      expect(roles.filter(({ _tag }) => _tag === 'Work').map(({ name }) => String(name))).toEqual(['Writer'])
      expect(roles.some(({ _tag }) => _tag === 'Host')).toBe(true)
      expect(roles.some(({ _tag }) => _tag === 'Pipeline')).toBe(true)
    }
  })
})
