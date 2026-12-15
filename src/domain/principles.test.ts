import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { programs } from './architecture-projects.probe.ts'
import { nameKinds, projectVocabulary, recordPrincipleViolations, unruledNames } from './principles.probe.ts'

const root = resolve(import.meta.dir, '../..')
const records = 'src/domain/project/records.ts'
const values = 'src/domain/project/values.ts'

const readRuledNames = () => {
  const document = readFileSync(join(root, 'docs/names.md'), 'utf8')
  const table = document.split('| Kind | Ruled names |\n')[1]?.split(/\n\n/)[0]
  if (!table) throw new Error('Missing ruled names table in docs/names.md')
  const ruled = { State: new Set<string>(), Move: new Set<string>(), Tag: new Set<string>(), Field: new Set<string>() }
  for (const row of table.matchAll(/^\| (State|Move|Tag|Field) \| ((?:`[A-Za-z_]\w*`(?:, )?)+) \|$/gm)) {
    const kind = nameKinds.find((candidate) => candidate === row[1])
    if (!kind) throw new Error('Unknown name kind')
    for (const match of row[2]!.matchAll(/`(\w+)`/g)) {
      const name = match[1]!
      if (ruled[kind].has(name)) throw new Error('Duplicate ruling for ' + kind + ' ' + name)
      ruled[kind].add(name)
    }
  }
  return ruled
}

test('the engine and browser use only the names ruled in docs/names.md', () => {
  const ruled = readRuledNames()
  const graphs = programs(root)
  // B32 rules `next` as a Field on the derived host review queue (core/state/host-review.ts).
  // That Field is ruled in the table but lives outside the scanned trees; `next` is already
  // present as the ruled move. B34 rules the page's owner-wait badge `Relay`, which only the
  // page declares (`Activation` is also an ActMove arm in both graphs).
  expect(ruled.Field.has('next')).toBe(true)
  const derivedQueueFields = new Set(['Field next'])
  const pageBadges = new Set(['Tag Relay'])
  for (const graph of [graphs.engine, graphs.browser]) {
    const actual = projectVocabulary(graph, root)
    expect(unruledNames(actual, ruled)).toEqual([])
    expect(unruledNames(ruled, actual).filter((name) =>
      !derivedQueueFields.has(name) && !pageBadges.has(name))).toEqual([])
  }
}, 60_000)

test('ruled-name gate follows computed literal input, line entries and record fields', () => {
  const { engine } = programs(root, {
    'src/domain/project/unruled.ts': `
      import { Schema } from 'effect'
      import { line } from './lines.ts'
      const marker = 'UnruledTag'
      export const Store = Schema.TaggedStruct(marker, { unruledField: Schema.Int })
      export const custom = line({
        UnruledPhase: { from: Schema.Literal('UnruledPhase'), owes: 'Engine', moves: {
          unruledMove: { to: ['UnruledPhase'], input: Store },
        } },
      })
    `,
  })
  expect(unruledNames(projectVocabulary(engine, root), readRuledNames())).toEqual([
    'State UnruledPhase', 'Move unruledMove', 'Tag UnruledTag', 'Field unruledField',
  ])
})

test('the derived name gate reads a core/derived/project view alias', () => {
  const { engine } = programs(root, {
    'core/derived/project/unruled.ts': `
      export type UnruledView =
        | { readonly _tag: 'UnruledViewState' }
        | { readonly _tag: 'Other'; readonly for: 'UnruledStep' }
    `,
  })
  const unruled = unruledNames(projectVocabulary(engine, root), readRuledNames())
  expect(unruled).toEqual(expect.arrayContaining(['Tag UnruledViewState', 'Tag UnruledStep']))
})

test('the project graphs use checked record keys and tagged stored fields without double casts', () => {
  const graphs = programs(root)
  for (const graph of [graphs.engine, graphs.browser]) expect(recordPrincipleViolations(graph, root)).toEqual([])
})

test('the record gate detects alias casts, Id brands, nullable fields and missing or duplicate maps', () => {
  const { engine } = programs(root, {
    [values]: readFileSync(join(root, values), 'utf8') + `
      export const OrphanKey = Schema.String.pipe(Schema.brand('OrphanKey'))
      export const OldId = Schema.String.pipe(Schema.brand('OldId'))
      export type LegacyId = string & import('effect').Brand.Brand<'LegacyId'>
    `,
    [records]: readFileSync(join(root, records), 'utf8').replace('  owner: Owner,', `
      owner: Owner,
      nullable: Schema.Union([Schema.String, Schema.Null]),
      encoded: Schema.NullOr(Schema.String),
      spareTasks: recordsByKey(Task, TaskKey),`),
    'core/state/cast.ts': `type Unchecked = unknown; export const cast = (input: string) => (input as Unchecked) as { code: string }`,
    'core/derived/project/cast.ts': `export const cast = (input: string) => <{ code: string }><unknown>input`,
  })
  const findings = recordPrincipleViolations(engine, root)
  expect(findings).toEqual(expect.arrayContaining([
    'OrphanKey has no matching Project map',
    'TaskKey has multiple Project maps: $.spareTasks, $.tasks',
    'core/derived/project/cast.ts:1 casts through unknown',
    'core/state/cast.ts:1 casts through unknown',
    'src/domain/project/records.ts: Project.encoded is nullable',
    'src/domain/project/records.ts: Project.nullable is nullable',
    'src/domain/project/values.ts: LegacyId is an Id brand',
    'src/domain/project/values.ts: OldId is an Id brand',
  ]))
})
