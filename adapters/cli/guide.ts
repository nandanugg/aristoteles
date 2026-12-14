// The CLI's guides. The guide registry owns every topic, command pointer, hint, and review
// question; this file only lays them out for `work <command>`, `work guide`, and the atlas.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { FileContents, type Of } from '../../core/schema/project.ts'
import { schemaIdentifier, schemaTextLines } from './schema-text.ts'
import {
  COMMANDS, LONG_GUIDES, guideText, guideTopics,
  type GuideTopic,
} from '../../guides/registry.ts'

// The code root, as the bundle sees it too: bin/work.js writes each source file's own folder
// in place of import.meta.dir, so the guides are read next to this checkout's sources.
const ROOT = resolve(import.meta.dir, '..', '..')
export { guideTopics, type GuideTopic }

// The command words of the plain forms the main dispatcher takes, for a caller that has no
// parsed command to hand: `work start --detach`, `work doctor`, `work --version`.
const commandKey = (argv: readonly string[]): readonly string[] => {
  if (argv[0] === '--version' || argv[0] === 'version') return ['version']
  const words = argv.filter((word) => !word.startsWith('-') && !word.startsWith('run.') && !word.startsWith('host.'))
  return words.slice(0, 2)
}

// The command a call runs. A command with acts is found by its first two words; anything else
// falls back to its first word.
const specFor = (command: readonly string[]) => COMMANDS
  .filter((spec) => spec.path.every((part, index) => command[index] === part))
  .sort((left, right) => right.path.length - left.path.length)[0]

const inputLines = (input: (typeof COMMANDS)[number]['input'][number]): readonly string[] => {
  const identifier = schemaIdentifier(input.schema) ?? 'input'
  const rendered = schemaTextLines(input.schema, '    ').map(String)
  return [`  input: ${identifier}`, ...rendered]
}

const commandReference = (
  spec: (typeof COMMANDS)[number], detailed = true,
): readonly string[] => [
  spec.usage,
  `  ${spec.summary}`,
  ...(detailed ? spec.input.flatMap(inputLines) : []),
]

const guideForSpec = (spec: (typeof COMMANDS)[number]): readonly string[] => {
  const header = guideText('pointer/GuideHeader', { command: spec.usage.split(' ').slice(0, 2).join(' ') })
  return [
    '', header, '', ...commandReference(spec),
    ...spec.guides.flatMap((topic) => ['', `[guide ${topic}]`, '', guideText('pointer/GuideTopic', { topic })]),
    '', '[guide cli]', '', guideText('pointer/GuideHelp'),
  ]
}

const targetSpec = (command: readonly string[]) => {
  const [first, ...rest] = command
  if (first !== 'help') return undefined
  if (rest.length === 0) return undefined
  return specFor(rest)
}

// The top-level work help keeps one line per command: its usage and summary. A specific
// command's help prints the generated full input type from its Schema.
export const commandHelp = (
  noguide = false, command?: readonly string[],
): readonly Of<typeof FileContents>[] => {
  const target = command === undefined ? undefined : targetSpec(['help', ...command])
  if (target !== undefined && target.path[0] !== 'help') {
    const lines = guideForSpec(target)
    return lines.map((line) => FileContents.make(line))
  }
  return [
    ...(noguide ? [] : ['', guideText('pointer/GuideHeader', { command: guideText('pointer/HelpCommand') }), '']),
    ...COMMANDS.flatMap((spec) => [`${spec.usage} — ${spec.summary}`]),
    ...(noguide ? [] : ['', '[guide cli]', '', guideText('pointer/GuideHelp')]),
  ].map((line) => FileContents.make(line))
}

// The atlas is the entry point: every topic, one line on what it holds, and how to open it.
export const atlasText = (): string => [
  guideText('pointer/AtlasTitle'),
  '',
  guideText('pointer/Atlas'),
  '',
  ...guideTopics.map((topic) => `${topic} — ${LONG_GUIDES[topic].about}`),
  '',
].join('\n')

const topicBody = (topic: GuideTopic): string => LONG_GUIDES[topic].files.map((file) => {
  try {
    return readFileSync(join(ROOT, 'guides', file), 'utf8')
  } catch {
    return guideText('pointer/MissingGuide', { file }) + '\n'
  }
}).join('')

// `work guide <topic>` prints the topic exactly as written; no topic or an unknown topic
// prints the atlas. A topic that is a folder prints its files in their declared order.
export const guideTopicText = (topic?: string): string => {
  const name = topic?.trim().toLowerCase()
  if (!name || !(name in LONG_GUIDES)) return atlasText()
  return topicBody(name as GuideTopic)
}

// The guide of the command a call runs. Each command prints its own reference and short
// pointers to the full topics; `work help` prints the whole work reference. The project CLI
// passes the command it parsed, so a value flag such as `--on 12` never hides the command.
export const guideLines = (
  argv: readonly string[], command?: readonly string[],
): readonly Of<typeof FileContents>[] => {
  const words = command ?? commandKey(argv)
  if (words[0] === 'help') {
    const fromArgv = argv.filter((word) => !word.startsWith('-') && !word.startsWith('run.') && !word.startsWith('host.'))
    const targetWords = command !== undefined ? command.slice(1) : fromArgv.slice(1)
    const target = targetWords.length > 0 ? specFor(targetWords) : undefined
    if (target !== undefined && target.path[0] !== 'help')
      return guideForSpec(target).map((line) => FileContents.make(line))
    return commandHelp(false)
  }
  const spec = specFor(words)
  if (!spec) return []
  return guideForSpec(spec).map((line) => FileContents.make(line))
}
