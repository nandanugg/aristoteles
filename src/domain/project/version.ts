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

// A projection of one shared version: the item number and the value it resolves to. The
// local instant a project adopted it lives on its pick, never copied here.
export const itemVersionOf = <S extends Schema.Top>(value: S) =>
  Schema.Struct({ number: VersionNumber, value })

// A project's pick: the shared version it follows and the local event that adopted it. The
// event is the project's own fact; the version names the shared item it follows.
export const Picked = Schema.Struct({ ...Version.fields, acceptedIn: EventNumber })
export type Picked = Of<typeof Picked>
