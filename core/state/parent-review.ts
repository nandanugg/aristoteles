import { Result } from 'effect'
import { completionBefore, resolveResult, type History } from './history.ts'
export { resolveResult } from './history.ts'
import {
  EventNumber, FileContents, LineNumber, Name, Quote, QuoteText, Rationale, carriedKeys, carriedResults, finishedParts, parentOf, quoteIn, refuse, sameObservation, settingsOf, taskMembership,
  type BreakingOutcome, type CollectedResults, type CompletedResult, type PromiseCitation, type Lines, type Of, type PartResult,
  type Project, type ProposalValue, type Refusal, type ReturnReason, type StoredEvent, type Task, type Evidence, type WholeFile,
} from '../schema/project.ts'

const currentResult = (task: Task): Of<typeof PartResult> | undefined =>
  task.phase._tag === 'Done' ? { task: task.key, doneIn: task.changedIn } : undefined

const sameResult = (left: Of<typeof PartResult>, right: Of<typeof PartResult>): boolean =>
  left.task === right.task && left.doneIn === right.doneIn

export type CollectedReview = {
  readonly reference: Of<typeof PartResult>
  readonly completion: CompletedResult
  readonly inputs: readonly CollectedReview[]
}

export const collectedReview = (
  project: Project, history: History, collection: Of<typeof CollectedResults>,
): Result.Result<readonly CollectedReview[], Refusal> => {
  const inputs: CollectedReview[] = []
  for (const reference of collection.results) {
    const completion = reference.doneIn < collection.reportedIn ? resolveResult(project, history, reference) : undefined
    if (!completion)
      return Result.fail(refuse('InvalidEvidence', Rationale.make('A collected result does not resolve to its exact Done event.')))
    const nested = completion.result._tag === 'CollectedResults' ? collectedReview(project, history, completion.result) : Result.succeed([])
    if (Result.isFailure(nested)) return nested
    inputs.push({ reference, completion, inputs: nested.success })
  }
  return Result.succeed(inputs)
}

export const reviewFiles = (input: CollectedReview): readonly { source: Of<typeof PartResult>; file: WholeFile }[] =>
  input.completion.result._tag === 'Attempt'
    ? input.completion.result.files.map((file) => ({ source: input.reference, file }))
    : input.inputs.flatMap(reviewFiles)

export const quoteAt = (file: WholeFile, quote: Of<typeof Quote>): 'Found' | 'Missing' =>
  file.path === quote.file
    ? quoteIn(quote, file.image._tag === 'Present' ? file.image.contents : file.image.previousContents)
    : 'Missing'

export const findQuotedFile = <Source extends ReturnType<typeof reviewFiles>[number]>(
  sources: readonly Source[], evidence: Of<typeof Evidence>,
): Source | undefined => {
  if (evidence.observed._tag !== 'Quote') return undefined
  const quote = evidence.observed
  const matches = sources.filter(({ file, source }) =>
    (evidence.source._tag !== 'Part' || sameResult(source, evidence.source)) && quoteAt(file, quote) === 'Found')
  return matches.length === 1 ? matches[0] : undefined
}

type FileSource = ReturnType<typeof reviewFiles>[number]

const completionReview = (project: Project, history: History, reference: Of<typeof PartResult>): CollectedReview | undefined => {
  const completion = resolveResult(project, history, reference)
  if (!completion) return undefined
  if (completion.result._tag === 'Attempt') return { reference, completion, inputs: [] }
  const nested = collectedReview(project, history, completion.result)
  return Result.isSuccess(nested) ? { reference, completion, inputs: nested.success } : undefined
}

const fileText = (file: WholeFile): string =>
  file.image._tag === 'Present' ? file.image.contents : file.image.previousContents

const textLines = (text: string): readonly string[] => {
  const lines = text.split(/\r?\n/u)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

const linesAt = (text: string, { first, last }: Of<typeof Lines>): readonly string[] | undefined => {
  const lines = textLines(text)
  return first <= last && last <= lines.length ? lines.slice(first - 1, last) : undefined
}

const sharesLine = (left: Of<typeof Lines>, right: Of<typeof Lines>): boolean =>
  left.first <= right.last && right.first <= left.last

type Owners = Map<Of<typeof LineNumber>, readonly Of<typeof PartResult>[]>

const ownersUnion = (
  left: readonly Of<typeof PartResult>[], right: readonly Of<typeof PartResult>[],
): readonly Of<typeof PartResult>[] => {
  const merged = [...left]
  for (const owner of right) if (!merged.some((other) => sameResult(other, owner))) merged.push(owner)
  return merged
}

const addOwners = (owners: Owners, line: Of<typeof LineNumber>, added: readonly Of<typeof PartResult>[]) => {
  if (added.length) owners.set(line, ownersUnion(owners.get(line) ?? [], added))
}

const lineRange = ({ first, last }: Of<typeof Lines>): readonly Of<typeof LineNumber>[] => {
  const lines: Of<typeof LineNumber>[] = []
  for (let line = Number(first); line <= Number(last); line++) lines.push(LineNumber.make(line))
  return lines
}

const declaredWriters = (file: WholeFile, reference: Of<typeof PartResult>): Owners => {
  const writers: Owners = new Map()
  for (const lines of file.changed) for (const line of lineRange(lines)) writers.set(line, [reference])
  return writers
}

const changedRanges = (owners: Owners): readonly Of<typeof Lines>[] => {
  const lines = [...owners.keys()].filter((line) => (owners.get(line)?.length ?? 0) > 0)
    .sort((left, right) => Number(left) - Number(right))
  const ranges: Of<typeof Lines>[] = []
  for (const line of lines) {
    const last = ranges.at(-1)
    if (last && Number(last.last) + 1 === Number(line))
      ranges[ranges.length - 1] = { first: last.first, last: line }
    else ranges.push({ first: line, last: line })
  }
  return ranges
}

const wholeFile = (
  path: WholeFile['path'], text: readonly string[], owners: Owners, deleted = false,
): WholeFile => ({
  path,
  image: deleted
    ? { _tag: 'Deleted', previousContents: FileContents.make(text.join('\n')) }
    : { _tag: 'Present', contents: FileContents.make(text.join('\n')) },
  changed: changedRanges(owners),
})

// The current serial whole: the latest part's result is the real file when the chain is
// serial, so its own image is used and the earlier changes are traced inside it. Where no
// real file exists (an earlier repair landed after a later Done, or parallel parts edited
// different lines), the changed lines are placed in Done order. A changed line that cannot
// be placed, or that no later changed range explains, is refused instead of skipped.
export type CurrentFile = {
  readonly path: WholeFile['path']
  readonly file: WholeFile
  readonly writers: Owners
  readonly owners: Owners
}
export type CurrentCollection = ReadonlyMap<WholeFile['path'], CurrentFile>

type Contribution = {
  readonly reference: Of<typeof PartResult>
  readonly file: WholeFile
  readonly writers: Owners
}

const samePart = (left: Of<typeof PartResult>, right: Of<typeof PartResult>): boolean =>
  sameResult(left, right)

// A reference names the exact result of a task at or below the direct part's key.
const withinPart = (project: Project, reference: Of<typeof PartResult>, direct: Of<typeof PartResult>): boolean => {
  if (samePart(reference, direct)) return true
  let parent = parentOf(project, reference.task)
  while (parent) {
    if (parent.key === direct.task && parent.changedIn === direct.doneIn) return true
    parent = parentOf(project, parent.key)
  }
  return false
}

// The later direct part was built on the earlier one through its Serial order.
const serialSuccessor = (project: Project, later: Of<typeof PartResult>, earlier: Of<typeof PartResult>): boolean => {
  const parent = parentOf(project, later.task)
  if (!parent || parent.key !== parentOf(project, earlier.task)?.key || parent.work._tag !== 'Parent') return false
  const { partition } = parent.work
  const follows = (key: Task['key'], seen: Set<string>): boolean => {
    if (key === earlier.task) return true
    if (seen.has(String(key))) return false
    seen.add(String(key))
    const part = partition.parts.find(({ task }) => task === key)
    return part?.order._tag === 'Serial' && part.order.after.some((dep) => follows(dep, seen))
  }
  return follows(later.task, new Set())
}

const place = (contribution: Contribution, lines: Of<typeof Lines>, cells: readonly { readonly text: string }[]) => {
  const replacement = linesAt(fileText(contribution.file), lines)
  return replacement && Number(lines.last) <= cells.length ? replacement : undefined
}

export const currentCollectedFiles = (
  project: Project, history: History, collection: Of<typeof CollectedResults>,
): Result.Result<CurrentCollection, Refusal> => {
  const unplaceable = () => Result.fail(refuse('InvalidEvidence',
    Rationale.make('Place every changed line of a collected result in the parent’s real file.')))
  const untraceable = () => Result.fail(refuse('InvalidEvidence',
    Rationale.make('Trace each changed line to the part that wrote it.')))
  const writtenTwice = () => Result.fail(refuse('InvalidEvidence',
    Rationale.make('Write each changed line by one part.')))
  const collected = collectedReview(project, history, collection)
  if (Result.isFailure(collected)) return Result.fail(collected.failure)
  const contributions = new Map<WholeFile['path'], Contribution[]>()
  const contribute = (contribution: Contribution) => {
    const list = contributions.get(contribution.file.path) ?? []
    list.push(contribution)
    contributions.set(contribution.file.path, list)
  }
  for (const input of collected.success) {
    if (input.completion.result._tag === 'Attempt') {
      for (const file of input.completion.result.files)
        contribute({ reference: input.reference, file, writers: declaredWriters(file, input.reference) })
      continue
    }
    const nested = currentCollectedFiles(project, history, input.completion.result)
    if (Result.isFailure(nested)) return Result.fail(nested.failure)
    for (const current of nested.success.values())
      contribute({ reference: input.reference, file: current.file, writers: current.writers })
  }
  const files: Map<WholeFile['path'], CurrentFile> = new Map()
  for (const [path, list] of contributions) {
    const ordered = [...list].sort((left, right) => Number(left.reference.doneIn) - Number(right.reference.doneIn))
    const serial = ordered.length > 1 && ordered.slice(1).every((contribution, index) =>
      serialSuccessor(project, contribution.reference, ordered[index]!.reference))
    if (serial) {
      const latest = ordered.at(-1)!
      const text = textLines(fileText(latest.file))
      const writers: Owners = new Map()
      const owners: Owners = new Map()
      for (const [line, refs] of latest.writers) {
        addOwners(writers, line, refs)
        addOwners(owners, line, refs)
      }
      for (const contribution of ordered.slice(0, -1)) for (const lines of contribution.file.changed) {
        const wrote = linesAt(fileText(contribution.file), lines)
        const stands = linesAt(text.join('\n'), lines)
        if (!wrote || !stands) return unplaceable()
        // Keep every line of the earlier edit that still stands. A line the real file
        // changed must be covered by a later declared change; a partial overlap that
        // leaves one of the earlier part's lines unexplained refuses the whole image.
        for (const line of lineRange(lines)) {
          const index = Number(line) - Number(lines.first)
          if (wrote[index] === stands[index]) {
            addOwners(writers, line, contribution.writers.get(line) ?? [contribution.reference])
            addOwners(owners, line, contribution.writers.get(line) ?? [contribution.reference])
            continue
          }
          if (!latest.file.changed.some((span) => span.first <= line && line <= span.last)) return untraceable()
        }
      }
      files.set(path, { path, file: wholeFile(path, text, owners, latest.file.image._tag === 'Deleted'), writers, owners })
      continue
    }
    const base = ordered[0]!
    const cells = textLines(fileText(base.file)).map((text, index) => {
      const writers = base.writers.get(LineNumber.make(index + 1)) ?? []
      return { text, writers, owners: writers.length ? [base.reference] : [] as readonly Of<typeof PartResult>[] }
    })
    for (const contribution of ordered.slice(1)) {
      for (const lines of contribution.file.changed) {
        const replacement = place(contribution, lines, cells)
        if (!replacement) return unplaceable()
        const start = Number(lines.first) - 1
        // Without a serial chain there is no real file to prefer: a later part that would
        // replace another part's changed line leaves its owner open, so the whole image is
        // refused instead of letting the later Done win. Identical text keeps both writers.
        if (replacement.some((text, offset) => {
          const existing = cells[start + offset]
          return existing !== undefined && existing.writers.length > 0 && existing.text !== text
        })) return writtenTwice()
        const next = replacement.map((text, offset) => {
          const existing = cells[start + offset]
          const writers = contribution.writers.get(LineNumber.make(Number(lines.first) + offset)) ?? [contribution.reference]
          const owners = [contribution.reference]
          return existing?.text === text
            ? { text, writers: ownersUnion(existing.writers, writers), owners: ownersUnion(existing.owners, owners) }
            : { text, writers, owners }
        })
        cells.splice(start, Number(lines.last) - Number(lines.first) + 1, ...next)
      }
    }
    const writers: Owners = new Map()
    const owners: Owners = new Map()
    const text = cells.map((cell, index) => {
      const line = LineNumber.make(index + 1)
      addOwners(writers, line, cell.writers)
      addOwners(owners, line, cell.owners)
      return cell.text
    })
    files.set(path, { path, file: wholeFile(path, text, owners, ordered.at(-1)!.file.image._tag === 'Deleted'), writers, owners })
  }
  return Result.succeed(files)
}

export const currentQuoteAt = (file: CurrentFile, quote: Of<typeof Quote>) => {
  const text = linesAt(fileText(file.file), quote.lines)
  if (!text || text.join('\n') !== quote.text) return undefined
  const owners: Of<typeof PartResult>[] = []
  const writers: Of<typeof PartResult>[] = []
  for (const line of lineRange(quote.lines)) {
    for (const owner of file.owners.get(line) ?? [])
      if (!owners.some((other) => sameResult(other, owner))) owners.push(owner)
    for (const writer of file.writers.get(line) ?? [])
      if (!writers.some((other) => sameResult(other, writer))) writers.push(writer)
  }
  return { text: QuoteText.make(text.join('\n')), owners, writers }
}

// A current citation matches the composed text. A changed line must be written by the
// cited part (or, without a source, by exactly one part); an unchanged line may cite any
// part whose result contains it. A span across owners is ambiguous and refused.
export const findCurrentQuote = <Source extends { readonly source: Of<typeof PartResult>; readonly file: WholeFile }>(
  current: CurrentCollection, sources: readonly Source[], evidence: Of<typeof Evidence>,
): { readonly file: CurrentFile; readonly source: Source; readonly owners: readonly Of<typeof PartResult>[]; readonly writers: readonly Of<typeof PartResult>[] } | undefined => {
  if (evidence.observed._tag !== 'Quote') return undefined
  const quote = evidence.observed
  const file = current.get(quote.file)
  if (!file) return undefined
  const view = currentQuoteAt(file, quote)
  if (!view) return undefined
  const written = (source: Of<typeof PartResult>) =>
    lineRange(quote.lines).every((line) => (file.owners.get(line)?.length ?? 0) === 0 ||
      (file.writers.get(line) ?? []).some((writer) => sameResult(writer, source)) ||
      (file.owners.get(line) ?? []).some((owner) => sameResult(owner, source)))
  const matches = sources.filter(({ source, file: own }) =>
    (evidence.source._tag !== 'Part' || sameResult(source, evidence.source)) && quoteAt(own, quote) === 'Found')
    .filter(({ source }) => written(source))
  return matches.length === 1 ? { file, source: matches[0]!, ...view } : undefined
}

// One source per path in a reviewed image. Two providers would leave the reassembled line open.
const byPath = (sources: readonly FileSource[]): Map<string, FileSource> | undefined => {
  const files = new Map<string, FileSource>()
  for (const source of sources) {
    if (files.has(source.file.path)) return undefined
    files.set(source.file.path, source)
  }
  return files
}

// Apply the repaired text to the later image, then check the later edit is still at its lines.
const composedText = (
  own: WholeFile, base: WholeFile,
): readonly string[] | undefined => {
  if (base.changed.some((lines) => own.changed.some((other) => sharesLine(lines, other)))) return undefined
  const text = [...textLines(fileText(own))]
  for (const lines of [...base.changed].sort((left, right) => right.first - left.first)) {
    const replacement = linesAt(fileText(base), lines)
    if (!replacement || lines.last > text.length) return undefined
    text.splice(lines.first - 1, lines.last - lines.first + 1, ...replacement)
  }
  return text
}

// The later change still applies when the repair left its lines and the text it wrote alone.
const changeApplies = (own: readonly FileSource[], repaired: readonly FileSource[]): boolean => {
  const images = byPath(repaired)
  if (!images) return false
  for (const { file } of own) {
    const base = images.get(file.path)
    if (!base) continue
    if (base.file.image._tag === 'Deleted') {
      if (file.image._tag === 'Present') return false
      continue
    }
    const composed = composedText(file, base.file)
    if (!composed) return false
    for (const lines of file.changed) {
      const wrote = linesAt(fileText(file), lines)
      const stands = linesAt(composed.join('\n'), lines)
      if (!wrote || !stands || wrote.join('\n') !== stands.join('\n')) return false
    }
  }
  return true
}

// The reassembled image keeps the later change at its lines and the repaired text everywhere else.
const reassembledFile = (
  own: readonly FileSource[], repaired: readonly FileSource[], quote: Of<typeof Quote>,
): WholeFile | undefined => {
  const ownImages = byPath(own)
  const repairedImages = byPath(repaired)
  if (!ownImages || !repairedImages) return undefined
  const written = ownImages.get(quote.file)?.file
  const base = repairedImages.get(quote.file)?.file
  if (written && base && written.changed.some((lines) => sharesLine(lines, quote.lines))) return written
  return base ?? written
}

// The quoted fact still holds when its passage is still in the image its review read.
const factsHold = (
  project: Project, history: History, own: CollectedReview, repaired: readonly FileSource[],
): boolean => {
  const files = reviewFiles(own)
  for (const outcome of own.completion.outcomes) {
    const { evidence } = outcome
    if (evidence.observed._tag !== 'Quote') continue
    const quote = evidence.observed
    if (evidence.source._tag === 'Part') {
      const source = project.tasks.get(evidence.source.task)
      const reference = source?.phase._tag === 'Done' && source.changedIn > evidence.source.doneIn
        ? { task: source.key, doneIn: source.changedIn } : evidence.source
      const review = completionReview(project, history, reference)
      const file = review && byPath(reviewFiles(review))?.get(quote.file)?.file
      if (!file || quoteAt(file, quote) !== 'Found') return false
      continue
    }
    const file = reassembledFile(files, repaired, quote)
    if (!file || quoteAt(file, quote) !== 'Found') return false
  }
  return true
}

const consumedBase = (history: History, key: Task['key'], before: Of<typeof PartResult>['doneIn']) =>
  completionBefore(history, key, before)

// The later result is exactly the consumed result's image outside the later part's own
// changed lines. Only that image proves the basis it read was the one the repair replaced;
// empty results and unproven images prove nothing and are reviewed again.
const consumedExactly = (own: readonly FileSource[], base: readonly FileSource[]): boolean => {
  const ownImages = byPath(own)
  const baseImages = byPath(base)
  if (!ownImages || !baseImages) return false
  let compared = 0
  for (const [path, { file }] of ownImages) {
    const baseFile = baseImages.get(path)?.file
    if (!baseFile) continue
    compared++
    const ownText = textLines(fileText(file))
    const baseText = textLines(fileText(baseFile))
    const declared = new Set<number>()
    for (const lines of file.changed)
      for (let line = Number(lines.first); line <= Number(lines.last); line++) declared.add(line)
    for (let index = 1; index <= Math.max(ownText.length, baseText.length); index++) {
      if (declared.has(index)) continue
      if (ownText[index - 1] !== baseText[index - 1]) return false
    }
  }
  return compared > 0
}

export type ReuseDecision = 'Reuse' | 'ReviewAgain'

// A later serial part is returned for a fresh review after an earlier repair when its
// reviewed change no longer applies to the repaired image, a fact its review checked no
// longer holds, or the image it read is not the exact consumed basis. The return's own
// event names that repair.
export const reuseReturn = (
  project: Project, history: History, parent: Task, later: Task,
): { readonly repaired: Task['key']; readonly doneIn: Of<typeof EventNumber> } | undefined => {
  if (parent.work._tag !== 'Parent' || later.phase._tag !== 'Done') return undefined
  const part = parent.work.partition.parts.find(({ task }) => task === later.key)
  if (part?.order._tag !== 'Serial' || part.order.needs !== 'Result') return undefined
  const own = completionReview(project, history, { task: later.key, doneIn: later.changedIn })
  const ownFiles = own ? reviewFiles(own) : []
  // A command receipt is a moment, never a reusable fact.
  const commands = own?.completion.outcomes.some(({ evidence }) => evidence.observed._tag === 'CommandOutput') ?? false
  for (const key of part.order.after) {
    const earlier = project.tasks.get(key)
    if (earlier?.phase._tag !== 'Done' || earlier.changedIn <= later.changedIn) continue
    const repairedReference = { repaired: key, doneIn: earlier.changedIn }
    const consumed = consumedBase(history, key, later.changedIn)
    if (!own || commands || !ownFiles.length || !consumed) return repairedReference
    const consumedReview = completionReview(project, history, { task: key, doneIn: consumed.doneIn })
    const consumedFiles = consumedReview ? reviewFiles(consumedReview) : []
    const repaired = completionReview(project, history, { task: key, doneIn: earlier.changedIn })
    if (!repaired) return repairedReference
    const repairedFiles = reviewFiles(repaired)
    if (!consumedFiles.length || !repairedFiles.length) return repairedReference
    if (!consumedExactly(ownFiles, consumedFiles)) return repairedReference
    if (!changeApplies(ownFiles, repairedFiles) || !factsHold(project, history, own, repairedFiles)) return repairedReference
  }
  return undefined
}

export const reusable = (project: Project, history: History, parent: Task, later: Task): ReuseDecision =>
  reuseReturn(project, history, parent, later) ? 'ReviewAgain' : 'Reuse'

export const collectParts = (
  project: Project, task: Task, read: Project['read'], closed: readonly Task['key'][],
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Result.Result<Omit<Of<typeof CollectedResults>, '_tag' | 'reportedIn'>, Refusal> => {
  if (task.work._tag !== 'Parent' || task.phase._tag !== 'Split' || taskMembership(project, task) !== 'Current')
    return Result.fail(refuse('WrongMove', Rationale.make('Collect the results of a current split task.')))
  const parts = finishedParts(project, task, closed)
  if (!parts) return Result.fail(refuse('WrongMove', Rationale.make('Wait for all current direct parts to finish.')))
  const carried = carriedResults(project, task)
  // A carried item is a basis Done result by value; if that result left Done, the run cannot
  // silently drop it from the collection. The sender re-splits the item or carries it again.
  if (carried.length !== carriedKeys(project, task).length)
    return Result.fail(refuse('InvalidInput', Rationale.make(
      'A carried item no longer has its basis Done result. Re-split the run before collecting.')))
  if (parts.some((part) => part.changedIn > read) || carried.some((part) => part.changedIn > read))
    return Result.fail(refuse('Stale', Rationale.make('Read the current terminal results of the direct parts and carried items.')))
  const results = [
    ...parts.flatMap((part) => {
      const reference = currentResult(part)
      return reference ? [reference] : []
    }),
    ...carried.map((part) => ({ task: part.key, doneIn: part.changedIn })),
  ]
  const [first, ...rest] = results
  if (!first) return Result.fail(refuse('WrongMove', Rationale.make('Finish a current direct part before collecting.')))
  return Result.succeed({
    results: [first, ...rest],
    feedback: task.phase.feedback._tag === 'Review'
      ? { _tag: 'Review', breaks: task.phase.feedback.breaks } : { _tag: 'None' },
    // The parent's review round starts with this collection; it keeps this value.
    retryLimit: settingsOf(project, guidance).retryLimit,
  })
}

// A returned part carries the reason its own Done -> back event states.
export type PartReturn = Readonly<{ key: Task['key']; reason: Of<typeof ReturnReason> }>

type Scoped = { readonly breaks: BreakingOutcome[]; readonly promises: Of<typeof PromiseCitation>[] }

// The direct part whose result contains a reference at any depth. A nested owner is
// always routed through its direct part; the direct part then recurses to its own.
const directPartFor = (
  project: Project, sources: readonly { readonly direct: Of<typeof PartResult> }[], owner: Of<typeof PartResult>,
): Of<typeof PartResult> | undefined => sources.map(({ direct }) => direct).find((direct) => withinPart(project, owner, direct))

const exactReview = (reviews: readonly CollectedReview[], reference: Of<typeof PartResult>): CollectedReview | undefined => {
  for (const review of reviews) {
    if (sameResult(review.reference, reference)) return review
    const nested = exactReview(review.inputs, reference)
    if (nested) return nested
  }
  return undefined
}

const containsReview = (review: CollectedReview, reference: Of<typeof PartResult>): boolean =>
  sameResult(review.reference, reference) || review.inputs.some((nested) => containsReview(nested, reference))

// A source names the exact result; routing still returns its direct part.
const directReview = (reviews: readonly CollectedReview[], reference: Of<typeof PartResult>): CollectedReview | undefined =>
  reviews.find((review) => containsReview(review, reference))

// A command citation names the part whose work a break returns. The observation itself
// belongs to the review that captured it, so the name resolves a part and never chooses
// one by bytes; the review's own capture is checked where the facts are admitted.
export const namedPart = (
  reviews: readonly CollectedReview[], evidence: Of<typeof Evidence>,
): Of<typeof PartResult> | undefined => {
  if (evidence.observed._tag !== 'CommandOutput' || evidence.source._tag !== 'Part') return undefined
  return exactReview(reviews, evidence.source) ? directReview(reviews, evidence.source)?.reference : undefined
}

// A part's own review captured this exact observation. A parent's whole-only capture is bound
// to the parts that observed the same bytes at their own review; another sibling's Done
// reference never obtains a return from genuine output (C7).
const capturedBy = (review: CollectedReview, evidence: Of<typeof Evidence>): boolean => {
  const observed = evidence.observed
  if (observed._tag !== 'CommandOutput') return false
  return review.completion.outcomes.some((outcome) => {
    const held = outcome.evidence
    if (held.observed._tag !== 'CommandOutput' || held.source._tag === 'Part') return false
    return sameObservation(held.observed, observed) === 'Same'
  })
}

// The part a routed command break returns: the named exact result and the observation it
// captured. A name that resolves to a sibling which never saw these bytes routes nowhere.
export const boundPart = (
  reviews: readonly CollectedReview[], evidence: Of<typeof Evidence>,
): Of<typeof PartResult> | undefined => {
  if (evidence.observed._tag !== 'CommandOutput' || evidence.source._tag !== 'Part') return undefined
  const review = exactReview(reviews, evidence.source)
  return review && capturedBy(review, evidence) ? directReview(reviews, evidence.source)?.reference : undefined
}

// One matcher for every feedback that cites evidence. A file quote first follows the
// current whole: its exact text resolves to the source that wrote it, while a replaced
// (superseded) passage follows the current line's owner. A citation that is ambiguous,
// or that no current part owns, refuses instead of guessing. A command output is bound to
// the part whose own review captured those bytes; line ownership is not consulted.
const citedOwner = (
  project: Project, files: CurrentCollection, reviews: readonly CollectedReview[],
  sources: readonly { readonly direct: Of<typeof PartResult>; readonly source: Of<typeof PartResult>; readonly file: WholeFile }[],
  evidence: Of<typeof Evidence>,
): Of<typeof PartResult> | undefined => {
  if (evidence.observed._tag === 'CommandOutput') return boundPart(reviews, evidence)
  if (evidence.observed._tag !== 'Quote') return undefined
  const quote = evidence.observed
  const file = files.get(quote.file)
  if (!file) return undefined
  const view = currentQuoteAt(file, quote)
  if (view) {
    const match = findCurrentQuote(files, sources, evidence)
    return match?.source.direct
  }
  // The quoted text no longer stands. The current owner of those lines decides, so a
  // pinned historical quote cannot return the part whose edit was replaced.
  const found = sources.filter(({ source, file: own }) =>
    (evidence.source._tag !== 'Part' || sameResult(source, evidence.source)) && quoteAt(own, quote) === 'Found')
  const covers = ({ file: own }: { readonly file: WholeFile }) =>
    own.changed.some(({ first, last }) => first <= quote.lines.first && last >= quote.lines.last)
  if (!found.length) return undefined
  if (evidence.source._tag === 'Part' ? !found.some(covers) : found.length !== 1 || !covers(found[0]!)) return undefined
  const owners = lineRange(quote.lines).flatMap((line) => file.owners.get(line) ?? [])
    .filter((owner, index, all) => all.findIndex((other) => samePart(other, owner)) === index)
  const directs = owners.flatMap((owner) => {
    const direct = directPartFor(project, sources, owner)
    return direct ? [direct] : []
  }).filter((direct, index, all) => all.findIndex((other) => samePart(other, direct)) === index)
  return directs.length === 1 ? directs[0] : undefined
}

// A return cites the part it returns to, so its evidence is read from that part’s
// current text. A passage whose exact text still stands is cited as written; a passage
// the current whole replaced is re-anchored to the text and result of its current owner,
// never to the superseded writer’s quote.
type Citation = Readonly<{ direct: Of<typeof PartResult>; evidence: Of<typeof Evidence> }>

const currentCitation = (
  project: Project, files: CurrentCollection, reviews: readonly CollectedReview[],
  sources: readonly { readonly direct: Of<typeof PartResult>; readonly source: Of<typeof PartResult>; readonly file: WholeFile }[],
  evidence: Of<typeof Evidence>,
): Citation | undefined => {
  const direct = citedOwner(project, files, reviews, sources, evidence)
  if (!direct || evidence.observed._tag !== 'Quote') return direct ? { direct, evidence } : undefined
  const quote = evidence.observed
  const file = files.get(quote.file)
  if (!file) return undefined
  if (currentQuoteAt(file, quote)) return { direct, evidence }
  const text = linesAt(fileText(file.file), quote.lines)
  if (!text) return undefined
  const current = { _tag: 'Quote' as const, file: quote.file, lines: quote.lines, text: QuoteText.make(text.join('\n')) }
  const owner = sources.find(({ direct: part, file: own }) =>
    samePart(part, direct) && quoteAt(own, current) === 'Found' &&
    own.changed.some(({ first, last }) => first <= quote.lines.first && quote.lines.last <= last))
  return owner ? { direct, evidence: { source: { _tag: 'Part', ...owner.source }, observed: current } } : undefined
}

// One generic routeBack for any feedback that cites lines. Breaks and broken promises
// use the same matcher, group each citation under its direct part, and recurse into a
// cited parent part. A citation that cannot be traced refuses the whole return so the
// parent stays put with the reason.
export const routeBack = (
  project: Project, history: History, parent: Task, collection: Of<typeof CollectedResults>, reason: Of<typeof ReturnReason>,
): Result.Result<readonly PartReturn[], Refusal> => {
  if (reason._tag !== 'Break' && reason._tag !== 'BrokenPromise') return Result.succeed([])
  const unroutable = () => Result.fail(refuse('InvalidEvidence',
    Rationale.make('Resolve each cited passage to one current direct part at each tier.')))
  const parts = finishedParts(project, parent)
  if (!parts) return unroutable()
  const currentKeys = new Set(parent.work._tag === 'Parent'
    ? parent.work.partition.parts.map(({ task }) => task) : [])
  const current = [
    ...parts.flatMap((part) => {
      const reference = currentResult(part)
      return reference ? [reference] : []
    }),
    ...carriedResults(project, parent).map((part) => ({ task: part.key, doneIn: part.changedIn })),
  ]
  if (current.length !== collection.results.length ||
      current.some((reference, index) => !sameResult(reference, collection.results[index]!))) return unroutable()
  const collected = collectedReview(project, history, collection)
  if (Result.isFailure(collected)) return Result.fail(collected.failure)
  const files = currentCollectedFiles(project, history, collection)
  if (Result.isFailure(files)) return Result.fail(files.failure)
  const sources = collected.success.flatMap((input) => reviewFiles(input).map((material) => ({
    direct: input.reference, ...material,
  })))
  const byPart = new Map<Task['key'], Scoped>()
  const assign = (key: Task['key']) => {
    const scoped = byPart.get(key) ?? { breaks: [], promises: [] }
    byPart.set(key, scoped)
    return scoped
  }
  for (const outcome of reason._tag === 'Break' ? reason.breaks : []) {
    const cited = currentCitation(project, files.success, collected.success, sources, outcome.evidence)
    if (!cited) return unroutable()
    // A carried basis item is unchanged work that already passed its own review; this run
    // cannot open a new task for it. The parent raises or takes its own decision instead.
    if (!currentKeys.has(cited.direct.task))
      return Result.fail(refuse('InvalidEvidence',
        Rationale.make('A carried basis result keeps its own review. Raise the run instead of returning the item.')))
    assign(cited.direct.task).breaks.push({ ...outcome, evidence: cited.evidence } as BreakingOutcome)
  }
  for (const promise of reason._tag === 'BrokenPromise' ? reason.promises : []) {
    const cited = currentCitation(project, files.success, collected.success, sources, promise.evidence)
    if (!cited) return unroutable()
    if (!currentKeys.has(cited.direct.task))
      return Result.fail(refuse('InvalidEvidence',
        Rationale.make('A carried basis result keeps its own review. Raise the run instead of returning the item.')))
    assign(cited.direct.task).promises.push({ ...promise, evidence: cited.evidence })
  }
  const moves: PartReturn[] = []
  for (const { task: key } of collection.results) {
    const scoped = byPart.get(key)
    if (!scoped?.breaks.length && !scoped?.promises.length) continue
    const child = project.tasks.get(key)
    if (child?.phase._tag !== 'Done') return unroutable()
    const scopedReason: Of<typeof ReturnReason> = reason._tag === 'Break'
      ? { _tag: 'Break', breaks: [scoped!.breaks[0]!, ...scoped!.breaks.slice(1)] }
      : { _tag: 'BrokenPromise', promises: [scoped!.promises[0]!, ...scoped!.promises.slice(1)] }
    moves.push({ key, reason: scopedReason })
    if (child.phase.result._tag === 'CollectedResults') {
      const nested = routeBack(project, history, child, child.phase.result, scopedReason)
      if (Result.isFailure(nested)) return nested
      moves.push(...nested.success)
    }
  }
  return Result.succeed(moves)
}

export const returnedParts = (
  project: Project, history: History, event: StoredEvent,
): Result.Result<readonly PartReturn[], Refusal> => {
  if (event.line === 'Task' && event.from === 'Reviewing' && event.move === 'back') {
    const task = project.tasks.get(event.key)
    if (task?.phase._tag === 'Split' && task.phase.feedback._tag === 'Review') {
      const { result, breaks } = task.phase.feedback
      return routeBack(project, history, task, result, { _tag: 'Break', breaks })
    }
  }
  if (event.line === 'Task' && event.from === 'Raised' && event.move === 'applyFix') {
    const task = project.tasks.get(event.key)
    if (task?.phase._tag === 'Split' && task.phase.feedback._tag === 'BrokenPromise' &&
        task.work._tag === 'Parent') {
      const { feedback } = task.phase
      const parts = finishedParts(project, task)
      if (!parts) return Result.fail(refuse('WrongMove', Rationale.make('Wait for all current direct parts to finish.')))
      const collection = collectParts(project, task, project.read, [], history.guidance)
      if (Result.isFailure(collection)) return Result.fail(collection.failure)
      const [evidence] = feedback.promises.map(({ evidence: cited }) => cited)
      if (!evidence) return Result.fail(refuse('InvalidEvidence', Rationale.make('Cite the broken promise in the parent’s result.')))
      return routeBack(project, history, task, {
        _tag: 'CollectedResults', ...collection.success, reportedIn: EventNumber.make(Number(project.read)),
      }, {
        _tag: 'BrokenPromise',
        promises: feedback.promises,
      })
    }
  }
  return Result.succeed([])
}
