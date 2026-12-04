import { expect, test } from 'bun:test'
import { resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')
const tsc = resolve(root, 'node_modules/.bin/tsc')

// The page's own tsconfig includes props.type-test.ts. The test compiles that graph and
// asserts the type-level test is in the program, so a tsconfig change cannot drop it.
test('the page props boundary is typechecked, including props.type-test.ts', () => {
  const run = Bun.spawnSync([tsc, '--noEmit', '--listFiles', '-p', 'adapters/web/app/tsconfig.json'], {
    cwd: root, stdout: 'pipe', stderr: 'pipe',
  })
  const out = new TextDecoder().decode(run.stdout)
  const err = new TextDecoder().decode(run.stderr)
  expect(run.exitCode, err + out).toBe(0)
  expect(out.replaceAll('\\', '/')).toContain('adapters/web/app/props.type-test.ts')
}, 30000)
