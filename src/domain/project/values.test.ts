import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { Address } from './values.ts'

test('a thread address is any non-blank, trimmed string', () => {
  const thread = Schema.decodeUnknownSync(Address.Thread)
  expect(String(thread('9f1e4b1c-2a3d-4e5f-8a9b-0c1d2e3f4a5b'))).toBe('9f1e4b1c-2a3d-4e5f-8a9b-0c1d2e3f4a5b')
  expect(String(thread('import:instance:session'))).toBe('import:instance:session')
  expect(String(thread('a b'))).toBe('a b')
  for (const refused of ['', '   ', ' leading', 'trailing ', '\tindented']) {
    expect(() => thread(refused)).toThrow()
  }
})

test('a web address is an http or https URL', () => {
  const web = Schema.decodeUnknownSync(Address.Web)
  expect(String(web('https://example.test/roles/writer.svg'))).toBe('https://example.test/roles/writer.svg')
  expect(String(web('http://example.test/icon'))).toBe('http://example.test/icon')
  for (const refused of ['', 'ftp://example.test/icon', '/relative/icon', 'https://', ' https://example.test/icon']) {
    expect(() => web(refused)).toThrow()
  }
})
