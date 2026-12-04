import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve, relative } from 'node:path'

const file = process.argv[2]
if (!file) throw new Error('Supply the root Quint case.')
const sources = new Map<string, Buffer>()
// An import may run over several lines: the parameterized derivation imports put their
// arguments between `import derivation(` and `).* from "../lines"`. Strip comments first
// (the import scanner must not see a commented `from`), then match to the first `from`
// without crossing a semicolon. The same scan follows every nested Quint source.
const importPaths = (source: string): readonly string[] => {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//gu, (comment) => comment.replace(/[^\n]/gu, ' '))
    .replace(/\/\/[^\r\n]*/gu, (comment) => ' '.repeat(comment.length))
  return [...code.matchAll(/^\s*import\b[^;]*?\bfrom\s+["']([^"']+)["']/gmu)].map((match) => match[1]!)
}
const visit = (path: string) => {
  if (sources.has(path)) return
  const source = readFileSync(path)
  sources.set(path, source)
  for (const imported of importPaths(source.toString('utf8')))
    visit(resolve(dirname(path), imported + '.qnt'))
}
visit(resolve(file))
const hash = createHash('sha256')
for (const path of [...sources.keys()].sort()) {
  const source = sources.get(path)!
  hash.update(relative(process.cwd(), path) + '\0' + source.length + '\0')
  hash.update(source)
}
console.log(hash.digest('hex'))
