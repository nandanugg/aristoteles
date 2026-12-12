import { Effect, Result } from 'effect'
import {
  Version, proposalItem,
  EventNumber, Name, Rationale, Timestamp, refuse, type Of, type Project, type Proposal, type Refusal, type StoredEvent,
} from '../schema/project.ts'
import { journalGuidance, type GuidanceStore, type Journal } from '../services/project.ts'
import { applyEvent, withCompletion } from '../state/project.ts'
import type { History } from '../state/history.ts'
import { sameGuidanceValue } from '../services/project.ts'

// The shared store records which project accepted a version, so one project's retry is
// idempotent and two projects never collide on the same event number.
export const guidanceSource = (journal: Journal): Of<typeof Name> => Name.make(journal.directory.href)

const valueOfProposal = (proposal: Proposal) => proposal.subject.value

// A first item version is 1; every later version is one past the basis it names.
const versionFor = (proposal: Proposal): Of<typeof Version> | undefined => {
  if (proposal.phase._tag !== 'Accepted') return undefined
  const item = proposalItem(proposal)
  return item ? { ...item, name: item.name, number: proposal.phase.number } : undefined
}

export const appendAcceptedGuidance = (
  journal: Journal, project: Project, history: History, events: readonly StoredEvent[],
): Effect.Effect<void, Refusal> => Effect.gen(function* () {
  let state = project
  let next = history
  for (const event of events) {
    const applied = applyEvent(state, event, next)
    if (Result.isFailure(applied)) return yield* Effect.fail(applied.failure)
    state = applied.success
    next = withCompletion(next, state, event)
    if (event.line !== 'Proposal') continue
    const proposal = state.proposals.get(event.key)
    if (proposal?.phase._tag !== 'Accepted' || proposal.phase.acceptedIn !== event.number) continue
    const value = valueOfProposal(proposal)
    const version = versionFor(proposal)
    if (!version || value._tag === 'Contract' || value._tag === 'Pick') continue
    // A first version fills a gap. A proposal with no basis must not silently become the
    // next version of an item another project already holds; it picks that item instead.
    const latest = journalGuidance(journal).latest(version.kind, version.name)
    if (proposal.basis._tag === 'None' && latest && latest.version !== version.number)
      return yield* Effect.fail(refuse('Stale', Rationale.make(
        'This guidance item is already in the shared store. Pick it instead of drafting it again.')))
    yield* journalGuidance(journal).append({
      kind: version.kind, name: version.name, value,
      source: guidanceSource(journal), acceptedIn: event.number,
      acceptedAt: event.at.toString(), version: version.number,
    })
  }
})

// Opening roles and staffing are guidance in force: activation records them as store items
// and applies the versions it finds or appends in the same journal transaction.
export const appendOpeningGuidance = (
  journal: Journal, project: Project, at: Of<typeof Timestamp>, acceptedIn: Of<typeof EventNumber>,
): Effect.Effect<readonly Of<typeof Version>[], Refusal> => Effect.gen(function* () {
  const store: GuidanceStore = journalGuidance(journal)
  const versions: Of<typeof Version>[] = []
  const keep = (kind: Of<typeof Version>['kind'], name: string, value: Parameters<typeof sameGuidanceValue>[0]) =>
    Effect.gen(function* () {
      const latest = store.latest(kind, name)
      if (latest && sameGuidanceValue(latest.value, value)) {
        versions.push({ kind, name: Name.make(String(name)), number: latest.version })
        return
      }
      const written = yield* store.append({
        kind, name: String(name), value, source: guidanceSource(journal),
        acceptedIn, acceptedAt: at.toString(),
      })
      versions.push({ kind, name: Name.make(String(name)), number: written.version })
    })
  for (const role of project.roles.values()) {
    yield* keep('Role', role.key, {
      _tag: 'Role', name: role.name,
      summary: role.responsibility.value.summary,
      introduction: role.responsibility.value.introduction,
      duties: role.responsibility.value.duties,
    })
  }
  yield* keep('Staffing', 'staffing', project.staffing)
  return versions
})

// The store's current value for every item this project follows, as the fold's snapshot.
export const snapshotOf = (journal: Journal) => journalGuidance(journal).snapshot()
