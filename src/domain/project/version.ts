import { Schema } from 'effect'
import { EventNumber, Name, VersionNumber, type Of } from './values.ts'

// A guidance item is (kind, name): a Direction by its name, a Role or Responsibility by its
// role key, and staffing and settings by their fixed names. A Version names one accepted
// version of that item in the shared guidance store; it holds no copy of the value.
export const GuidanceKind = Schema.Literals([
  'Direction', 'Role', 'Responsibility', 'Staffing', 'Settings',
])
export type GuidanceKind = Of<typeof GuidanceKind>
export const Version = Schema.Struct({
  kind: GuidanceKind, name: Name, number: VersionNumber,
})
export type Version = Of<typeof Version>

export const versionKey = ({ kind, name }: Pick<Version, 'kind' | 'name'>): Of<typeof Name> => Name.make(kind + '/' + name)

// A contract pin is task-specific and never lives in the guidance store, so it keeps the
// accepted value and instant it was pinned with.
export const versionOf = <S extends Schema.Top>(value: S) =>
  Schema.Struct({ number: VersionNumber, value, acceptedIn: EventNumber })
