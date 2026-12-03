// The CLI's guides: the onboarding and practice files ship with the CLI, and the command
// reference is generated from the command definitions and their input schemas so it cannot
// drift. `work <command>` prints the guides of that command with its output; `--noguide`
// silences them.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  Assessment, FileContents, Partition, RelayedActDraft, TaskDraftWithPartition, TaskReviewFacts, projectLine, questionLine, taskLine,
  type Of,
} from '../../core/schema/project.ts'

// The code root, as the bundle sees it too: bin/work.js writes each source file's own folder
// in place of import.meta.dir, so the guides are read next to this checkout's sources.
const ROOT = resolve(import.meta.dir, '..', '..')

// One source for every instruction: each guide is one file under guides/.
const FILES = {
  'onboarding/assess': 'onboarding/assess.md',
  'onboarding/draft': 'onboarding/draft.md',
  'onboarding/handoff': 'onboarding/handoff.md',
  'practices/task': 'practices/task.md',
  'practices/split': 'practices/split.md',
  'practices/contract': 'practices/contract.md',
  'practices/guidance': 'practices/guidance.md',
  'practices/roles': 'practices/roles.md',
  'practices/staffing': 'practices/staffing.md',
  'practices/settings': 'practices/settings.md',
  'practices/review': 'practices/review.md',
  'practices/live-work': 'practices/live-work.md',
  'practices/raised': 'practices/raised.md',
} as const

type Guide = keyof typeof FILES | 'cli/work' | 'cli/host' | 'cli/owner'
// Who reads the command: assigned staff and fresh reviews, or the owner and the host.
type Surface = 'work' | 'host' | 'owner'

const openingFields = projectLine.null.moves.open.input.fields
const questionFields = questionLine.null.moves.open.input.fields

// The one command table. The CLI reference is generated from it and from the input schemas, so
// a new field or command shows in the reference without a second list to update.
const COMMANDS: readonly {
  readonly path: readonly string[]
  readonly usage: string
  readonly summary: string
  readonly input: readonly { readonly name: string; readonly fields?: Readonly<Record<string, unknown>> }[]
  readonly guides: readonly Guide[]
  readonly surface: Surface
  // 'main' commands are dispatched before the project CLI, by bin/main.ts.
  readonly dispatch: 'cli' | 'main'
}[] = [
  { path: ['help'], usage: 'work help', summary: 'List the commands. Each command prints its guide with its output.',
    input: [], guides: [], surface: 'work', dispatch: 'cli' },
  { path: ['version'], usage: 'work --version', summary: 'Print the package version, the code root, the journal format, and the Bun version.',
    input: [], guides: [], surface: 'host', dispatch: 'main' },
  { path: ['doctor'], usage: 'work doctor', summary: 'Check Bun, Git, tmux, the code root, and the journal format.',
    input: [], guides: ['practices/live-work'], surface: 'host', dispatch: 'main' },
  { path: ['start'], usage: 'work start [--detach]', summary: 'Start the local Project page for this journal, open it in the browser, and print its address.',
    input: [], guides: ['practices/live-work'], surface: 'host', dispatch: 'main' },
  { path: ['stop'], usage: 'work stop', summary: 'Stop this project’s detached page.',
    input: [], guides: ['practices/live-work'], surface: 'host', dispatch: 'main' },
  { path: ['hook', 'stopped'], usage: 'work hook stopped <run>',
    summary: 'Mark a stopped session’s 32-hex run identity for the project page; the marker is transport, never journaled.',
    input: [], guides: ['practices/live-work'], surface: 'host', dispatch: 'main' },
  { path: ['status'], usage: 'work status', summary: 'Print the project projection and its read basis.',
    input: [], guides: ['practices/live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['onboard', 'open'], usage: 'work onboard open --file=project.yaml',
    summary: 'Open the project from the checked opening file. The host may run it; the owner’s choices stay on the page.',
    input: [{ name: 'opening', fields: openingFields }], guides: ['onboarding/draft', 'onboarding/assess'], surface: 'host', dispatch: 'cli' },
  { path: ['onboard', 'check'], usage: 'work onboard check --file=project.yaml',
    summary: 'Read the opening file without writing the journal; it fails while a REPLACE value remains.',
    input: [{ name: 'opening', fields: openingFields }], guides: ['onboarding/draft'], surface: 'host', dispatch: 'cli' },
  { path: ['onboard', 'status'], usage: 'work onboard status',
    summary: 'Print the project and its read basis before assessing and drafting.',
    input: [], guides: ['onboarding/assess', 'onboarding/draft', 'onboarding/handoff'], surface: 'host', dispatch: 'cli' },
  { path: ['onboard', 'show'], usage: 'work onboard show <token> <proposal>',
    summary: 'Read a draft and its review feedback.', input: [], guides: ['onboarding/draft'], surface: 'work', dispatch: 'cli' },
  { path: ['onboard', 'rules'], usage: 'work onboard rules',
    summary: 'Print the built-in proposal review direction and its rules.', input: [], guides: ['practices/review'], surface: 'work', dispatch: 'cli' },
  { path: ['onboard', 'submit'], usage: 'work onboard submit <token> --on=<read> --file=proposal.yaml',
    summary: 'Submit a proposal draft or response through the journal.',
    input: [], guides: ['onboarding/draft', 'practices/guidance', 'practices/settings'], surface: 'work', dispatch: 'cli' },
  { path: ['onboard', 'accept'], usage: 'work onboard accept <proposal> --on=<read>',
    summary: 'Accept the exact reviewed proposal version.', input: [], guides: ['onboarding/draft'], surface: 'host', dispatch: 'cli' },
  { path: ['onboard', 'remove'], usage: 'work onboard remove <proposal> --on=<read>',
    summary: 'Remove a proposal.', input: [], guides: ['onboarding/draft'], surface: 'host', dispatch: 'cli' },
  { path: ['onboard', 'send-back'], usage: 'work onboard send-back <proposal> --on=<read> --why=<reason>',
    summary: 'Send a proposal back to its draft with the reason.', input: [], guides: ['onboarding/draft'], surface: 'host', dispatch: 'cli' },
  { path: ['activation'], usage: 'work activation resume|relaunch|rollback',
    summary: 'Recover a project activation; the host may run it.', input: [], guides: ['onboarding/draft'], surface: 'host', dispatch: 'cli' },
  { path: ['project', 'start'], usage: 'work project start --on=<read>',
    summary: 'Start work on an activated project.', input: [], guides: ['practices/live-work'], surface: 'host', dispatch: 'cli' },
  { path: ['project', 'end'], usage: 'work project end --on=<read>',
    summary: 'End the project.', input: [], guides: ['practices/live-work'], surface: 'host', dispatch: 'cli' },
  { path: ['session', 'launch'], usage: 'work session launch <staff>',
    summary: 'Launch a staff session in a new tmux pane; the host may run it.', input: [], guides: ['onboarding/draft'], surface: 'host', dispatch: 'cli' },
  { path: ['session', 'observe'], usage: 'work session observe <session>',
    summary: 'Report whether the session ended, is live, is starting, or is paused.', input: [], guides: ['practices/live-work'], surface: 'host', dispatch: 'cli' },
  { path: ['session', 'end'], usage: 'work session end <session>',
    summary: 'End a staff session.', input: [], guides: ['practices/live-work'], surface: 'host', dispatch: 'cli' },
  { path: ['session', 'ack'], usage: 'work session ack <session>',
    summary: 'Acknowledge a launched session in its own pane.', input: [], guides: ['practices/live-work'], surface: 'host', dispatch: 'cli' },
  { path: ['session', 'collect'], usage: 'work session collect <session>',
    summary: 'Collect the private credential and introduction in the host’s own pane.', input: [], guides: ['onboarding/draft'], surface: 'host', dispatch: 'cli' },
  { path: ['usage'], usage: 'work usage --model | <session> --tokens=<total>',
    summary: 'Print the per-model usage derivation, or correct the measured total on a paused or ended session’s own observation.',
    input: [], guides: ['practices/staffing', 'practices/live-work'], surface: 'host', dispatch: 'cli' },
  { path: ['wait'], usage: 'work wait <token> [--on=<last-read>]',
    summary: 'Show the changed journal and the next step for this session or review.', input: [], guides: ['practices/live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['send'], usage: 'work send [<token>] --on=<read> --file=task.yaml',
    summary: 'Send a task brief, with its partition when it has parts.',
    input: [{ name: 'TaskDraftWithPartition', fields: TaskDraftWithPartition.fields }], guides: ['practices/task', 'practices/split'], surface: 'work', dispatch: 'cli' },
  { path: ['brief'], usage: 'work brief <token> <task>',
    summary: 'Show the goal, pinned versions, stages, criteria, phase, and feedback of a task.', input: [], guides: ['practices/task'], surface: 'work', dispatch: 'cli' },
  { path: ['report'], usage: 'work report <token> <task> --on=<read> --file=report.yaml',
    summary: 'Begin or report an attempt: `{}` to begin, or `{ attempt, summary, files, found }`. Raise with `{ attempt, reason, evidence, found }`. `found` is `Finished | NotStarted | Partly` with the observation evidence it rests on when the brief reports an earlier attempt.',
    input: [{ name: 'WorkResult', fields: taskLine.Working.moves.next.submission.input.fields }], guides: ['practices/task', 'practices/live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['review'], usage: 'work review <token> <task|proposal> --on=<read> --file=facts.yaml',
    summary: 'Report the outcomes and findings of a fresh review. A grouped review puts every member in `members`; one task’s `facts` is a group of one.',
    input: [{ name: 'facts', fields: TaskReviewFacts.fields }, { name: 'members [ { task, facts } ]' }],
    guides: ['practices/review'], surface: 'work', dispatch: 'cli' },
  { path: ['split'], usage: 'work split [<token>] <task> --on=<read> --file=split.yaml',
    summary: 'Split a task by meaning and deliverable into ordered parts.',
    input: [{ name: 'Partition', fields: Partition.fields }], guides: ['practices/split', 'practices/contract'], surface: 'work', dispatch: 'cli' },
  { path: ['join-parts'], usage: 'work join-parts [<token>] <task> --on=<read> --file=split.yaml',
    summary: 'Merge adjacent parts into fewer parts; the file carries the full partition.',
    input: [{ name: 'Partition', fields: Partition.fields }], guides: ['practices/split'], surface: 'work', dispatch: 'cli' },
  { path: ['redistribute'], usage: 'work redistribute [<token>] <task> --on=<read> --file=split.yaml',
    summary: 'Change the parts while keeping the part count; the file carries the full partition.',
    input: [{ name: 'Partition', fields: Partition.fields }], guides: ['practices/split'], surface: 'work', dispatch: 'cli' },
  { path: ['send-back'], usage: 'work send-back [<token>] <task> --on=<read> --file=brief.yaml',
    summary: 'Send a correction or a split brief for the same part.',
    input: [], guides: ['practices/split', 'practices/task'], surface: 'work', dispatch: 'cli' },
  { path: ['assess'], usage: 'work assess <token> <task> --on=<read> --file=assessment.yaml',
    summary: 'Record why a raised result missed: Staff, Guidance, or MovingTarget.',
    input: [{ name: 'Assessment', fields: Assessment.fields }], guides: ['practices/raised'], surface: 'work', dispatch: 'cli' },
  { path: ['try-again'], usage: 'work try-again <token> <task> --on=<read>',
    summary: 'Return a raised task to its role once, with the breaks and a fresh retry count.',
    input: [], guides: ['practices/raised', 'practices/staffing', 'practices/roles'], surface: 'work', dispatch: 'cli' },
  { path: ['take-as-is'], usage: 'work take-as-is <task> --on=<read> --why=<reason>',
    summary: 'The owner takes a raised result as it stands.', input: [], guides: ['practices/raised'], surface: 'host', dispatch: 'cli' },
  { path: ['drop'], usage: 'work drop <task> --on=<read> [--why=<reason>] [--file=found.yaml]',
    summary: 'The sender drops a task; a started one reads the finding and its observation evidence from the file: Finished, NotStarted or Partly. After a session end closed the drop, the same move takes only the finding file and settles it.',
    input: [], guides: ['practices/raised', 'practices/live-work'], surface: 'host', dispatch: 'cli' },
  { path: ['stopped'], usage: 'work stopped <token> <task> --on=<read> --file=found.yaml',
    summary: 'Confirm that a stopped attempt or review is no longer running, with what its work left.',
    input: [], guides: ['practices/live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['question'], usage: 'work question [<token>] <recipient> --on=<read> --file=question.yaml',
    summary: 'Ask the owner or a staff member a checked question.',
    input: [{ name: 'question', fields: questionFields }], guides: ['practices/live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['answer'], usage: 'work answer [<token>] <question-address> --on=<read> --file=answer.yaml',
    summary: 'Answer a question in the form it expects.', input: [], guides: ['practices/live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['act', 'relay'], usage: 'work act relay <token> --on=<read> --file=act.yaml',
    summary: 'Relay the owner’s words and exact target as an Act. The target’s bucket applies it at once or asks the owner; only a split carries the host’s risk judgement.',
    input: [{ name: 'RelayedActDraft', fields: RelayedActDraft.fields }], guides: ['practices/live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['act', 'accept'], usage: 'work act accept <act> --on=<read>',
    summary: 'The owner accepts an asked act; its target applies in the same append.',
    input: [], guides: ['practices/live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['act', 'decline'], usage: 'work act decline <act> --on=<read> --why=<reason>',
    summary: 'The owner declines an asked act with a reason; nothing applies.',
    input: [], guides: ['practices/live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['act', 'withdraw'], usage: 'work act withdraw <act> --on=<read> --why=<reason>',
    summary: 'The relaying host withdraws its own moot ask with a reason.',
    input: [], guides: ['practices/live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['skill', 'install'], usage: 'work skill install',
    summary: 'Link the aristoteles skill into .claude/skills and .agents/skills, out of git.',
    input: [], guides: [], surface: 'host', dispatch: 'cli' },
]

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

// The command reference for one surface, generated from the command definitions and inputs.
const reference = (surface: Surface): readonly string[] => COMMANDS
  .filter((spec) => spec.surface === surface)
  .flatMap((spec) => [
    spec.usage,
    `  ${spec.summary}`,
    ...spec.input.map((input) =>
      `  input: ${input.name}${input.fields ? ' { ' + Object.keys(input.fields).join(', ') + ' }' : ''}`),
  ])

const guideBody = (guide: Guide): readonly string[] => {
  if (guide === 'cli/work' || guide === 'cli/host' || guide === 'cli/owner')
    return ['Every command prints this reference with its guide; --noguide silences it.', '',
      ...reference(guide === 'cli/work' ? 'work' : guide === 'cli/host' ? 'host' : 'owner')]
  const file = FILES[guide]
  try {
    return readFileSync(join(ROOT, 'guides', file), 'utf8').trimEnd().split('\n')
  } catch {
    return [`The guide guides/${file} is missing from this checkout. Run work doctor from a full checkout.`]
  }
}

// The guide of the command a call runs, with its CLI reference. The project CLI passes the
// command it parsed, so a value flag such as `--on 12` never hides the command; a caller
// without a parse passes the argv it typed. Empty when no command matches.
export const guideLines = (
  argv: readonly string[], command?: readonly string[],
): readonly Of<typeof FileContents>[] => {
  const spec = specFor(command ?? commandKey(argv))
  if (!spec) return []
  const guides: readonly Guide[] = [...spec.guides, `cli/${spec.surface}`]
  return [
    '',
    `Guide for ${spec.usage.split(' ').slice(0, 2).join(' ')}. Read it before you act; --noguide silences the guides.`,
    ...guides.flatMap((guide) => ['', `[guide ${guide}]`, '', ...guideBody(guide)]),
  ].map((line) => FileContents.make(line))
}
