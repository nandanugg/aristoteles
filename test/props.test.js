import { expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'

const root = resolve(import.meta.dir, '..')
const app = resolve(root, 'adapters/web/app')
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

const pageProgram = (() => {
  let program
  return () => {
    if (program) return program
    const configPath = join(app, 'tsconfig.json')
    const config = ts.readConfigFile(configPath, ts.sys.readFile)
    if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'))
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, app)
    if (parsed.errors.length)
      throw new Error(parsed.errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, '\n')).join('\n'))
    program = ts.createProgram(parsed.fileNames, parsed.options)
    return program
  }
})()

const pageSources = () => readdirSync(app)
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'props.type-test.ts')
  .map((name) => join(app, name))

// A component factory is the one allowed place a component value is interpolated as a VNode
// type: an exported lower-case arrow whose body is html`<${Component} ...${props} ... />`.
// Everything else (a component in another template, or a bare h() call) bypasses the checked
// props record because htm types every interpolation as any.
const factoryTemplate = (declaration) => {
  if (!ts.isIdentifier(declaration.name) || !/^[a-z]/u.test(declaration.name.text)) return undefined
  const initializer = declaration.initializer
  if (!initializer || !ts.isArrowFunction(initializer) ||
      !ts.isTaggedTemplateExpression(initializer.body)) return undefined
  const template = initializer.body.template
  if (!ts.isTemplateExpression(template) || template.templateSpans.length < 2) return undefined
  if (!ts.isIdentifier(template.templateSpans[0].expression) ||
      !/^[A-Z]/u.test(template.templateSpans[0].expression.text)) return undefined
  const props = template.templateSpans[1].expression
  if (!ts.isIdentifier(props) || props.text !== 'props') return undefined
  return initializer.body
}

const factories = () => {
  const program = pageProgram()
  const found = []
  const templates = new Set()
  for (const path of pageSources()) {
    const source = program.getSourceFile(path)
    if (!source) continue
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement) ||
          statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) !== true) continue
      for (const declaration of statement.declarationList.declarations) {
        const template = factoryTemplate(declaration)
        if (template === undefined) continue
        found.push({ declaration, template })
        templates.add(template)
      }
    }
  }
  return { found, templates }
}

// Interpolated components are functions. An upper-case constant (CSS text, a VNode fragment)
// is not a bypass; comments are trivia to the parser and cannot hide or invent one.
const callable = (checker, source, expression) => {
  if (checker === undefined) return true
  const symbol = checker.getSymbolAtLocation(expression)
  if (symbol === undefined) return true
  return checker.getTypeOfSymbolAtLocation(symbol, expression).getCallSignatures().length > 0
}

const bypassesOf = (source, allowedTemplates, checker) => {
  const found = []
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'h') {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      found.push({ line, what: 'h() call' })
    }
    if (ts.isTaggedTemplateExpression(node) && node.tag.getText(source) === 'html' &&
        ts.isTemplateExpression(node.template)) {
      const spans = node.template.templateSpans
      for (const [index, span] of spans.entries()) {
        if (!ts.isIdentifier(span.expression) || !/^[A-Z]/u.test(span.expression.text)) continue
        const factory = index === 0 && allowedTemplates.has(node)
        const props = spans[1] !== undefined && ts.isIdentifier(spans[1].expression) && spans[1].expression.text === 'props'
        if (!(factory && props) && callable(checker, source, span.expression)) {
          const line = source.getLineAndCharacterOfPosition(span.expression.getStart(source)).line + 1
          found.push({ line, what: 'component interpolation' })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

test('components are only drawn through their checked factory, never interpolated or h()', () => {
  // Comments are trivia to the parser: a commented-out bypass must not fail, while the same
  // text in code must. Both cases use the same checker as the real app files.
  const synthetic = ts.createSourceFile('probe.ts',
    '// html`<${ProbeCard} />`\nconst real = html`<${ProbeCard} />`\nconst direct = h(ProbeCard, {})\n',
    ts.ScriptTarget.Latest, true)
  expect(bypassesOf(synthetic, new Set(), undefined).map(({ what }) => what))
    .toEqual(['component interpolation', 'h() call'])

  const { templates } = factories()
  const checker = pageProgram().getTypeChecker()
  const found = []
  for (const path of pageSources()) {
    const source = pageProgram().getSourceFile(path)
    if (source)
      found.push(...bypassesOf(source, templates, checker).map(({ line, what }) => `${path}:${line} ${what}`))
  }
  expect(found).toEqual([])
}, 30000)

// Every props field is required unless it is one of the documented defaults/flags above. A
// generated per-factory check means making any other field optional fails, not only the three
// sampled in props.type-test.ts; a new component or a new optional field is caught until the
// optional is either made required or named here with its reason.
const allowedOptional = {
  reviewInput: ['compact'],
  reviewEvidence: ['current'],
  exampleText: ['breakingLine'],
  dropInput: ['requireWhy'],
  initialSelect: ['required'],
}

test('every factory props field is required except the documented defaults', () => {
  const checker = pageProgram().getTypeChecker()
  const all = factories().found
  const names = all.map(({ declaration }) => declaration.name.text)
  expect(names).toContain('directionBody')
  expect(names).toContain('questionCard')
  const unexpected = []
  for (const { declaration } of all) {
    const name = declaration.name.text
    const symbol = checker.getSymbolAtLocation(declaration.name)
    if (!symbol) {
      unexpected.push(`${name} has no symbol`)
      continue
    }
    const type = checker.getTypeOfSymbolAtLocation(symbol, declaration.name)
    const signature = type.getCallSignatures()[0]
    const parameter = signature?.parameters[0]
    if (!parameter) {
      unexpected.push(`${name} has no props parameter`)
      continue
    }
    const props = checker.getTypeOfSymbolAtLocation(parameter, declaration.name).getProperties()
    const allowed = allowedOptional[name] ?? []
    for (const property of props) {
      if ((property.flags & ts.SymbolFlags.Optional) === 0) continue
      const field = property.getName()
      if (!allowed.includes(field)) unexpected.push(`${name}.${field} is optional`)
    }
  }
  expect(unexpected).toEqual([])
}, 30000)
