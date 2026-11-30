import { Effect, Result } from 'effect'
import type { Project, Refusal } from '../../core/schema/project.ts'

// The live terminal of a staff session: the page polls the pane's screen and types into it.
// This is transport only: no byte here is journaled. W4 implements the tmux transport.
export const terminalRequest = (
  _dir: string, _url: URL, _request: Request, _project: Project,
): Effect.Effect<Response, Refusal> =>
  Effect.succeed(new Response(JSON.stringify({ error: 'The terminal transport is not ready.' }), {
    status: 501, headers: { 'content-type': 'application/json' },
  }))

export const terminalAvailable = (_project: Project): boolean => false

export const terminalPanes = (_project: Project): readonly string[] => []

export const terminalSessionOf = (_project: Project, _key: string): Result.Result<string, Refusal> =>
  Result.fail({ _tag: 'Refusal', code: 'WrongMove', why: 'The terminal transport is not ready.' } as unknown as Refusal)
