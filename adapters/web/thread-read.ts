// W5: the staff sidebar reads a T3 Code thread's live name and link from `t3 thread show`.
// Nothing here is stored or journaled; the read lives only for the page snapshot that asked
// for it. The fallback link is the same `threadHref` the rest of the page uses.
import {
  Words, runnerId, type Name, type Of, type Project, type StaffSessionKey,
} from '../../core/schema/project.ts'
import { resolveT3, t3ThreadShow } from '../live/t3-contract.ts'
import { threadHref } from '../words/project.ts'

export const readThreadNames = (
  dir: string,
  project: Project,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReadonlyMap<Of<typeof StaffSessionKey>, Readonly<{
  readonly name: Of<typeof Name> | null
  readonly href: Of<typeof Words>
}>> => {
  const reads = new Map<Of<typeof StaffSessionKey>, Readonly<{
    readonly name: Of<typeof Name> | null
    readonly href: Of<typeof Words>
  }>>()
  // Only Live/Paused sessions carry a Runner address; an Ended session has none to read.
  const sessions = [...project.sessions.values()].flatMap((session) =>
    (session._tag === 'Live' || session._tag === 'Paused') && session.address._tag === 'Thread'
      ? [{ key: session.key, thread: session.address.thread, runner: runnerId(session.address) }]
      : [])
  if (sessions.length === 0) return reads
  const binary = resolveT3(env)
  for (const session of sessions) {
    const fallback = { name: null, href: Words.make(threadHref(session.runner)) }
    if (binary === undefined) {
      reads.set(session.key, fallback)
      continue
    }
    const shown = t3ThreadShow(binary, dir, session.thread, env)
    reads.set(session.key, shown === null
      ? fallback
      : { name: shown.thread.name, href: Words.make(shown.thread.link?.toString() ?? fallback.href) })
  }
  return reads
}
