import { Effect, Result } from 'effect'
import { PaneAddress, StaffSessionKey, type Of, type Project, type Refusal } from '../../core/schema/project.ts'

// The live terminal of a staff session: the page polls the pane's screen and types into it.
// This is transport only: no byte here is journaled. W4 implements the tmux transport.
export const terminalRequest = (
  _dir: string, _url: URL, _request: Request, _project: Project,
): Effect.Effect<Response, Refusal> =>
  Effect.succeed(new Response(JSON.stringify({ error: 'The terminal transport is not ready.' }), {
    status: 501, headers: { 'content-type': 'application/json' },
  }))

export const terminalAvailable = (_project: Project): boolean => false

export const terminalPanes = (_project: Project): readonly Of<typeof PaneAddress>[] => []

export const terminalSessionOf = (_project: Project, _key: Of<typeof StaffSessionKey>):
Result.Result<Of<typeof StaffSessionKey>, Refusal> =>
  Result.fail({ _tag: 'Refusal', code: 'WrongMove', why: 'The terminal transport is not ready.' } as unknown as Refusal)
