import { Effect, Schema } from 'effect'
import { EventNumber, Rationale, ReadPosition, StoredActor, Timestamp, type Of } from './values.ts'

// The judged size of a proposed change: a Minor change is accepted on its fresh review; a
// Major one waits for the owner with its reason.
export const Risk = Schema.Union([
  Schema.TaggedStruct('Minor', {}),
  Schema.TaggedStruct('Major', { why: Rationale }),
])
export type Risk = Of<typeof Risk>

export type Party = 'Anyone' | 'Assignee' | 'Pipeline' | 'Reviewer' | 'Owner' | 'Recipient' | 'Proposer' | 'Engine' | 'Host' | 'Sender' | 'Staff' | 'None'
// A move's party is fixed unless its checked input's tag selects it: Working.stop is owed
// by Sender for Drop and Engine for Budget. Keys are derived from each move's own input
// schema `_tag` literals so a key outside that input fails to type-check.
type InputTag<Move> = Move extends { readonly input: { readonly Type: infer T } }
  ? T extends { readonly _tag: infer Tag } ? Tag : never
  : never
type MoveEdges<Table, M> = {
  readonly [Move in keyof M]: {
    readonly to: readonly (keyof Table)[]
    readonly input: Schema.Top
    readonly owes?: Party | ReadonlyMap<InputTag<M[Move]>, Party>
    readonly submission?: { readonly input: Schema.Top; readonly move: string }
  }
}
type Edges<Table> = {
  readonly [Phase in keyof Table]: {
    readonly from: Schema.Top
    readonly owes: Party
    readonly moves: MoveEdges<Table, Table[Phase] extends { readonly moves: infer M } ? M : never>
  }
}
export const line = <const Table extends Edges<Table>>(states: Table & {
  readonly [Phase in keyof Table]: { readonly from: Phase extends 'null' ? typeof Schema.Null : Schema.Literal<Phase & string> }
}): Table => states

type MoveOf<Table extends Edges<Table>> = {
  [Phase in keyof Table]: keyof Table[Phase]['moves']
}[keyof Table]

export const edge = <Table extends Edges<Table>>(
  table: Table, from: keyof Table, move: MoveOf<Table>, to: keyof Table,
): 'Allowed' | 'Blocked' => {
  for (const [key, entry] of Object.entries<{ readonly to: readonly (keyof Table)[] }>(table[from].moves)) {
    if (key !== move) continue
    if (entry.to.includes(to)) return 'Allowed'
  }
  return 'Blocked'
}

const entry = { number: EventNumber, actor: StoredActor, read: ReadPosition, at: Timestamp }
// A public request carries its move tag: the tag names the move the request carries and is
// filled from the move when an older client submits only line, move and input.
const requestTag = <const Tag extends string>(tag: Tag) =>
  Schema.Literal(tag).pipe(Schema.withDecodingDefaultKey(Effect.succeed(tag)))
export const protocol = <const Fields extends Schema.Struct.Fields, const Table extends Edges<Table>>(
  fields: Fields, states: Table,
) => {
  return {
    event<Phase extends keyof Table, Move extends keyof Table[Phase]['moves'] & string>(phase: Phase, move: Move) {
      const from: Table[Phase]['from'] = states[phase].from
      const moves: Table[Phase]['moves'] = states[phase].moves
      const input: Table[Phase]['moves'][Move]['input'] = moves[move].input
      return Schema.Struct({ ...entry, ...fields, from, move: Schema.Literal(move), input })
    },
    request<Phase extends keyof Table, Input extends { readonly input: Schema.Top; readonly move: string }>(
      phase: Phase, definition: Table[NoInfer<Phase>]['moves'][keyof Table[NoInfer<Phase>]['moves']] & { readonly submission: Input },
    ) {
      const input: Input['input'] = definition.submission.input
      const name: Input['move'] = definition.submission.move
      return {
        schema: Schema.Struct({
          _tag: requestTag(name), read: ReadPosition, ...fields,
          move: Schema.Literal(name), input,
        }),
        party: definition.owes ?? states[phase].owes,
      }
    },
    requestAs<Phase extends keyof Table,
      Input extends { readonly input: Schema.Top; readonly move: string },
      const Tag extends string, Arm extends Schema.Top>(
      phase: Phase, definition: Table[NoInfer<Phase>]['moves'][keyof Table[NoInfer<Phase>]['moves']] & { readonly submission: Input },
      input: Arm, tag: Tag,
    ) {
      const name: Input['move'] = definition.submission.move
      return {
        schema: Schema.Struct({
          _tag: requestTag(tag), read: ReadPosition, ...fields,
          move: Schema.Literal(name), input,
        }),
        party: definition.owes ?? states[phase].owes,
      }
    },
  }
}
