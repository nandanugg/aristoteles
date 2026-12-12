import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Schema } from 'effect'
import type { TaskCommands } from '../../core/effects/project-commands.ts'
import { CommandOutput, Rationale, refuse } from '../../core/schema/project.ts'
import { readCommandCapture, reserveCommandCapture, saveCommandCapture } from '../../core/services/project.ts'
import { attachObservation, lockPathOfDatabase } from '../../core/services/project.ts'
import { Entry, safeEntry } from './markers.ts'

const failure = () => refuse('Unavailable', Rationale.make('The command’s completion could not be confirmed.'))
const readOutput = Schema.decodeUnknownSync(CommandOutput, { onExcessProperty: 'error' })

// The shell that carries one observation. It leads a session of its own so the controller can
// end the whole observation at once. It publishes that group before the command starts (the
// guard is attached to it first), and a watcher ends the group when the controller dies, so an
// observation never outlives the runner that can still record its reply.
const observation = `group=$1; go=$2; runner=$3; shift 3
echo $$ > "$group"
( while kill -0 "$runner" 2>/dev/null; do sleep 0.02; done; kill -KILL -$$ ) </dev/null >/dev/null 2>&1 &
n=0
while [ ! -f "$go" ]; do
  kill -0 "$runner" 2>/dev/null || exit 137
  n=$((n + 1))
  [ "$n" -lt 3000 ] || exit 137
  sleep 0.005
done
sh -c "$1"
`

const groupAlive = (group: number): boolean => {
  if (group <= 1) return false
  try {
    process.kill(-group, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH')
  }
}

// End the group and wait until the kernel reports it gone: no member of the observation can
// write after this returns. The runner's own output pipes only close once every member is gone.
const endObservation = async (group: number): Promise<boolean> => {
  if (group > 1) {
    try { process.kill(-group, 'SIGKILL') } catch { /* the group already ended */ }
  }
  for (let attempt = 0; attempt < 1000; attempt++) {
    if (!groupAlive(group)) return true
    await Bun.sleep(5)
  }
  return !groupAlive(group)
}

// The reservation a run belongs to, by the exact command object the core hands to both. The
// receipt and the command are the same object in the run path, so no identity is invented and
// one observation is never attached to another command's guard.
const guards = new WeakMap<object, { readonly name: string; readonly path: string }>()

export const liveTaskCommands = (directory: string): TaskCommands => ({
  files: (files) => Effect.try({
    try: () => {
      for (const { path, image } of files) {
        if (safeEntry(directory, Schema.decodeUnknownSync(Entry)({ path, hash: '0'.repeat(64), before: 'Unmarked' })) !== null)
          throw new Error('Unsafe result path')
        let contents: string | null
        try { contents = readFileSync(join(directory, path), 'utf8') }
        catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; contents = null }
        if (image._tag === 'Present' ? contents !== image.contents : contents !== null) throw new Error('Result changed')
      }
    },
    catch: () => refuse('Stale', Rationale.make('The workspace differs from the whole files in the committed result.')),
  }),
  read: (receipt) => readCommandCapture(directory, receipt),
  reserve: (receipt) => Effect.map(reserveCommandCapture(directory, receipt), (reservation) => {
    if (reservation._tag === 'Exists') return reservation
    // The guard is tied to the command this reservation will run; `run` reads it back by the
    // same command object.
    const command = receipt.rule.verification
    guards.set(command, { name: reservation.guard, path: lockPathOfDatabase(receipt.database) })
    return {
      _tag: 'Reserved' as const,
      release: Effect.ensuring(reservation.release, Effect.sync(() => { guards.delete(command) })),
    }
  }),
  save: (receipt, outcome) => saveCommandCapture(directory, receipt, outcome),
  run: (command) => Effect.tryPromise({
    try: async (signal) => {
      const { PATH, LANG, LC_ALL, HOME } = process.env
      const area = mkdtempSync(join(tmpdir(), 'aristoteles-observation-'))
      const groupFile = join(area, 'group')
      const go = join(area, 'go')
      const guard = guards.get(command)
      let processHandle: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | null = null
      let group = 0
      const end = async (): Promise<boolean> => {
        // Only a group the shell itself published is ever signalled: a spawn pid can be the
        // supervisor's parent group before the session exists, and that group is not ours.
        if (group === 0) {
          try { processHandle?.kill('SIGKILL') } catch { /* already ended */ }
        }
        return await endObservation(group)
      }
      try {
        processHandle = Bun.spawn(['setsid', '--wait', 'sh', '-c', observation, 'observation', groupFile, go,
          String(process.pid), command.text], {
          cwd: directory, env: { PATH, LANG, LC_ALL, HOME }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
          signal, timeout: 120000,
        })
        for (let attempt = 0; attempt < 1000 && group === 0; attempt++) {
          try {
            const seen = readFileSync(groupFile, 'utf8')
            if (/^\d+\n$/u.test(seen) && Number(seen.trim()) > 1) group = Number(seen.trim())
            else await Bun.sleep(5)
          } catch { await Bun.sleep(5) }
        }
        if (group === 0) throw new Error('Observation group did not start')
        // Attach before the command may write. A guard that is no longer ours refuses the run.
        if (guard !== undefined && !(await Effect.runPromise(attachObservation(guard.path, guard.name, group))))
          throw new Error('Observation guard was not attached')
        signal.addEventListener('abort', () => {
          try { process.kill(-group, 'SIGKILL') } catch { /* the group already ended */ }
        }, { once: true })
        if (signal.aborted) throw new Error('Command observation was cancelled')
        writeFileSync(go, '')
        const exit = await processHandle.exited
        // End the whole observation before reading its pipes: a background child can hold them
        // open, and the group must be gone before the caller can release the guard.
        if (!(await end())) throw new Error('The observation group did not end')
        const [stdout, stderr] = await Promise.all([
          new Response(processHandle.stdout).text(), new Response(processHandle.stderr).text(),
        ])
        if (processHandle.signalCode !== null) throw new Error('Command did not exit normally')
        return readOutput({ _tag: 'CommandOutput', command, exit, stdout, stderr })
      } finally {
        await end()
        rmSync(area, { recursive: true, force: true })
      }
    },
    catch: failure,
  }),
})
