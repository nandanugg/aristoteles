import { beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import ts from 'typescript'
import { browserFile, production, programs, projectPath, type ProjectPrograms } from '../src/domain/architecture-projects.probe.ts'
import { phaseWriteViolations, sharedWireViolations } from '../src/domain/architecture-contracts.probe.ts'
import { registeredChecks } from './derived/project/replay/driver.ts'

const ROOT = join(import.meta.dir, '..')

// Both production graphs, with independent TypeScript options.
let graphs: ProjectPrograms
let files: readonly string[]

const parse = (rel: string, text: string): ts.SourceFile =>
  ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true)

const CORE_RANK = { schema: 0, services: 1, state: 2, derived: 3, actions: 4, effects: 5 } as const
type CoreLayer = keyof typeof CORE_RANK
const ADAPTERS = ['live', 'words', 'cli', 'web'] as const
type AdapterLayer = (typeof ADAPTERS)[number]
// What an adapter layer may import among the adapters (every adapter imports core).
const ADAPTER_MAY: Readonly<Record<AdapterLayer, ReadonlyArray<AdapterLayer>>> = {
  live: ['live'],
  words: ['live', 'words'],
  cli: ['live', 'words', 'cli'],
  web: ['live', 'words', 'web'],
}
// Only these two layers import src/ (D3).
const SRC_DOORS: ReadonlyArray<string> = ['core/schema', 'core/services']

type Layer = { readonly tree: 'core'; readonly name: CoreLayer } | {
  readonly tree: 'adapters'
  readonly name: AdapterLayer
}

const layerOf = (rel: string): Layer | null => {
  const [tree, name] = rel.split('/')
  if (tree === 'core' && name !== undefined && name in CORE_RANK)
    return { tree, name: name as CoreLayer }
  if (tree === 'adapters' && (ADAPTERS as ReadonlyArray<string | undefined>).includes(name))
    return { tree, name: name as AdapterLayer }
  return null
}

// Each module specifier of a file, including inline import types and dynamic loads.
const specifiersOf = (file: ts.SourceFile): ReadonlyArray<{ spec: string; line: number }> => {
  const found: Array<{ spec: string; line: number }> = []
  const add = (node: ts.Node, text: string): void => {
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1
    found.push({ spec: text, line })
  }
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      add(node, node.moduleSpecifier.text)
    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    )
      add(node, node.moduleReference.expression.text)
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteralLike(node.argument.literal)) add(node, node.argument.literal.text)
    if (ts.isCallExpression(node)) {
      const [arg] = node.arguments
      const isLoad =
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')
      if (isLoad && arg !== undefined && ts.isStringLiteralLike(arg)) add(node, arg.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

const browserImportViolations = (file: ts.SourceFile, rel: string): string[] =>
  specifiersOf(file).flatMap(({ spec, line }) => {
    const imported = posix.normalize(posix.join(posix.dirname(rel), spec)).replace(/\.[jt]sx?$/, '')
    const serverModule =
      /^core\/(actions|effects|services)\//.test(imported) ||
      /^adapters\/web\/(?!app\/)/.test(imported)
    if (spec.startsWith('node:') || spec.startsWith('bun:') || serverModule)
      return [`${rel}:${line}: browser imports runtime ${spec}`]
    return []
  })

// One line per import that breaks the layer rule or a door: `file:line: why`.
const importViolations = (rel: string, text: string): ReadonlyArray<string> => {
  const owner = layerOf(rel)
  if (owner === null) return [`${rel}: is in no layer of the new tree`]
  return specifiersOf(parse(rel, text)).flatMap(({ spec, line }) => {
    if (!spec.startsWith('.')) return []
    const imported = posix.normalize(posix.join(posix.dirname(rel), spec)).replace(/\.[jt]sx?$/, '')
    const at = `${rel}:${line}: imports ${spec}`
    if (imported === 'src' || imported.startsWith('src/')) {
      if (!SRC_DOORS.includes(`${owner.tree}/${owner.name}`))
        return [`${at}, src/ (only core/schema and core/services import it)`]
      return []
    }
    const to = layerOf(imported)
    if (to === null) return []
    if (owner.tree === 'core')
      return to.tree === 'adapters'
        ? [`${at}, an adapter (core never imports an adapter)`]
        : CORE_RANK[to.name] > CORE_RANK[owner.name]
          ? [`${at}, which is to its right (${to.name} is right of ${owner.name})`]
          : []
    if (to.tree === 'core') return []
    return ADAPTER_MAY[owner.name].includes(to.name)
      ? []
      : [`${at}, which an adapter ${owner.name} may not import (${to.name})`]
  })
}


beforeAll(() => {
  graphs = programs(ROOT)
  files = [...new Set([graphs.engine, graphs.browser].flatMap((program) =>
    program.getSourceFiles().map((file) => projectPath(ROOT, file.fileName))))]
    .filter((file) => production(file) && /^(core|adapters)\//.test(file))
}, 120_000)

const sourceOf = (rel: string): ts.SourceFile => {
  const file = (browserFile(rel) ? graphs.browser : graphs.engine).getSourceFile(join(ROOT, rel))
  if (!file) throw new Error(`Missing source: ${rel}`)
  return file
}

describe('the import layers', () => {
  test('the project tree follows the layer and src door rules', () => {
    expect(files).toContain('core/schema/project.ts')
    expect(files).toContain('adapters/web/app/project-main.ts')
    expect(files.flatMap((file) => importViolations(file, sourceOf(file).text))).toEqual([])
  })

  test('a forbidden import is flagged, including dynamic loads and inline types', () => {
    const state = (text: string) => importViolations('core/state/probe.ts', text)
    expect(state(`import { x } from '../derived/project/review.ts'`)).toHaveLength(1)
    expect(state(`export * from '../effects/project-commands.ts'`)).toHaveLength(1)
    expect(state(`const m = await import('../actions/project.ts')`)).toHaveLength(1)
    expect(state(`import { x } from '../../adapters/live/project-runs.ts'`)).toHaveLength(1)
    expect(state(`type T = import('../../src/domain/project/values.ts').Of`)).toHaveLength(1)
    expect(state(`import { x } from '../schema/project.ts'`)).toEqual([])
  })
})

describe('the shared project boundary', () => {
  test('the browser is checked without the server runtime', () => {
    expect(graphs.browser.getCompilerOptions().types).toEqual([])
    const browser = graphs.browser.getSourceFiles().filter((file) => production(projectPath(ROOT, file.fileName)))
    expect(browser.some((file) => browserFile(projectPath(ROOT, file.fileName)))).toBe(true)
    expect(browser.flatMap((file) => browserImportViolations(file, projectPath(ROOT, file.fileName)))).toEqual([])
  })

  test('the browser rules flag runtime imports and bypasses of the schema door', () => {
    const page = 'adapters/web/app/probe.ts'
    expect(importViolations(page, "import { x } from '../../../src/domain/project/values.ts'")).toHaveLength(1)
    for (const spec of ['bun:sqlite', 'node:fs', '../../../core/actions/project.ts', '../project-server.ts'])
      expect(browserImportViolations(parse(page, `import { x } from '${spec}'`), page)).toHaveLength(1)
  })

  test('engine and page use the shared wire declarations', () => {
    expect(sharedWireViolations(graphs, ROOT)).toEqual([])
  })

  test('only the transitions construct or change project phases', () => {
    const found = [graphs.engine, graphs.browser].flatMap((graph) => graph.getSourceFiles()
      .filter((file) => production(projectPath(ROOT, file.fileName)))
      .flatMap((file) => phaseWriteViolations(graph, ROOT, file)))
    expect([...new Set(found)]).toEqual([])
  })
})

const MODEL_CHECKS = join(import.meta.dir, 'model/checks')
const REPLAY_DIR = join(import.meta.dir, 'derived/project/replay')
const modelFile = (check: string) => join(MODEL_CHECKS, check + '.qnt')

// The model defines each shared answer once: every check that carries one imports
// `derivation` and does not define its own settlement/admission/observation/wait rule.
const derivationChecks = ['derivationUnsettled', 'derivationOwes', 'derivationAdmission', 'derivationWait'] as const
const sharedChecks = [
  ...derivationChecks,
  'partOrder', 'contractAdmission', 'settledDrop', 'settledSent',
  'unsettledAttempt', 'restartUnsettled', 'unsettledFinding',
] as const

// The registry audit: every row is in exactly one class, a derivation row imports the shared
// module, and every high-risk row's file actually calls the consistency comparator. A row
// cannot be silently classified as high-risk without the call.
// A comparator call counts only when it is executed code: comments and string/template
// literals are blanked first, then the loop bodies are brace-matched. A call moved outside
// the loop, commented out, or left after a throw does not satisfy the audit. A high-risk
// file with no loop that really runs the comparator fails: two calls anywhere are not a
// witness loop.
const codeOnly = (source: string): string => {
  let out = ''
  let state: 'code' | 'single' | 'double' | 'template' | 'line' | 'block' = 'code'
  const blank = (char: string) => char === '\n' ? '\n' : ' '
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!
    const next = source[index + 1]
    if (state === 'line') {
      out += blank(char)
      if (char === '\n') state = 'code'
      continue
    }
    if (state === 'block') {
      out += blank(char)
      if (char === '*' && next === '/') { out += blank(next!); index += 1; state = 'code' }
      continue
    }
    if (state === 'single' || state === 'double') {
      out += blank(char)
      if (char === '\\') { out += blank(next!); index += 1 }
      else if ((state === 'single' && char === "'") || (state === 'double' && char === '"'))
        state = 'code'
      continue
    }
    if (state === 'template') {
      out += blank(char)
      if (char === '\\') { out += blank(next!); index += 1 }
      else if (char === '`') state = 'code'
      continue
    }
    if (char === '/' && next === '/') { out += blank(char); state = 'line'; continue }
    if (char === '/' && next === '*') { out += blank(char); state = 'block'; continue }
    if (char === "'") { out += blank(char); state = 'single'; continue }
    if (char === '"') { out += blank(char); state = 'double'; continue }
    if (char === '`') { out += blank(char); state = 'template'; continue }
    out += char
  }
  return out
}

const loopBodies = (
  code: string, pattern: RegExp,
): ReadonlyArray<{ readonly indent: number; readonly body: string }> => {
  const loops: { indent: number; body: string }[] = []
  for (const match of code.matchAll(pattern)) {
    const open = code.indexOf('{', match.index! + match[0].length - 1)
    let index = open + 1
    let depth = 1
    for (; index < code.length && depth > 0; index += 1) {
      if (code[index] === '{') depth += 1
      else if (code[index] === '}') depth -= 1
    }
    loops.push({ indent: match[1]!.length, body: code.slice(open + 1, index - 1) })
  }
  return loops
}

// The trace loop is the witness loop when a file has one: every trace step is the mapped
// state. Only a file without a trace loop may use another loop that really runs the
// comparator. Either way the call must be live code inside the body, and no loop without it
// can make a high-risk file pass.
const witnessLoops = (
  source: string, call: string,
): ReadonlyArray<{ readonly indent: number; readonly body: string }> => {
  const code = codeOnly(source)
  const traces = loopBodies(code, /^(\s*)for \(const step of trace\.states\.slice\(1\)\) \{/gmu)
  if (traces.length > 0) return traces
  return loopBodies(code, /^(\s*)for \((?:const|let) \w+ of [^\n]+\) \{/gmu)
    .filter(({ body }) => body.includes(call))
}

const highRisk: Readonly<Record<string, string>> = {
  staffCapacity: 'replay.test.ts',
  splitDependency: 'split-dependency.test.ts',
  partOrder: 'part-order.test.ts',
  collectResults: 'parent-review.test.ts',
  feedbackChain: 'parent-review.test.ts',
  parentReturns: 'parent-review.test.ts',
  requiredFollowing: 'required-following.test.ts',
  parentFinish: 'parent-review.test.ts',
  parentDrop: 'parent-drop.test.ts',
  dropPickup: 'drop-pickup-bridge.test.ts',
  dropRequest: 'drop-request.test.ts',
  dropPause: 'drop-pause.test.ts',
  hostFifoOrder: 'host-fifo.test.ts',
  hostFifoGrouping: 'host-fifo.test.ts',
  hostFifoReport: 'host-fifo.test.ts',
  hostFifoAttribution: 'host-fifo.test.ts',
  hostFifoQueueOrder: 'host-fifo.test.ts',
  hostFifoSlotRelease: 'host-fifo.test.ts',
  serialReuse: 'serial-reuse.test.ts',
  serialReuseFacts: 'serial-reuse.test.ts',
  contractAdmission: 'contract-admission.test.ts',
  unsettledAttempt: 'unsettled-attempt.test.ts',
  restartUnsettled: 'op-5-replay-unsettled.test.ts',
  relayedAct: 'relayed-act.test.ts',
}

describe('model check structure', () => {
  test('every check that carries a shared task answer imports the one definition', () => {
    const source = readFileSync(join(ROOT, 'core/model/lines.qnt'), 'utf8')
    for (const name of ['ownUnsettled', 'observe', 'drop', 'admission', 'wait(', 'defaultOwed', 'possible', 'parties'])
      expect(source).toContain('pure def ' + name)
    for (const check of sharedChecks) {
      const file = readFileSync(modelFile(check), 'utf8')
      expect(file).toContain('import derivation(')
      for (const local of [
        'pure def admission', 'pure def settled(', 'pure def wait(', 'pure def ownUnsettled',
        'pure def observe(', 'pure def drop(', 'pure def defaultOwed', 'pure def possible(',
        'pure def parties(',
      ]) expect(file).not.toContain(local)
    }
    // The rewritten checks consume the shared answers, not a private copy.
    expect(readFileSync(modelFile('partOrder'), 'utf8')).toContain('admission(facts)')
    expect(readFileSync(modelFile('contractAdmission'), 'utf8')).toContain('admission(facts)')
    expect(readFileSync(modelFile('settledDrop'), 'utf8')).toContain('ownUnsettled(')
    expect(readFileSync(modelFile('settledSent'), 'utf8')).toContain('settlesRetained = carriesRetained')
    expect(readFileSync(modelFile('unsettledAttempt'), 'utf8')).toContain('observe(facts)')
    expect(readFileSync(modelFile('restartUnsettled'), 'utf8')).toContain('ownUnsettled(facts)')
    expect(readFileSync(modelFile('unsettledFinding'), 'utf8')).toContain('ownUnsettled(facts)')
  })

  test('every registered check says which derivation it witnesses or why it has none', () => {
    const rows = registeredChecks(ROOT)
    const shared = new Set<string>(sharedChecks)
    // Every high-risk row names a replay that really calls the comparator. A trace loop must
    // call it inside the loop body (the mapped state), not merely somewhere in the file, and
    // before any top-level throw that ends the iteration. This is a brace match, not a line
    // window, so moving the call just outside the loop fails.
    const loopCall: Readonly<Record<string, string>> = {
      'host-fifo.test.ts': 'expectConsistent(current)',
      'op-5-replay-unsettled.test.ts': 'expectConsistent(project)',
    }
    for (const [row, file] of Object.entries(highRisk)) {
      expect(rows).toContain(row)
      const source = readFileSync(join(REPLAY_DIR, file), 'utf8')
      const call = loopCall[file] ?? 'expectConsistent('
      const loops = witnessLoops(source, call)
      // No executed comparator inside any loop: the row cannot be high-risk.
      expect(loops.length).toBeGreaterThan(0)
      for (const loop of loops) {
        expect(loop.body).toContain(call)
        const lines = loop.body.split('\n')
        const inner = loop.indent + 2
        for (const [index, line] of lines.entries()) {
          if (!/^\s*throw\b/u.test(line)) continue
          const indent = (line.match(/^\s*/u)?.[0] ?? '').length
          if (indent !== inner) continue
          // An unconditional top-level throw ends the iteration; the comparator must run first
          // (the nearest statement before it), and nothing after it can be reached.
          const before = lines.slice(0, index).join('\n')
          expect(before).toContain(call)
          const previous = [...lines.slice(0, index)].reverse().find((line) => line.trim() !== '') ?? ''
          expect(previous).toContain(call)
          expect(lines.slice(index + 1).join('\n')).not.toContain(call)
        }
      }
    }
    const table = rows.map((row) => {
      if ((derivationChecks as readonly string[]).includes(row)) return `${row}\tderivation witness`
      if (shared.has(row)) return `${row}\tshared derivation check; its replay may also be high-risk`
      if (row in highRisk) return `${row}\thigh-risk transition replay calls expectConsistent`
      return `${row}\tmove/effect witness: local guards are mechanism; the shared answers are compared by the derivation checks`
    })
    console.log(table.join('\n'))
    expect(table.length).toBe(rows.length)
    expect(new Set(rows).size).toBe(rows.length)
    // The classes are exhaustive and disjoint, and the count is the registry's own count.
    const derivationRows = rows.filter((row) => (derivationChecks as readonly string[]).includes(row))
    const sharedRows = rows.filter((row) => shared.has(row) && !(derivationChecks as readonly string[]).includes(row))
    const highRiskOnly = rows.filter((row) => row in highRisk && !shared.has(row))
    const moveRows = rows.filter((row) => !shared.has(row) && !(row in highRisk))
    expect(derivationRows.length).toBe(4)
    expect(sharedRows.length).toBe(7)
    const sharedHighRisk = Object.keys(highRisk).filter((row) => shared.has(row)).length
    expect(highRiskOnly.length).toBe(Object.keys(highRisk).length - sharedHighRisk)
    expect(derivationRows.length + sharedRows.length + highRiskOnly.length + moveRows.length).toBe(rows.length)
    expect(rows.length).toBe(101)
  })
})
