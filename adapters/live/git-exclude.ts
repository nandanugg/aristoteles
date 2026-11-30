// Project-local runtime files and skill links use .git/info/exclude.
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { Markdown, type Of } from '../../core/schema/project.ts'

// Adds each path (relative to the dir; a folder ends with /) that the exclude file does not hold
// yet, and returns the lines it added. A dir outside git has no exclude file: nothing to add.
export const excludeFromGit = (
  dir: string,
  paths: ReadonlyArray<string>,
): ReadonlyArray<Of<typeof Markdown>> => {
  if (paths.length === 0) return []
  const git = Bun.spawnSync(
    ['git', '-C', dir, 'rev-parse', '--show-toplevel', '--git-path', 'info/exclude'],
  )
  if (git.exitCode !== 0) return []
  const [top = '', path = ''] = git.stdout.toString().trim().split('\n')
  // --git-path is relative to the dir; the top is a real path, so the dir must be one too.
  const file = resolve(dir, path)
  const real = realpathSync(dir)
  const held = existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []
  const lines = paths
    .map((p) => Markdown.make(`/${relative(top, resolve(real, p))}${p.endsWith('/') ? '/' : ''}`))
    .filter((line) => !held.includes(line))
  if (lines.length === 0) return []
  mkdirSync(dirname(file), { recursive: true })
  const start = held.length && held.at(-1) !== '' ? '\n' : ''
  appendFileSync(file, `${start}${lines.join('\n')}\n`)
  return lines
}
