import { Schema } from 'effect'
import { EventNumber, ReadPosition, StoredActor, Timestamp } from './values.ts'

export type Party = 'Anyone' | 'Assignee' | 'Pipeline' | 'Reviewer' | 'Owner' | 'Recipient' | 'Proposer' | 'Engine' | 'Host' | 'Sender' | 'None'
// A move's party (and destinations) is fixed unless its checked input's tag selects it:
// Working.stop is owed by Sender for Drop and Engine for Budget; Requested.stopped is owed
// by Assignee for Work (Dropped | Raised) and Reviewer for Review (Dropped only).
// Keys are derived from each move's own input schema `_tag` literals so a key outside
// that input fails to type-check.
type TargetDuty<Key, Value = Party> = ReadonlyMap<Key, Value>
type InputTag<Move> = Move extends { readonly input: { readonly Type: infer T } }
  ? T extends { readonly _tag: infer Tag } ? Tag : never
  : never
type MoveEdges<Table, M> = {
  readonly [Move in keyof M]: {
    readonly to: readonly (keyof Table)[] | TargetDuty<InputTag<M[Move]>, readonly (keyof Table)[]>
    readonly input: Schema.Top
    readonly owes?: Party | TargetDuty<InputTag<M[Move]>>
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
export const partyFor = <Tag>(
  duty: Party | TargetDuty<Tag>, tag: Tag | undefined,
): Party | undefined =>
  typeof duty === 'string' ? duty : tag === undefined ? undefined : duty.get(tag)
export const line = <const Table extends Edges<Table>>(states: Table & {
  readonly [Phase in keyof Table]: { readonly from: Phase extends 'null' ? typeof Schema.Null : Schema.Literal<Phase & string> }
}): Table => states

type MoveOf<Table extends Edges<Table>> = {
  [Phase in keyof Table]: keyof Table[Phase]['moves']
}[keyof Table]
type TagOf<Table extends Edges<Table>> = {
  [Phase in keyof Table]: {
    [Move in keyof Table[Phase]['moves']]: InputTag<Table[Phase]['moves'][Move]>
  }[keyof Table[Phase]['moves']]
}[keyof Table]

export const edge = <Table extends Edges<Table>>(
  table: Table, from: keyof Table, move: MoveOf<Table>, to: keyof Table, tag?: TagOf<Table>,
): 'Allowed' | 'Blocked' => {
  for (const [key, entry] of Object.entries<{ readonly to: readonly (keyof Table)[] | TargetDuty<TagOf<Table>, readonly (keyof Table)[]> }>(table[from].moves)) {
    if (key !== move) continue
    const targets = entry.to instanceof Map
      ? (tag !== undefined ? (entry.to.get(tag) ?? []) : [...entry.to.values()].flat())
      : entry.to
    if (targets.includes(to)) return 'Allowed'
  }
  return 'Blocked'
}

const entry = { number: EventNumber, actor: StoredActor, read: ReadPosition, at: Timestamp }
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
        schema: Schema.Struct({ read: ReadPosition, ...fields, move: Schema.Literal(name), input }),
        party: definition.owes ?? states[phase].owes,
      }
    },
  }
}
