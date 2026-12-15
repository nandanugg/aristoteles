// Bridge for registered model check `rollbackRestart`:
// A rollback restores the approved image one file at a time. A crash between per-file
// restores leaves the remaining files marked; the restart resumes only the still-marked
// restores, never replays a landed restore, and keeps the person's edit. The mutant
// replays every file on restart so a landed restore is rewritten and the person's edit is
// lost; the real engine preserves both and catches that drift.
import { expect, test } from 'bun:test'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import {
  projectActivationFiles, projectActivationOperations, resumeProjectActivation,
} from '../../../../adapters/live/activation.ts'
import { contentOf, restoreFile } from '../../../../adapters/live/markers.ts'
import { openPageProject, receiveProjectPayload } from '../../../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot } from '../../../../adapters/web/project.ts'
import { agree, approvedText, newerText, readyActivation } from '../../../../src/store/project-activation.probe.ts'
import { open, withJournal } from '../../../../src/store/project.probe.ts'
import { readOpenProject } from '../../../actions/staff-session.ts'
import {
  Rationale, ReadPosition, boundHostSession, hostReplacement, hostSession,
  type ApprovedFile, type Of, type StaffSessionKey,
} from '../../../schema/project.ts'
import { nameOfDatabase, projectOriginals } from '../../../services/project.ts'
import { readPosition } from '../../../state/project.ts'
import { expectConsistent } from './derivation.probe.ts'
import { integer, readTrace, record, registeredChecks } from './driver.ts'
import { picked, type Plain } from './itf.probe.ts'

const check = 'rollbackRestart'
const kinds = ['success', 'fault', 'mutant'] as const
const root = resolve(import.meta.dir, '../../../..')
const traceOf = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

const reason = Rationale.make('The owner canceled activation.')
const fileIds = [1, 2, 3] as const
type FileId = (typeof fileIds)[number]
const editId: FileId = 3

const filePaths: Readonly<Record<FileId, string>> = {
  1: 'AGENTS.md',
  2: 'CLAUDE.md',
  3: 'CLAUDE.local.md',
}

const approvedById: Readonly<Record<FileId, string>> = {
  1: approvedText,
  2: 'Read the approved CLAUDE instructions.\n',
  3: 'Read the approved local instructions.\n',
}

const Mark = Schema.Literals(['Approved', 'Marked', 'Newer'])
type Mark = Schema.Schema.Type<typeof Mark>
const decodeMark = Schema.decodeUnknownSync(Mark)

const ModelRecord = Schema.Struct({
  phase: Schema.Literals(['Onboarding', 'Activating', 'Started', 'RollingBack']),
  file: Mark,
  reserved: Schema.Number,
  alive: Schema.Array(Schema.Number),
  acked: Schema.Array(Schema.Number),
  binding: Schema.Number,
  pending: Schema.Number,
  top: Schema.Number,
  delivered: Schema.Array(Schema.Number),
  retired: Schema.Array(Schema.Number),
})

const ModelCoreSchema = Schema.Struct({
  record: ModelRecord,
  restored: Schema.Array(Schema.Number),
  crashed: Schema.Boolean,
  resumed: Schema.Boolean,
  finished: Schema.Boolean,
  rewritten: Schema.Boolean,
})
const decodeModelCore = Schema.decodeUnknownSync(ModelCoreSchema)

type FileMarks = Readonly<Record<FileId, Mark>>

type Snapshot = Of<typeof ModelCoreSchema> & {
  readonly files: FileMarks
}

const decodeFileId = (value: number): FileId => {
  if (value === 1 || value === 2 || value === 3) return value
  throw new Error('Unexpected rollbackRestart file id: ' + String(value))
}

const decodeFiles = (value: Plain | undefined): FileMarks => {
  if (!(value instanceof Map)) throw new Error('Expected files map in rollbackRestart state')
  return {
    1: decodeMark(value.get(1)),
    2: decodeMark(value.get(2)),
    3: decodeMark(value.get(3)),
  }
}

const expectedOf = (raw: Plain): Snapshot => {
  const row = record(raw)
  const core = decodeModelCore(row)
  return { ...core, files: decodeFiles(row.files) }
}

const numberOf = (key?: Of<typeof StaffSessionKey>) =>
  key === undefined ? 0 : Number.parseInt(key.slice(8), 16)
const sorted = (values: Iterable<number>) => [...values].sort((a, b) => a - b)

const aggregateOf = (files: FileMarks): Mark =>
  fileIds.some((id) => files[id] === 'Marked') ? 'Marked'
    : fileIds.some((id) => files[id] === 'Newer') ? 'Newer'
      : 'Approved'

test('rollbackRestart is registered with one model revision across its witnesses', () => {
  expect(registeredChecks(root)).toContain(check)
  const revisions = new Set(kinds.map((kind) => traceOf(kind).modelRevision))
  expect(revisions.size).toBe(1)
})

for (const kind of kinds)
  test(`${check} witness — ${kind}`, () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const trace = traceOf(kind)
      const f = yield* readyActivation(path)
      const directory = f.directory
      let journal = f.journal
      let operations = f.operations

      for (const id of fileIds)
        writeFileSync(join(directory, filePaths[id]), approvedById[id])

      const approvedFiles = yield* projectActivationFiles(directory)
      expect(approvedFiles).toHaveLength(3)
      yield* agree(journal, f.project, approvedFiles)
      yield* operations.mark
      // The person edited path 3 before the owner canceled; paths 1 and 2 still carry the mark.
      writeFileSync(join(directory, filePaths[editId]), newerText)

      const entryFor = (id: FileId): ApprovedFile => {
        const found = approvedFiles.find((file) => file.path === filePaths[id])
        if (!found) throw new Error('Missing approved file for ' + filePaths[id])
        return found
      }
      const entries: Readonly<Record<FileId, ApprovedFile>> = {
        1: entryFor(1),
        2: entryFor(2),
        3: entryFor(3),
      }
      const fullPathOf = (id: FileId) => join(directory, entries[id].path)
      const inodeOf = (id: FileId) => lstatSync(fullPathOf(id), { bigint: true }).ino
      const markOf = (id: FileId): Mark => {
        const bytes = readFileSync(fullPathOf(id)).toString('latin1')
        const content = contentOf(bytes, entries[id])
        return content === 'Other' ? 'Newer' : content
      }

      const snapshot = yield* projectSnapshot(journal)
      const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))

      const restored = new Set<FileId>()
      const restoredInodes = new Map<FileId, bigint>()
      let crashed = false
      let resumed = false
      let rewritten = false

      const checkRewritten = () => {
        for (const [id, ino] of restoredInodes) {
          if (inodeOf(id) !== ino) rewritten = true
        }
      }

      const observe = Effect.suspend(() => Effect.gen(function* () {
        const project = yield* readOpenProject(journal)
        expectConsistent(project)
        const response = yield* projectEvents(journal, readPosition(page.current()))
        expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => response.json())))).toEqual(project)
        const phase = project.phase
        const files: FileMarks = { 1: markOf(1), 2: markOf(2), 3: markOf(3) }
        const session = hostSession(project)
        const replacement = hostReplacement(project)
        const reserved = phase._tag === 'Activating' || phase._tag === 'RollingBack'
          ? numberOf(session && session.startedIn > phase.approvedIn ? session.key : undefined) : 0
        const binding = numberOf(boundHostSession(project)?.key)
        checkRewritten()
        const observed: Snapshot = {
          record: {
            phase: phase._tag,
            file: aggregateOf(files),
            reserved,
            alive: sorted([...f.running].map(numberOf)),
            acked: [],
            binding,
            pending: phase._tag === 'Started' && replacement._tag === 'Starting' ? numberOf(replacement.key) : 0,
            top: phase._tag === 'Started' ? binding : 0,
            delivered: [],
            retired: [],
          },
          files,
          restored: sorted(restored),
          crashed,
          resumed,
          finished: phase._tag === 'Onboarding',
          rewritten,
        }
        return observed
      }))

      const initial = expectedOf(trace.states[0]!.state)
      expect(yield* observe).toEqual(initial)

      for (const [index, step] of trace.states.slice(1).entries()) {
        const expected = expectedOf(step.state)
        switch (step.action) {
          case '':
            break
          case 'cancel':
            yield* operations.rollback(reason)
            break
          case 'restoreOne': {
            const id = decodeFileId(integer(picked(step.picks.id)))
            const rolling = yield* readOpenProject(journal)
            if (rolling.phase._tag !== 'RollingBack')
              throw new Error('Expected RollingBack before per-file restore')
            const originals = projectOriginals(
              nameOfDatabase(journal.database), journal.directory, rolling.phase.approvedIn,
            )
            const target = rolling.phase.files.find((file) => file.path === filePaths[id])
            if (!target) throw new Error('Missing RollingBack entry for ' + filePaths[id])
            const outcome = restoreFile(directory, originals, target)
            expect(outcome._tag).toBe('Written')
            expect(readFileSync(fullPathOf(id), 'utf8')).toBe(approvedById[id])
            restored.add(id)
            restoredInodes.set(id, inodeOf(id))
            break
          }
          case 'crashBetween': {
            journal = yield* open(path)
            operations = projectActivationOperations(directory, journal, f.provider)
            crashed = true
            expect((yield* readOpenProject(journal)).phase._tag).toBe('RollingBack')
            break
          }
          case 'resumeRestore': {
            const markedBefore = fileIds.filter((id) => markOf(id) === 'Marked')
            const beforeInodes: Readonly<Record<FileId, bigint>> = { 1: inodeOf(1), 2: inodeOf(2), 3: inodeOf(3) }
            yield* operations.restore
            resumed = true
            checkRewritten()
            // Every still-marked file was restored to its approved bytes via atomic publish.
            for (const id of markedBefore) {
              expect(readFileSync(fullPathOf(id), 'utf8')).toBe(approvedById[id])
              expect(inodeOf(id)).not.toBe(beforeInodes[id])
            }
            // Already-restored files and the person's edited file were left untouched on disk.
            for (const [id, ino] of restoredInodes) expect(inodeOf(id)).toBe(ino)
            expect(readFileSync(fullPathOf(editId), 'utf8')).toBe(newerText)
            expect(inodeOf(editId)).toBe(beforeInodes[editId])
            break
          }
          case 'finishCleanup': {
            const beforeInodes: Readonly<Record<FileId, bigint>> = { 1: inodeOf(1), 2: inodeOf(2), 3: inodeOf(3) }
            if (crashed) yield* resumeProjectActivation(journal, operations, 'rollback')
            else yield* operations.reconcile
            // Cleanup after all marked files were restored touches none of the three files.
            for (const id of fileIds) expect(inodeOf(id)).toBe(beforeInodes[id])
            expect(readFileSync(fullPathOf(editId), 'utf8')).toBe(newerText)
            break
          }
          default:
            throw new Error('Unexpected rollbackRestart action: ' + step.action)
        }

        const actual = yield* observe
        if (kind === 'mutant' && (expected.rewritten || expected.files[editId] === 'Approved')) {
          expect(step.action).toBe('resumeRestore')
          expect(actual).not.toEqual(expected)
          expect(expected).toMatchObject({
            files: { 1: 'Approved', 2: 'Approved', 3: 'Approved' },
            record: { phase: 'RollingBack', file: 'Approved' },
            crashed: true,
            resumed: true,
            finished: false,
            rewritten: true,
          })
          expect(actual).toEqual({
            ...expected,
            files: { 1: 'Approved', 2: 'Approved', 3: 'Newer' },
            record: { ...expected.record, file: 'Newer' },
            rewritten: false,
          })
          expect(index + 2).toBe(trace.states.length)
          return
        }
        expect({ step: index + 1, action: step.action, state: actual }).toEqual({
          step: index + 1, action: step.action, state: expected,
        })
      }

      if (kind === 'mutant')
        throw new Error('Expected rollbackRestart mutant to diverge from the real engine')

      const settled = yield* readOpenProject(journal)
      expect(settled.phase._tag).toBe('Onboarding')
      expect(readFileSync(fullPathOf(1), 'utf8')).toBe(approvedById[1])
      expect(readFileSync(fullPathOf(2), 'utf8')).toBe(approvedById[2])
      expect(readFileSync(fullPathOf(editId), 'utf8')).toBe(newerText)
      // Once settled in Onboarding, re-running rollback resume is refused and appends no second back.
      const beforeRead = settled.read
      const again = yield* Effect.result(resumeProjectActivation(journal, operations, 'rollback'))
      expect(again).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
      expect((yield* readOpenProject(journal)).read).toBe(beforeRead)
      expect((yield* journal.eventsAfter(ReadPosition.make(0))).filter((event) =>
        event.line === 'Project' && event.move === 'back')).toHaveLength(2)
    })))), 30_000)
