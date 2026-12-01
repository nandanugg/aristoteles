/// <reference types="bun-types" />
import { expect, test } from 'bun:test'
import { Result } from 'effect'
import { openProjectSnapshot } from './project-api.ts'

const serve = (fetch: () => Response) => {
  const server = Bun.serve({ port: 0, fetch })
  return { url: new URL(`http://127.0.0.1:${server.port}/`), stop: () => server.stop(true) }
}
const noChange = () => {}

// A directory with no Git user name refuses the opening snapshot. The page shows the refusal's
// own why, so the owner learns the one setting that blocks them instead of a generic dead end.
test('an opening refusal keeps the server’s reason', async () => {
  const refused = serve(() => Response.json({
    _tag: 'Refusal', code: 'WrongActor',
    why: 'Set the directory’s Git user name before opening the project.',
  }, { status: 403 }))
  try {
    const result = await openProjectSnapshot(refused.url, noChange)
    if (!Result.isFailure(result)) throw new Error('The refusal must not open a page.')
    expect(result.failure).toMatchObject({
      code: 'WrongActor',
      why: 'Set the directory’s Git user name before opening the project.',
    })
  } finally { refused.stop() }
})

// Anything else that answers the opening still names the journal, not an invented refusal.
test('an opening that is not a refusal keeps the journal message', async () => {
  const broken = serve(() => new Response('not a project', { status: 500 }))
  try {
    const result = await openProjectSnapshot(broken.url, noChange)
    if (!Result.isFailure(result)) throw new Error('A failed response must not open a page.')
    expect(result.failure).toMatchObject({
      code: 'Unavailable',
      why: 'The project journal could not be opened.',
    })
  } finally { broken.stop() }
})

test('an empty journal still opens the page’s empty project', async () => {
  const empty = serve(() => Response.json({ project: null, events: [] }))
  try {
    const result = await openProjectSnapshot(empty.url, noChange)
    if (Result.isFailure(result)) throw new Error('The empty snapshot must open.')
    expect(result.success.current()).toBeNull()
  } finally { empty.stop() }
})
