import { Schema } from 'effect'
import { EventNumber, Name, VersionNumber, type Of } from './values.ts'

// A guidance item is (kind, name): a Direction by its name, a Role by its role key (a
// responsibility edit is that role's next version), and staffing and settings by their fixed
// names. A Version names one accepted version of that item in the shared guidance store; it
// holds no copy of the value.
const kind = Schema.Literals([
  'Direction', 'Role', 'Staffing', 'Settings',
])
export const Version = Schema.Struct({
  kind, name: Name, number: VersionNumber,
})
export type Version = Of<typeof Version>

export const versionKey = ({ kind, name }: Pick<Version, 'kind' | 'name'>): Of<typeof Name> => Name.make(kind + '/' + name)

// One accepted version of an item, keyed for the fold's snapshot of the shared store. The
// snapshot holds every committed version, not only the latest, so an older reference resolves.
export const guidanceKey = ({ kind, name, number }: Version): Of<typeof Name> => Name.make(kind + '/' + name + '@' + number)

// A contract pin is task-specific and never lives in the guidance store, so it keeps the
// accepted value and instant it was pinned with.
export const versionOf = <S extends Schema.Top>(value: S) =>
  Schema.Struct({ number: VersionNumber, value, acceptedIn: EventNumber })

// A projection of one shared version: the item number and the value it resolves to.
export const itemVersionOf = <S extends Schema.Top>(value: S) =>
  Schema.Struct({ number: VersionNumber, value })

const keyPrefix = (kind: Version['kind'], name: Of<typeof Name>) => kind + '/' + name + '@'

export const latestGuidance = <V>(
  guidance: ReadonlyMap<Of<typeof Name>, V>, kind: Version['kind'], name: Of<typeof Name>,
): Readonly<{ number: Of<typeof VersionNumber>; value: V }> | undefined => {
  const prefix = keyPrefix(kind, name)
  let found: Readonly<{ number: Of<typeof VersionNumber>; value: V }> | undefined
  for (const [key, value] of guidance) {
    const text = String(key)
    if (!text.startsWith(prefix)) continue
    const raw = text.slice(prefix.length)
    if (!/^\d+$/u.test(raw)) continue
    const number = Number(raw)
    if (!Schema.is(VersionNumber)(number)) continue
    if (found === undefined || number > Number(found.number)) found = { number: VersionNumber.make(number), value }
  }
  return found
}

export const latestGuidanceItems = <V>(
  guidance: ReadonlyMap<Of<typeof Name>, V>, kind: Version['kind'],
): readonly Readonly<{ name: Of<typeof Name>; number: Of<typeof VersionNumber>; value: V }>[] => {
  const byName = new Map<string, Readonly<{ name: Of<typeof Name>; number: Of<typeof VersionNumber>; value: V }>>()
  const prefix = kind + '/'
  for (const [key, value] of guidance) {
    const text = String(key)
    if (!text.startsWith(prefix)) continue
    const at = text.lastIndexOf('@')
    if (at <= prefix.length) continue
    const rawNumber = text.slice(at + 1)
    if (!/^\d+$/u.test(rawNumber)) continue
    const number = Number(rawNumber)
    if (!Schema.is(VersionNumber)(number)) continue
    const name = Name.make(text.slice(prefix.length, at))
    const current = byName.get(String(name))
    if (current === undefined || number > Number(current.number))
      byName.set(String(name), { name, number: VersionNumber.make(number), value })
  }
  return [...byName.values()].sort((left, right) => String(left.name).localeCompare(String(right.name)))
}
