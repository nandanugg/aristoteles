import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { guideLines } from './guide.ts'

const text = (argv: readonly string[]) => guideLines(argv, argv).join('\n')
const forms = [
  [['act', 'relay'], 'work act relay <token> --on=<read> --file=act.yaml'],
  [['act', 'accept'], 'work act accept <act> --on=<read>'],
  [['act', 'decline'], 'work act decline <act> --on=<read> --why=<reason>'],
  [['act', 'withdraw'], 'work act withdraw <act> --on=<read> --why=<reason>'],
] as const

test('the generated reference lists every act command and the draft’s input shape', () => {
  const help = text(['help'])
  for (const [, usage] of forms) expect(help).toContain(usage)
  expect(help).toContain('input: RelayedActDraft { key, words, target, risk }')
})

test('each act command prints its practice guide and the same generated reference', () => {
  for (const [command, usage] of forms) {
    const guide = text(command)
    expect(guide, command.join(' ')).toContain('[guide practices/live-work]')
    expect(guide, command.join(' ')).toContain('[guide cli/work]')
    expect(guide, command.join(' ')).toContain(usage)
  }
})

test('the CLI help and the generated reference name the same act commands', () => {
  // The CLI's own list is the second copy of the forms; a command added to one must reach both.
  const cli = [...readFileSync(new URL('./project.ts', import.meta.url), 'utf8')
    .matchAll(/^ {2}'work act ([^']+)',?$/gmu)].map((match) => match[1]!).join(' ')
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
