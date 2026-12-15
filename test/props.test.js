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

// The factory's parameter must be the component's props type, not any or a look-alike. htm types
// every interpolation as any, so a mismatched factory compiles; only the type checker can tie the
// two together. A class is not a function component: a checked factory always takes the props its
// function component declares.
const factoryTypeProblem = (checker, declaration, template) => {
  const initializer = declaration.initializer
  if (!ts.isArrowFunction(initializer)) return 'factory is not an arrow'
  const factoryParameter = initializer.parameters[0]
  if (!factoryParameter) return 'factory has no props parameter'
  const props = checker.getTypeAtLocation(factoryParameter)
  if ((props.flags & ts.TypeFlags.Any) !== 0) return 'props parameter is any'
  const component = template.template.templateSpans[0].expression
  if (!ts.isIdentifier(component)) return 'component is not an identifier'
  const componentType = checker.getTypeAtLocation(component)
  const signatures = componentType.getCallSignatures()
  if (signatures.length === 0)
    return componentType.getConstructSignatures().length > 0 ? 'class component' : 'component is not a function'
  const componentParameter = signatures[0].parameters[0]
  if (!componentParameter) return 'component has no props parameter'
  const componentParameterNode = componentParameter.valueDeclaration
  const componentProps = componentParameterNode
    ? checker.getTypeAtLocation(componentParameterNode)
    : checker.getTypeOfSymbolAtLocation(componentParameter, component)
  if ((componentProps.flags & ts.TypeFlags.Any) !== 0) return 'component props are any'
  if (!checker.isTypeAssignableTo(props, componentProps) ||
      !checker.isTypeAssignableTo(componentProps, props))
    return `props type ${checker.typeToString(props)} does not match ${component.text}`
  return undefined
}

const factories = () => {
  const program = pageProgram()
  const checker = program.getTypeChecker()
  const found = []
  const templates = new Set()
  const typeProblems = []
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
        const problem = factoryTypeProblem(checker, declaration, template)
        if (problem) typeProblems.push(`${declaration.name.text}: ${problem}`)
      }
    }
  }
  return { found, templates, typeProblems }
}

// Interpolated components are functions or classes. An upper-case constant (CSS text, a VNode
// fragment) is not a bypass; comments are trivia to the parser and cannot hide or invent one.
const callable = (checker, source, expression) => {
  if (checker === undefined) return true
  const symbol = checker.getSymbolAtLocation(expression)
  if (symbol === undefined) return true
  const type = checker.getTypeOfSymbolAtLocation(symbol, expression)
  return type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0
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

  const { templates, typeProblems } = factories()
  const checker = pageProgram().getTypeChecker()
  const found = []
  for (const path of pageSources()) {
    const source = pageProgram().getSourceFile(path)
    if (source)
      found.push(...bypassesOf(source, templates, checker).map(({ line, what }) => `${path}:${line} ${what}`))
  }
  expect(found).toEqual([])
  expect(typeProblems).toEqual([])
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
  // The onboarding modal passes the old card words; other surfaces keep the default.
  proposalCard: ['stateWords'],
  // The read-only proposal card omits the editable staffing controls.
  staffingView: ['onSend'],
}

test('every factory props field is required except the documented defaults', () => {
  const checker = pageProgram().getTypeChecker()
  const all = factories().found
  const names = all.map(({ declaration }) => declaration.name.text)
  expect(names).toContain('directionBody')
  expect(names).toContain('questionCard')
  // The view-only onboarding steps with a factory body are checked too: their props reach the
  // component record, so a missing step prop fails here. (The staff and activate steps build
  // their bodies inline and have no factory arrow.)
  expect(names).toContain('onboardingDirections')
  expect(names).toContain('onboardingWorkflow')
  expect(names).toContain('onboardingView')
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
