import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap((entry) => entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)])

test('the page mints keys without the secure-context-only UUID generator', () => {
  // Split so this test's own source is not a match: the sweep includes every page file.
  const forbidden = ['random', 'UUID'].join('')
  const found = files(import.meta.dir)
    .filter((path) => readFileSync(path, 'utf8').includes(forbidden))
  expect(found).toEqual([])
})
