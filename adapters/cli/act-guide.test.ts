import { expect, test } from 'bun:test'
import { RelayedActDraft } from '../../core/schema/project.ts'
import { guideLines } from './guide.ts'
import { schemaTextLines } from './schema-text.ts'
import { COMMANDS } from '../../guides/registry.ts'

const text = (argv: readonly string[]) => guideLines(argv, argv).join('\n')
const forms = [
  [['act', 'relay'], 'work act relay <token> --on=<read> --file=act.yaml'],
  [['act', 'accept'], 'work act accept <act> --on=<read>'],
  [['act', 'decline'], 'work act decline <act> --on=<read> --why=<reason>'],
  [['act', 'withdraw'], 'work act withdraw <act> --on=<read> --why=<reason>'],
] as const

test('the generated reference lists every act command and each help prints its full input type', () => {
  const help = text(['help'])
  for (const [, usage] of forms) expect(help).toContain(usage)
  expect(help).not.toContain('input: RelayedActDraft')
  const relay = text(['help', 'act', 'relay'])
  const block = ['  input: RelayedActDraft', ...schemaTextLines(RelayedActDraft, '    ').map(String)].join('\n')
  expect(relay).toContain(block)
})

test('each act command prints its practice guide and the same generated reference', () => {
  for (const [command, usage] of forms) {
    const guide = text(command)
    expect(guide, command.join(' ')).toContain('[guide relay]')
    expect(guide, command.join(' ')).toContain('[guide cli]')
    expect(guide, command.join(' ')).toContain(usage)
  }
})

test('the CLI help and the generated reference name the same act commands', () => {
  // The registry's command table is the one list of act forms.
  const cli = COMMANDS.filter((command) => command.path[0] === 'act')
    .map((command) => command.path[1]).join(' ')
  const help = text(['help'])
  for (const [command, usage] of forms) {
    const word = command[1]!
    expect(cli).toContain(word)
    expect(help).toContain(usage)
  }
  // Exactly the four act commands are generated, in their declared order.
  expect(help.split('\n').filter((line) => line.startsWith('work act '))
    .map((line) => line.split(' ').slice(0, 3).join(' '))).toEqual([
    'work act relay', 'work act accept', 'work act decline', 'work act withdraw',
  ])
})
