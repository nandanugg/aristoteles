import ts from 'typescript'
import { canonical, production, projectPath } from './architecture-projects.probe.ts'

type Kind = 'State' | 'Move' | 'Tag' | 'Field'
export const nameKinds = ['State', 'Move', 'Tag', 'Field'] as const
export type Names = Readonly<Record<Kind, ReadonlySet<string>>>

const namedSources = (path: string): boolean =>
  path.startsWith('src/domain/') || /^core\/derived\/project\/[^/]+\.ts$/.test(path)

const projectSources = (program: ts.Program, root: string) => program.getSourceFiles().filter((file) => {
  const path = projectPath(root, file.fileName)
  return production(path) && namedSources(path)
})

const declarations = (file: ts.SourceFile) => file.statements.flatMap((statement) =>
  ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])

const fieldType = (checker: ts.TypeChecker, field: ts.Symbol) =>
  checker.getTypeOfSymbolAtLocation(field, field.valueDeclaration ?? field.declarations?.[0]!)

const schemaType = (checker: ts.TypeChecker, type: ts.Type) => {
  const encoded = type.getProperty('Encoded')
  const decoded = type.getProperty('Type')
  if (decoded && encoded?.declarations?.some((declaration) =>
    /\/effect\/(?:dist|src)\/Schema\.[^/]+$/.test(declaration.getSourceFile().fileName)))
    return fieldType(checker, decoded)
}

const brandNames = (checker: ts.TypeChecker, type: ts.Type): readonly string[] => {
  if (type.isUnion()) return [...new Set(type.types.flatMap((member) => [...brandNames(checker, member)]))]
  if (!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) return []
  const marker = type.getProperties().find((field) => canonical(checker, field)?.declarations?.some((declaration) =>
    /\/effect\/(?:dist|src)\/Brand\.[^/]+$/.test(declaration.getSourceFile().fileName)))
  return marker ? fieldType(checker, marker).getProperties().map(({ name }) => name) : []
}

const typeArguments = (checker: ts.TypeChecker, type: ts.Type) =>
  type.flags & ts.TypeFlags.Object && (type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference
    ? checker.getTypeArguments(type as ts.TypeReference) : []

interface Visit {
  readonly field?: (field: ts.Symbol, path: string) => void
  readonly map?: (key: ts.Type, value: ts.Type, path: string) => void
  readonly literal?: (value: string) => void
}

const visitData = (checker: ts.TypeChecker, type: ts.Type, visit: Visit) => {
  const active = new Set<ts.Type>()
  const seen = new Set<ts.Type>()
  const walk = (current: ts.Type, path: string): void => {
    if (active.has(current) || (!visit.map && seen.has(current))) return
    seen.add(current)
    active.add(current)
    try {
      if (current.isStringLiteral()) return visit.literal?.(current.value)
      if (current.isUnion()) {
        for (const arm of current.types) walk(arm, path)
        return
      }
      if (brandNames(checker, current).length) return
      const symbol = current.getSymbol()
      const [first, second] = typeArguments(checker, current)
      if ((symbol?.name === 'ReadonlyMap' || symbol?.name === 'Map') && first && second) {
        visit.map?.(first, second, path)
        return walk(second, path + '[]')
      }
      if (checker.isArrayType(current) || checker.isTupleType(current)) {
        for (const element of typeArguments(checker, current)) walk(element, path + '[]')
        return
      }
      if (!(current.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) || current.getCallSignatures().length ||
          symbol?.declarations?.some((declaration) => /\/effect\/(?:dist|src)\/(?:DateTime|Duration)\./.test(declaration.getSourceFile().fileName)))
        return
      for (const field of current.getProperties()) {
        const property = path + '.' + field.name
        visit.field?.(field, property)
        walk(fieldType(checker, field), property)
      }
    } finally {
      active.delete(current)
    }
  }
  walk(type, '$')
}

const literalNames = (type: ts.Type): readonly string[] =>
  type.isStringLiteral() ? [type.value] : type.isUnion() ? type.types.flatMap(literalNames) : []

// A derived view or a domain helper may declare its vocabulary as a plain type union rather
// than an Effect schema. Read an exported alias's own string-literals, plus the `_tag` and
// `for` values of its record members. Deeper fields stay the checked records' concern.
const aliasLiterals = (checker: ts.TypeChecker, type: ts.Type): readonly string[] => {
  const found = new Set<string>()
  const literals = (current: ts.Type): void => {
    if (current.isStringLiteral()) found.add(current.value)
    else if (current.isUnion()) for (const member of current.types) literals(member)
  }
  const visit = (current: ts.Type): void => {
    literals(current)
    if (current.isUnion()) {
      for (const member of current.types) visit(member)
      return
    }
    if (!(current.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) ||
        current.getCallSignatures().length || brandNames(checker, current).length) return
    for (const field of current.getProperties()) {
      if (field.name !== '_tag' && field.name !== 'for') continue
      literals(fieldType(checker, field))
    }
  }
  visit(type)
  return [...found]
}

const exported = (node: ts.Node): boolean =>
  ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword) === true

export const projectVocabulary = (program: ts.Program, root: string): Names => {
  const names = { State: new Set<string>(), Move: new Set<string>(), Tag: new Set<string>(), Field: new Set<string>() }
  const checker = program.getTypeChecker()
  for (const file of projectSources(program, root)) {
    for (const statement of file.statements) {
      if (!ts.isTypeAliasDeclaration(statement) || !statement.name || !exported(statement)) continue
      for (const name of aliasLiterals(checker, checker.getTypeAtLocation(statement.name))) names.Tag.add(name)
    }
    for (const declaration of declarations(file)) {
      const type = checker.getTypeAtLocation(declaration.name)
      const output = schemaType(checker, type)
      if (output) visitData(checker, output, {
        field: (field) => {
          names.Field.add(field.name)
          if (field.name === 'move') for (const move of literalNames(fieldType(checker, field))) names.Move.add(move)
        },
        literal: (value) => { names.Tag.add(value) },
      })
      const initializer = declaration.initializer && unwrap(declaration.initializer)
      if (!initializer || !ts.isCallExpression(initializer)) continue
      const factory = canonical(checker, checker.getSymbolAtLocation(initializer.expression))
      if (factory?.name !== 'line' || !factory.declarations?.some((site) =>
        projectPath(root, site.getSourceFile().fileName) === 'src/domain/project/lines.ts')) continue
      for (const state of type.getProperties()) {
        if (state.name !== 'null') names.State.add(state.name)
        const phase = fieldType(checker, state)
        const owes = phase.getProperty('owes')
        if (owes) for (const duty of literalNames(fieldType(checker, owes))) names.Tag.add(duty)
        const moves = phase.getProperty('moves')
        for (const move of moves ? fieldType(checker, moves).getProperties() : []) {
          names.Move.add(move.name)
          const party = fieldType(checker, move).getProperty('owes')
          if (party) for (const duty of literalNames(fieldType(checker, party))) names.Tag.add(duty)
        }
      }
    }
  }
  for (const move of names.Move) names.Tag.delete(move)
  return names
}

export const unruledNames = (actual: Names, ruled: Names): string[] => nameKinds.flatMap((kind) =>
  [...actual[kind]].filter((name) => !ruled[kind].has(name)).sort().map((name) => kind + ' ' + name))

const unwrap = (expression: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(expression) || ts.isNonNullExpression(expression) || ts.isSatisfiesExpression(expression)
    ? unwrap(expression.expression) : expression

export const recordPrincipleViolations = (program: ts.Program, root: string): string[] => {
  const checker = program.getTypeChecker()
  const violations = new Set<string>()
  const recordTypes = new Map<string, ts.Type>()
  const keys = new Map<string, ts.Type>()
  let project: ts.Type | undefined

  for (const file of program.getSourceFiles()) {
    const path = projectPath(root, file.fileName)
    if (!production(path) || !/^(src\/domain|core\/(state|derived))\//.test(path)) continue
    const visit = (node: ts.Node): void => {
      if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
        const inner = unwrap(node.expression)
        if ((ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) &&
            checker.getTypeFromTypeNode(inner.type).flags & ts.TypeFlags.Unknown)
          violations.add(path + ':' + (file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1) + ' casts through unknown')
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
    if (!path.startsWith('src/domain/')) continue
    for (const alias of file.statements.filter(ts.isTypeAliasDeclaration)) {
      const type = checker.getTypeAtLocation(alias.name)
      for (const brand of brandNames(checker, type)) {
        if (brand.endsWith('Id')) violations.add(path + ': ' + brand + ' is an Id brand')
        if (brand.endsWith('Key')) keys.set(brand, type)
      }
    }
    for (const declaration of declarations(file)) {
      if (!ts.isIdentifier(declaration.name)) continue
      const name = declaration.name.text
      const decoded = schemaType(checker, checker.getTypeAtLocation(declaration.name))
      if (!decoded) continue
      if (name === 'Project' && path === 'src/domain/project/records.ts') project = decoded
      recordTypes.set(name, decoded)
      for (const brand of brandNames(checker, decoded)) {
        if (brand.endsWith('Id')) violations.add(path + ': ' + brand + ' is an Id brand')
        if (brand.endsWith('Key')) keys.set(brand, decoded)
      }
      // The nullable Project projection represents the journal before the first event.
      if (decoded.isUnion() && decoded.types.some((member) => member.flags & ts.TypeFlags.Null) &&
          !(name === 'Projection' && path === 'src/domain/project/records.ts'))
        violations.add(path + ': ' + name + ' is nullable')
      visitData(checker, decoded, {
        field: (field, property) => {
          const type = fieldType(checker, field)
          if (type.isUnion() && type.types.some((member) => member.flags & ts.TypeFlags.Null))
            violations.add(path + ': ' + name + property.slice(1) + ' is nullable')
        },
      })
    }
  }

  const paired = new Map<string, Set<string>>()
  const staffingScopes = [
    '$.staffing', '$.staffing.version.value', '$.proposals[].subject.value', '$.proposals[].basis.version.value',
    '$.phase.proposals[].value',
  ]
  const canonicalMap = (brand: string, path: string) => {
    // One question map shape is owned by each kind of question subject.
    if (brand === 'QuestionKey' && ['$.questions', '$.tasks[].questions', '$.proposals[].questions'].includes(path))
      return '$.questions'
    // Drafts and pinned versions carry the checked staffing shape by value.
    const field = brand === 'StaffKey' ? 'staff' : brand === 'SubscriptionKey' ? 'subscriptions' : undefined
    return field && staffingScopes.some((scope) => path === scope + '.' + field) ? '$.staffing.' + field : path
  }
  const sameType = (left: ts.Type, right: ts.Type) =>
    checker.isTypeAssignableTo(left, right) && checker.isTypeAssignableTo(right, left)
  if (project) visitData(checker, project, {
    map: (key, value, path) => {
      const brands = brandNames(checker, key).filter((name) => name.endsWith('Key'))
      const brand = brands[0]
      const canonicalKey = brand && keys.get(brand)
      // The checks map is keyed by staff like the staffing maps, but holds the staff's
      // recorded check facts rather than a copy of the staff record.
      if (brand === 'StaffKey' && brands.length === 1 && canonicalKey && sameType(key, canonicalKey) &&
          path === '$.checks') {
        const checks = recordTypes.get('StaffChecks')
        if (!checks || !sameType(value, checks))
          violations.add('Project map ' + checker.typeToString(key) + ' must use its exact Key and record type')
        const owners = paired.get(brand) ?? new Set<string>()
        owners.add('$.checks')
        paired.set(brand, owners)
        return
      }
      const record = brand && recordTypes.get(brand.slice(0, -3))
      if (!brand || brands.length !== 1 || !canonicalKey || !record ||
          !sameType(key, canonicalKey) || !sameType(value, record)) {
        violations.add('Project map ' + checker.typeToString(key) + ' must use its exact Key and record type')
        return
      }
      const owners = paired.get(brand) ?? new Set<string>()
      owners.add(canonicalMap(brand, path))
      paired.set(brand, owners)
    },
  })
  for (const name of keys.keys()) {
    const owners = paired.get(name)
    if (!owners) violations.add(name + ' has no matching Project map')
    else if (owners.size !== 1 && !(name === 'StaffKey' && owners.size === 2 &&
        owners.has('$.checks') && owners.has('$.staffing.staff')))
      violations.add(name + ' has multiple Project maps: ' + [...owners].sort().join(', '))
  }
  return [...violations].sort()
}
