// The Project page server's own record: the pid and port a started page wrote under the
// journal's folder. The health answer proves the server at that port still serves this
// directory, so the start path reuses a running page and `work wait` says when it is down.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Schema } from 'effect'
import { PROJECT_FORMAT, dbPath, digest } from '../../core/services/project.ts'

const ServerPid = Schema.Int.check(Schema.isGreaterThan(0)).pipe(Schema.brand('ServerPid'))
const ServerPort = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })).pipe(Schema.brand('ServerPort'))
const launchFile = Schema.Struct({ pid: ServerPid, port: ServerPort })

// The record is a local file, named by the journal's folder. Its URL keeps the path out of an
// exported raw string; callers that write or remove the file convert it with fileURLToPath.
export const pageRecordUrl = (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): URL => {
  const database = dbPath(dir, env)
  return pathToFileURL(join(dirname(database), 'project-ui', digest(dir + '\0' + database) + '.json'))
}
export const readPageRecord = (record: string) => {
  try {
    return Schema.decodeUnknownSync(launchFile)(JSON.parse(readFileSync(record, 'utf8')))
  } catch { return null }
}
export const pageAlive = (pid: number) => {
  try { process.kill(pid, 0); return true } catch { return false }
}
export const pageHealth = async (url: URL, dir: string) => {
  try {
    const response = await fetch(new URL('health', url), { signal: AbortSignal.timeout(500) })
    const health = Schema.decodeUnknownSync(Schema.Struct({ dir: Schema.String, format: Schema.Literal(PROJECT_FORMAT) }))(await response.json())
    return response.ok && health.dir === dir ? url : null
  } catch { return null }
}
export const pageServerUrl = async (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): Promise<URL | null> => {
  const saved = readPageRecord(fileURLToPath(pageRecordUrl(dir, env)))
  return saved && pageAlive(saved.pid) ? pageHealth(new URL(`http://127.0.0.1:${saved.port}/`), dir) : null
}
