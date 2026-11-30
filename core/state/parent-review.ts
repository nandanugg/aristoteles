import { Result } from 'effect'
import {
  EventNumber, FileContents, LineNumber, QuoteText, Rationale, finishedParts, quoteIn, refuse, taskMembership,
  type BreakingOutcome, type CollectedResults, type CompletedResult, type ContractText, type Lines, type Of, type PartResult,
  type Project, type Refusal, type ReviewFeedback, type StoredEvent, type Task, type TaskEvidence, type TaskQuote, type WholeFile,
} from '../schema/project.ts'

const currentResult = (task: Task): Of<typeof PartResult> | undefined =>
  task.phase._tag === 'Done' ? { task: task.key, doneIn: task.changedIn } : undefined

const sameResult = (left: Of<typeof PartResult>, right: Of<typeof PartResult>): boolean =>
  left.task === right.task && left.doneIn === right.doneIn

export const resolveResult = (project: Project, reference: Of<typeof PartResult>): CompletedResult | undefined => {
  if (reference.doneIn > project.read) return undefined
  const { completions } = project
  let first = 0
  let last = completions.length
  while (first < last) {
    const middle = first + Math.floor((last - first) / 2)
    const { task, ...completion } = completions[middle]!
    if (completion.doneIn < reference.doneIn) first = middle + 1
    else if (completion.doneIn > reference.doneIn) last = middle
    else return task === reference.task && completion.result.reportedIn < reference.doneIn ? completion : undefined
  }
  return undefined
}

export type CollectedReview = {
  readonly reference: Of<typeof PartResult>
  readonly completion: CompletedResult
  readonly inputs: readonly CollectedReview[]
}

export const collectedReview = (
  project: Project, collection: Of<typeof CollectedResults>,
): Result.Result<readonly CollectedReview[], Refusal> => {
  const inputs: CollectedReview[] = []
  for (const reference of collection.results) {
    const completion = reference.doneIn < collection.reportedIn ? resolveResult(project, reference) : undefined
    if (!completion)
      return Result.fail(refuse('InvalidEvidence', Rationale.make('A collected result does not resolve to its exact Done event.')))
    const nested = completion.result._tag === 'CollectedResults' ? collectedReview(project, completion.result) : Result.succeed([])
    if (Result.isFailure(nested)) return nested
    inputs.push({ reference, completion, inputs: nested.success })
  }
  return Result.succeed(inputs)
}

export const reviewFiles = (input: CollectedReview): readonly { source: Of<typeof PartResult>; file: WholeFile }[] =>
  input.completion.result._tag === 'Attempt'
    ? input.completion.result.files.map((file) => ({ source: input.reference, file }))
    : input.inputs.flatMap(reviewFiles)

export const quoteAt = (file: WholeFile, quote: Of<typeof TaskQuote>): 'Found' | 'Missing' =>
  file.path === quote.file
    ? quoteIn(quote, file.image._tag === 'Present' ? file.image.contents : file.image.previousContents)
    : 'Missing'

export const findQuotedFile = <Source extends ReturnType<typeof reviewFiles>[number]>(
  sources: readonly Source[], quote: Of<typeof TaskQuote>,
): Source | undefined => {
  const matches = sources.filter(({ file, source }) =>
    (!('source' in quote) || sameResult(source, quote.source)) && quoteAt(file, quote) === 'Found')
  return matches.length === 1 ? matches[0] : undefined
}

type FileSource = ReturnType<typeof reviewFiles>[number]

const completionReview = (project: Project, reference: Of<typeof PartResult>): CollectedReview | undefined => {
  const completion = resolveResult(project, reference)
  if (!completion) return undefined
  if (completion.result._tag === 'Attempt') return { reference, completion, inputs: [] }
  const nested = collectedReview(project, completion.result)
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

const wholeFile = (path: WholeFile['path'], text: readonly string[], owners: Owners): WholeFile => ({
  path, image: { _tag: 'Present', contents: FileContents.make(text.join('\n')) }, changed: changedRanges(owners),
})

// The current serial whole: each direct part's exact result is applied by its Done event,
// so a repaired earlier part lands after the later result it was built on. Every changed
// line keeps its exact writer and its direct-part owner, and an unchanged line keeps none.
export type CurrentFile = {
  readonly path: WholeFile['path']
  readonly file: WholeFile
  readonly writers: Owners
  readonly owners: Owners
}
export type CurrentCollection = ReadonlyMap<WholeFile['path'], CurrentFile>

export const currentCollectedFiles = (
  project: Project, collection: Of<typeof CollectedResults>,
): Result.Result<CurrentCollection, Refusal> => {
  const collected = collectedReview(project, collection)
  if (Result.isFailure(collected)) return Result.fail(collected.failure)
  const contributions = new Map<WholeFile['path'], {
    readonly reference: Of<typeof PartResult>
    readonly file: WholeFile
    readonly writers: Owners
  }[]>()
  const contribute = (contribution: {
    readonly reference: Of<typeof PartResult>
    readonly file: WholeFile
    readonly writers: Owners
  }) => {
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
    const nested = currentCollectedFiles(project, input.completion.result)
    if (Result.isFailure(nested)) return Result.fail(nested.failure)
    for (const current of nested.success.values())
      contribute({ reference: input.reference, file: current.file, writers: current.writers })
  }
  const files: Map<WholeFile['path'], CurrentFile> = new Map()
  for (const [path, list] of contributions) {
    const ordered = [...list].sort((left, right) => Number(left.reference.doneIn) - Number(right.reference.doneIn))
    const base = ordered[0]!
    const cells = textLines(fileText(base.file)).map((text, index) => {
      const writers = base.writers.get(LineNumber.make(index + 1)) ?? []
      return { text, writers, owners: writers.length ? [base.reference] : [] as readonly Of<typeof PartResult>[] }
    })
    for (const contribution of ordered.slice(1)) {
      for (const lines of contribution.file.changed) {
        const replacement = linesAt(fileText(contribution.file), lines)
        if (!replacement || Number(lines.last) > cells.length) continue
        const start = Number(lines.first) - 1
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
    files.set(path, { path, file: wholeFile(path, text, owners), writers, owners })
  }
  return Result.succeed(files)
}

export const currentQuoteAt = (file: CurrentFile, quote: Of<typeof TaskQuote>) => {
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
  current: CurrentCollection, sources: readonly Source[], quote: Of<typeof TaskQuote>,
): { readonly file: CurrentFile; readonly source: Source; readonly owners: readonly Of<typeof PartResult>[]; readonly writers: readonly Of<typeof PartResult>[] } | undefined => {
  const file = current.get(quote.file)
  if (!file) return undefined
  const view = currentQuoteAt(file, quote)
  if (!view) return undefined
  const written = (source: Of<typeof PartResult>) =>
    lineRange(quote.lines).every((line) => (file.owners.get(line)?.length ?? 0) === 0 ||
      (file.writers.get(line) ?? []).some((writer) => sameResult(writer, source)) ||
      (file.owners.get(line) ?? []).some((owner) => sameResult(owner, source)))
  const matches = sources.filter(({ source, file: own }) =>
    (!('source' in quote) || sameResult(source, quote.source)) && quoteAt(own, quote) === 'Found')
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
  own: readonly FileSource[], repaired: readonly FileSource[], quote: Of<typeof TaskQuote>,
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
  project: Project, own: CollectedReview, repaired: readonly FileSource[],
): boolean => {
  const files = reviewFiles(own)
  for (const outcome of own.completion.outcomes) {
    const { evidence } = outcome
    if (evidence._tag !== 'Quote') continue
    if ('source' in evidence) {
      const source = project.tasks.get(evidence.source.task)
      const reference = source?.phase._tag === 'Done' && source.changedIn > evidence.source.doneIn
        ? { task: source.key, doneIn: source.changedIn } : evidence.source
      const review = completionReview(project, reference)
      const file = review && byPath(reviewFiles(review))?.get(evidence.file)?.file
      if (!file || quoteAt(file, evidence) !== 'Found') return false
      continue
    }
    const file = reassembledFile(files, repaired, evidence)
    if (!file || quoteAt(file, evidence) !== 'Found') return false
  }
  return true
}

const consumedBase = (project: Project, key: Task['key'], before: Of<typeof PartResult>['doneIn']) => {
  for (let index = project.completions.length - 1; index >= 0; index--) {
    const completion = project.completions[index]!
    if (completion.task === key && completion.doneIn < before) return completion
  }
  return undefined
}

export type ReuseDecision = 'Reuse' | 'ReviewAgain'

// A later serial part keeps its exact Done reference after an earlier repair only when its
// reviewed change still applies to the repaired image and the facts it checked still hold.
export const reusable = (project: Project, parent: Task, later: Task): ReuseDecision => {
  if (parent.work._tag !== 'Parent' || later.phase._tag !== 'Done') return 'Reuse'
  const part = parent.work.partition.parts.find(({ task }) => task === later.key)
  if (part?.order._tag !== 'Serial' || part.order.needs !== 'Result') return 'Reuse'
  const own = completionReview(project, { task: later.key, doneIn: later.changedIn })
  if (!own) return 'ReviewAgain'
  const ownFiles = reviewFiles(own)
  for (const key of part.order.after) {
    const earlier = project.tasks.get(key)
    if (earlier?.phase._tag !== 'Done' || earlier.changedIn <= later.changedIn) continue
    if (!consumedBase(project, key, later.changedIn)) return 'ReviewAgain'
    const repaired = completionReview(project, { task: key, doneIn: earlier.changedIn })
    if (!repaired) return 'ReviewAgain'
    const repairedFiles = reviewFiles(repaired)
    if (!changeApplies(ownFiles, repairedFiles) || !factsHold(project, own, repairedFiles)) return 'ReviewAgain'
  }
  return 'Reuse'
}

export const collectParts = (
  project: Project, task: Task, read: Project['read'], closed: readonly Task['key'][] = [],
): Result.Result<Omit<Of<typeof CollectedResults>, '_tag' | 'reportedIn'>, Refusal> => {
  if (task.work._tag !== 'Parent' || task.phase._tag !== 'Split' || taskMembership(project, task) !== 'Current')
    return Result.fail(refuse('WrongMove', Rationale.make('Collect the results of a current split task.')))
  const parts = finishedParts(project, task, closed)
  if (!parts) return Result.fail(refuse('WrongMove', Rationale.make('Wait for all current direct parts to finish.')))
  if (parts.some((part) => part.changedIn > read))
    return Result.fail(refuse('Stale', Rationale.make('Read the current terminal results of the direct parts.')))
  const results = parts.flatMap((part) => {
    const reference = currentResult(part)
    return reference ? [reference] : []
  })
  const [first, ...rest] = results
  if (!first) return Result.fail(refuse('WrongMove', Rationale.make('Finish a current direct part before collecting.')))
  return Result.succeed({
    results: [first, ...rest],
    feedback: task.phase.feedback._tag === 'Review'
      ? { _tag: 'Review', breaks: task.phase.feedback.breaks } : { _tag: 'None' },
  })
}

type Breaks = readonly [BreakingOutcome, ...BreakingOutcome[]]
// A returned part carries the feedback its next attempt must read. A cited broken
// promise also carries the evidence the part's own review cites.
export type PartReturn = Readonly<{
  key: Task['key']
  feedback: Of<typeof ReviewFeedback>
  evidence: readonly Of<typeof TaskEvidence>[]
}>

export const routeParentBreaks = (
  project: Project, parent: Task, collection: Of<typeof CollectedResults>, breaks: Breaks,
): Result.Result<readonly PartReturn[], Refusal> => {
  const unroutable = () => Result.fail(refuse('InvalidEvidence',
    Rationale.make('Resolve each cited passage to one current direct part at each tier.')))
  const parts = finishedParts(project, parent)
  if (!parts) return unroutable()
  const current = parts.flatMap((part) => {
    const reference = currentResult(part)
    return reference ? [reference] : []
  })
  if (current.length !== collection.results.length ||
      current.some((reference, index) => !sameResult(reference, collection.results[index]!))) return unroutable()
  const collected = collectedReview(project, collection)
  if (Result.isFailure(collected)) return Result.fail(collected.failure)
  const files = currentCollectedFiles(project, collection)
  if (Result.isFailure(files)) return Result.fail(files.failure)
  const sources = collected.success.flatMap((input) => reviewFiles(input).map((material) => ({
    direct: input.reference, ...material,
  })))
  const byPart = new Map<Task['key'], [BreakingOutcome, ...BreakingOutcome[]]>()
  for (const outcome of breaks) {
    const { evidence } = outcome
    if (evidence._tag !== 'Quote') return unroutable()
    const matches = sources.filter(({ source, file }) =>
      (!('source' in evidence) || sameResult(source, evidence.source)) && quoteAt(file, evidence) === 'Found')
    if (!matches.length) return unroutable()
    const changed = (file: WholeFile) =>
      file.changed.some(({ first, last }) => first <= evidence.lines.first && last >= evidence.lines.last)
    let owner: Of<typeof PartResult>
    if ('source' in evidence) {
      // A sourced break belongs to the part that reported the changed passage.
      if (!matches.some(({ file }) => changed(file))) return unroutable()
      const directs = matches.map(({ direct }) => direct)
        .filter((direct, index, all) => all.findIndex((other) => sameResult(other, direct)) === index)
      if (directs.length !== 1) return unroutable()
      owner = directs[0]!
    } else {
      // Without a source the current whole must own the changed lines exactly once.
      if (matches.length !== 1 || !changed(matches[0]!.file)) return unroutable()
      const file = files.success.get(evidence.file)
      if (!file) return unroutable()
      const owners = lineRange(evidence.lines).flatMap((line) => file.owners.get(line) ?? [])
        .filter((owner, index, all) => all.findIndex((other) => sameResult(other, owner)) === index)
      if (owners.length !== 1 || !sameResult(owners[0]!, matches[0]!.direct)) return unroutable()
      owner = owners[0]!
    }
    const assigned = byPart.get(owner.task)
    if (assigned) assigned.push(outcome)
    else byPart.set(owner.task, [outcome])
  }
  const moves: PartReturn[] = []
  for (const { task: key } of collection.results) {
    const scoped = byPart.get(key)
    if (!scoped) continue
    const child = project.tasks.get(key)
    if (child?.phase._tag !== 'Done') return unroutable()
    const { result } = child.phase
    moves.push({ key, feedback: { _tag: 'Review', breaks: scoped }, evidence: [] })
    if (result._tag === 'CollectedResults') {
      const nested = routeParentBreaks(project, child, result, scoped)
      if (Result.isFailure(nested)) return nested
      moves.push(...nested.success)
    } else if (project.sessions.get(result.attempt.actor.key)?._tag === 'Paused') {
      return Result.fail(refuse('WrongMove', Rationale.make('Wait for the paused task session to resume or end.')))
    }
  }
  return Result.succeed(moves)
}

// A broken promise returns the parts whose results a finding cited. The parent's
// Split feedback keeps the promise text, and each returned part reads it in its
// next attempt.
const routeContractReturns = (
  project: Project, collection: Of<typeof CollectedResults>, text: Of<typeof ContractText>,
  evidence: readonly Of<typeof TaskEvidence>[],
): Result.Result<readonly PartReturn[], Refusal> => {
  const unroutable = () => Result.fail(refuse('InvalidEvidence',
    Rationale.make('Resolve each cited passage to one current direct part at each tier.')))
  const collected = collectedReview(project, collection)
  if (Result.isFailure(collected)) return Result.fail(collected.failure)
  const sources = collected.success.flatMap((input) => reviewFiles(input).map((material) => ({
    owner: input.reference.task, ...material,
  })))
  const byPart = new Map<Task['key'], Of<typeof TaskEvidence>[]>()
  for (const item of evidence) {
    if (item._tag !== 'Quote') return unroutable()
    const match = findQuotedFile(sources, item)
    if (!match || !match.file.changed.some(({ first, last }) => first <= item.lines.first && last >= item.lines.last))
      return unroutable()
    const assigned = byPart.get(match.owner)
    if (assigned) assigned.push(item)
    else byPart.set(match.owner, [item])
  }
  const moves: PartReturn[] = []
  for (const { task: key } of collection.results) {
    const scoped = byPart.get(key)
    if (!scoped) continue
    const child = project.tasks.get(key)
    if (child?.phase._tag !== 'Done') return unroutable()
    const { result } = child.phase
    moves.push({ key, feedback: { _tag: 'BrokenPromise', text }, evidence: scoped })
    if (result._tag === 'CollectedResults') {
      const nested = routeContractReturns(project, result, text, scoped)
      if (Result.isFailure(nested)) return nested
      moves.push(...nested.success)
    } else if (project.sessions.get(result.attempt.actor.key)?._tag === 'Paused') {
      return Result.fail(refuse('WrongMove', Rationale.make('Wait for the paused task session to resume or end.')))
    }
  }
  return Result.succeed(moves)
}

export const returnedParts = (
  project: Project, event: StoredEvent,
): Result.Result<readonly PartReturn[], Refusal> => {
  if (event.line === 'Task' && event.from === 'Reviewing' && event.move === 'back') {
    const task = project.tasks.get(event.key)
    if (task?.phase._tag === 'Split' && task.phase.feedback._tag === 'Review') {
      const { result, breaks } = task.phase.feedback
      return routeParentBreaks(project, task, result, breaks)
    }
  }
  if (event.line === 'Task' && event.from === 'Raised' && event.move === 'applyFix') {
    const task = project.tasks.get(event.key)
    if (task?.phase._tag === 'Split' && task.phase.feedback._tag === 'BrokenPromise' &&
        task.work._tag === 'Parent') {
      const parts = finishedParts(project, task)
      if (!parts) return Result.fail(refuse('WrongMove', Rationale.make('Wait for all current direct parts to finish.')))
      const collection = collectParts(project, task, project.read)
      if (Result.isFailure(collection)) return Result.fail(collection.failure)
      return routeContractReturns(project, {
        _tag: 'CollectedResults', ...collection.success, reportedIn: EventNumber.make(Number(project.read)),
      }, task.phase.feedback.text, task.phase.feedback.evidence)
    }
  }
  return Result.succeed([])
}
