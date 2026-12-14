// Turn an Effect Schema AST into checked help text: objects with required and optional
// fields, every union arm, arrays and non-empty arrays, literals, one-line checks, and the
// meaning a schema carries in its description annotation. The command help is generated from
// the same schemas the CLI decodes with, so it cannot drift from them.
import type { Schema, SchemaAST } from 'effect'
import { FileContents, type Of } from '../../core/schema/project.ts'

type Ast = SchemaAST.AST

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null

const annotationsOf = (ast: Ast): Readonly<Record<string, unknown>> | undefined => {
  const annotations = ast.annotations
  return isRecord(annotations) ? annotations : undefined
}

// The schema's identifier annotation names the input on its `input:` header line.
export const schemaIdentifier = (schema: { readonly ast: Ast } | Schema.Top): string | undefined => {
  const ast = 'ast' in schema ? schema.ast : schema
  const identifier = annotationsOf(ast)?.identifier
  return typeof identifier === 'string' && identifier.trim() !== '' ? identifier.trim() : undefined
}

const checkAnnotationsOf = (ast: Ast): ReadonlyArray<Readonly<Record<string, unknown>>> =>
  (ast.checks ?? []).flatMap((check) => isRecord(check.annotations) ? [check.annotations] : [])

const descriptionOf = (ast: Ast): string | undefined => {
  const direct = annotationsOf(ast)?.description
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim()
  for (const check of checkAnnotationsOf(ast)) {
    const description = check.description
    if (typeof description === 'string' && description.trim() !== '') return description.trim()
  }
  if (ast.encoding !== undefined) {
    for (const link of ast.encoding) {
      const description = descriptionOf(link.to)
      if (description !== undefined) return description
    }
  }
  return undefined
}

const descriptionsOf = (ast: Ast): readonly string[] => {
  const found: string[] = []
  const add = (value: unknown) => {
    if (typeof value === 'string' && value.trim() !== '' && !found.includes(value.trim())) found.push(value.trim())
  }
  add(annotationsOf(ast)?.description)
  for (const check of checkAnnotationsOf(ast)) add(check.description)
  if (ast.encoding !== undefined) for (const link of ast.encoding) for (const item of descriptionsOf(link.to)) add(item)
  return found
}

const patternOf = (annotations: Readonly<Record<string, unknown>>): string | undefined => {
  const representation = annotations.representation
  if (!isRecord(representation) || representation.id !== 'effect/schema/isPattern') return undefined
  const payload = representation.payload
  if (!isRecord(payload) || typeof payload.source !== 'string') return undefined
  const flags = typeof payload.flags === 'string' ? payload.flags : ''
  return `/${payload.source}/${flags}`
}

const oneLine = (text: string): string => text.replaceAll(/\s+/gu, ' ').trim()

const checkNotes = (ast: Ast): readonly string[] => {
  const notes: string[] = []
  for (const annotations of checkAnnotationsOf(ast)) {
    const pattern = patternOf(annotations)
    if (pattern !== undefined) {
      notes.push(`matches ${pattern}`)
      continue
    }
    const expected = annotations.expected
    if (typeof expected !== 'string' || expected.trim() === '') continue
    const representation = annotations.representation
    if (isRecord(representation) && representation.id === 'effect/schema/isInt') {
      notes.push('integer')
      continue
    }
    const note = oneLine(expected)
    if (!notes.includes(note)) notes.push(note)
  }
  return notes
}

const isOptional = (ast: Ast): boolean =>
  ast.context?.isOptional === true ||
  (ast.encoding?.some((link) => link.to.context?.isOptional === true) ?? false)

const notesSuffix = (ast: Ast): string => {
  const notes = checkNotes(ast)
  const descriptions = descriptionsOf(ast)
  const parts: string[] = []
  if (notes.length > 0) parts.push(`[${notes.join('; ')}]`)
  if (descriptions.length > 0) parts.push(`— ${descriptions.join(' ')}`)
  return parts.length > 0 ? ' ' + parts.join(' ') : ''
}

const withNotes = (text: string, ast: Ast): string => text + notesSuffix(ast)

const renderNode = (ast: Ast, indent: string, seen: ReadonlySet<Ast>): readonly string[] => {
  if (seen.has(ast)) return [`${indent}<recursive>`]
  const nextSeen = new Set(seen).add(ast)
  switch (ast._tag) {
    case 'String':
      return [`${indent}${withNotes('String', ast)}`]
    case 'Number':
      return [`${indent}${withNotes('Number', ast)}`]
    case 'Boolean':
      return [`${indent}${withNotes('Boolean', ast)}`]
    case 'BigInt':
      return [`${indent}${withNotes('BigInt', ast)}`]
    case 'Symbol':
      return [`${indent}${withNotes('Symbol', ast)}`]
    case 'Null':
      return [`${indent}null`]
    case 'Undefined':
      return [`${indent}undefined`]
    case 'Void':
      return [`${indent}void`]
    case 'Never':
      return [`${indent}never`]
    case 'Unknown':
      return [`${indent}${withNotes('unknown', ast)}`]
    case 'Any':
      return [`${indent}${withNotes('any', ast)}`]
    case 'Literal':
      return [`${indent}${withNotes(JSON.stringify(ast.literal), ast)}`]
    case 'ObjectKeyword':
      return [`${indent}object`]
    case 'TemplateLiteral':
      return [`${indent}${withNotes('String', ast)}`]
    case 'Enum': {
      const values = (ast as unknown as { readonly enums?: ReadonlyArray<{ readonly literal: unknown }> }).enums
      const literals = values !== undefined ? values.map(({ literal }) => JSON.stringify(literal)).join(' | ')
        : 'Enum'
      return [`${indent}${withNotes(literals, ast)}`]
    }
    case 'Arrays': {
      const nonEmpty = ast.elements.length === 1 && ast.rest.length === 1
      const elements = nonEmpty ? ast.rest : ast.elements.length > 0 && ast.rest.length === 0 ? ast.elements : ast.rest
      if (nonEmpty || (ast.elements.length === 0 && ast.rest.length === 1)) {
        const element = elements[0]
        if (element === undefined) return [`${indent}Array<unknown>`]
        const inner = renderNode(element, `${indent}  `, nextSeen)
        const first = inner[0]!.slice(indent.length + 2)
        const head = `${indent}${nonEmpty ? 'NonEmptyArray' : 'Array'}<${first}`
        if (inner.length === 1) return [`${withNotes(head + '>', ast)}`]
        const suffix = notesSuffix(ast)
        return [head, ...inner.slice(1).map((line, index) => index === inner.length - 2 ? line + suffix : line), `${indent}>`]
      }
      if (ast.elements.length > 0 && ast.rest.length === 0) {
        const lines: string[] = []
        for (const [index, element] of ast.elements.entries()) {
          const inner = renderNode(element, `${indent}  `, nextSeen)
          const first = inner[0]!.slice(indent.length + 2)
          if (index === 0) lines.push(`${indent}[${first}`)
          else lines.push(`${indent}  ${first}`)
          lines.push(...inner.slice(1))
        }
        lines.push(`${indent}]`)
        return lines
      }
      if (ast.rest.length > 1) {
        const inner = ast.rest.flatMap((element) => renderNode(element, `${indent}  `, nextSeen))
        return [`${indent}Tuple`, ...inner]
      }
      return [`${indent}${withNotes('Array<unknown>', ast)}`]
    }
    case 'Objects': {
      const description = descriptionsOf(ast)
      const comment = description.length > 0 ? ` — ${description.join(' ')}` : ''
      const properties = ast.propertySignatures
      const indexes = ast.indexSignatures
      if (properties.length === 0 && indexes.length === 0) return [`${indent}{}${comment}`]
      const lines: string[] = [`${indent}{${comment}`]
      for (const property of properties) {
        const name = String(property.name)
        const type = property.type
        const optional = isOptional(type)
        if (type._tag === 'Union') {
          lines.push(`${indent}  ${name}${optional ? '?' : ''}:`)
          lines.push(...renderNode(type, `${indent}    `, nextSeen))
        } else {
          const inner = renderNode(type, `${indent}  `, nextSeen)
          const first = inner[0]!.slice(indent.length + 2)
          lines.push(`${indent}  ${name}${optional ? '?' : ''}: ${first}`)
          lines.push(...inner.slice(1))
        }
      }
      for (const index of indexes) {
        const key = renderNode(index.parameter, '', nextSeen).join(' ')
        const value = renderNode(index.type, `${indent}  `, nextSeen)
        lines.push(`${indent}  [key: ${key}]: ${value[0]!.slice(indent.length + 2)}`)
        lines.push(...value.slice(1))
      }
      lines.push(`${indent}}`)
      return lines
    }
    case 'Union': {
      const description = descriptionsOf(ast)
      if (ast.types.every((member) => member._tag === 'Literal' || member._tag === 'String' ||
          member._tag === 'Number' || member._tag === 'Boolean' || member._tag === 'Null')) {
        const rendered = ast.types.map((member) => renderNode(member, '', nextSeen).join(' ').trim()).join(' | ')
        return [`${indent}${withNotes(rendered, ast)}`]
      }
      const members = ast.types.flatMap((member) =>
        member._tag === 'Union' && member.annotations === undefined && member.checks === undefined
          ? member.types : [member])
      const lines: string[] = []
      for (const member of members) {
        const inner = renderNode(member, `${indent}  `, nextSeen)
        const first = inner[0]!.slice(indent.length + 2)
        lines.push(`${indent}  | ${first}`)
        lines.push(...inner.slice(1))
      }
      if (description.length > 0) lines.push(`${indent}  — ${description.join(' ')}`)
      return lines
    }
    case 'Declaration': {
      const representation = annotationsOf(ast)?.representation
      if (isRecord(representation) && representation.id === 'effect/schema/ReadonlyMap' &&
          ast.encoding !== undefined) {
        const source = ast.encoding[0]?.to
        if (source !== undefined) {
          const rendered = renderNode(source, indent, nextSeen)
          const description = descriptionsOf(ast)
          if (description.length === 0) return rendered
          return [...rendered.slice(0, -1), rendered.at(-1)?.trimEnd() ?? '', `${indent}// ${description.join(' ')}`]
        }
      }
      const expected = annotationsOf(ast)?.expected
      const label = typeof expected === 'string' && expected !== '' ? expected : 'Declaration'
      return [`${indent}${withNotes(label, ast)}`]
    }
    case 'Suspend': {
      const lazy = (ast as unknown as { readonly lazy?: () => Ast }).lazy
      return lazy !== undefined ? renderNode(lazy(), indent, nextSeen) : [`${indent}<recursive>`]
    }
    default:
      return [`${indent}${withNotes(String((ast as { readonly _tag?: unknown })._tag ?? 'unknown'), ast)}`]
  }
}

// Render one schema as lines starting at `indent`. The CLI help prints its name on the input
// line and the rendered type below it.
export const schemaTextLines = (
  schema: { readonly ast: Ast } | Schema.Top, indent = '    ',
): readonly Of<typeof FileContents>[] => {
  const ast = 'ast' in schema ? schema.ast : schema
  return renderNode(ast, indent, new Set()).map((line) => FileContents.make(line))
}

