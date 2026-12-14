// The one guide registry. Long guides are markdown topics under guides/. Short guides are
// the constants code prints: refusal hints, command pointers, and the built-in review rule
// questions. Code shows guidance by id; the guide tests fail on an unreferenced entry or on
// guidance copied inline outside this file.
import { Schema } from 'effect'
import {
  Answer, AnswerKind, Assessment, Evidence, Found, Markdown, OptionIndex, PartitionDraft, ProposalKey,
  ProposalSubmission, ProposalValue, QuestionKey, QuestionOwner, ReadPosition, ReviewGroup, RelayedActDraft,
  ShortAnswer, TaskDraft, TaskDraftWithPartition, TaskKey, TaskReviewFacts, projectLine, taskLine,
} from '../core/schema/project.ts'

export const LONG_GUIDES = {
  introduction: { about: 'what Aristoteles is, the roles, the deliverables and artifacts, and a project’s flow end to end', files: ['introduction.md'] },
  'how-it-works': { about: 'the journal, lines and moves, duties, reviews, tasks, artifacts, returns, splits, contracts, settings, relays, budgets and usage', files: ['how-it-works.md'] },
  onboarding: { about: 'assess the deliverable and its artifacts, draft and open the project, review proposals, activate, and hand off', files: ['onboarding/assess.md', 'onboarding/draft.md', 'onboarding/handoff.md'] },
  staffing: { about: 'roles, the judgment the work needs, models, subscriptions, recorded usage, and ready launch templates for Claude Code, Codex and opencode', files: ['staffing.md'] },
  task: { about: 'make, send, begin and report a task for a deliverable and its artifacts', files: ['task.md'] },
  split: { about: 'partition work by meaning and deliverable, order, join, redistribute, and corrections', files: ['split.md'] },
  contract: { about: 'promises about deliverables and artifacts between dependent parts and their rechecks', files: ['contract.md'] },
  review: { about: 'fresh review facts for deliverables and artifacts, groups, outcomes and findings', files: ['review.md'] },
  raised: { about: 'assess, fix, retry, take as is, drop and settle raised work', files: ['raised.md'] },
  'live-work': { about: 'wait, read positions, sessions, questions, answers, usage and stops', files: ['live-work.md'] },
  roles: { about: 'role responsibilities over deliverables and artifacts, and role proposals', files: ['roles.md'] },
  relay: { about: 'relay the owner’s acts and handle asked and judged moves', files: ['relay.md'] },
  cli: { about: 'every command, its input file, a complete example, and its refusals', files: ['cli.md'] },
  troubleshooting: { about: 'common refusals and what to do', files: ['troubleshooting.md'] },
} as const

export type GuideTopic = keyof typeof LONG_GUIDES
export const guideTopics = Object.keys(LONG_GUIDES) as readonly GuideTopic[]

// Short guides are constants. `{name}` placeholders are filled by the caller from state.
export * from './short.ts'

// Who reads the command: assigned staff and fresh reviews, or the owner and the host.
export type Surface = 'work' | 'host' | 'owner'

const opening = projectLine.null.moves.open.input
const openingFields = opening.fields
const QuestionDraft = Schema.Struct({ key: QuestionKey, owner: QuestionOwner, text: Markdown, expects: AnswerKind })
const workResult = taskLine.Working.moves.next.submission.input
const workRaise = taskLine.Working.moves.raise.submission.input
const tooBigRaise = taskLine.Sent.moves.raise.submission.input
const beginReport = taskLine.Sent.moves.next.submission.input
const ReportInput = Schema.Union([workResult, workRaise, tooBigRaise, beginReport])
const ReportFields = {
  ...workResult.fields,
  reason: workRaise.fields.reason,
  evidence: workRaise.fields.evidence,
  why: tooBigRaise.fields.why,
}
const SendInput = Schema.Union([
  Schema.Struct({ key: TaskKey, ...TaskDraftWithPartition.fields }),
  Schema.Struct({ key: TaskKey, ...TaskDraft.fields }),
])
const sendFields = { key: TaskKey, ...TaskDraftWithPartition.fields }
const operation = taskLine.Working.moves.track.submission.input
const correction = taskLine.Raised.moves.back.input
const membersInput = Schema.Struct({ members: ReviewGroup })
const proposalSubmissionFields = {
  read: ReadPosition, line: Schema.Literal('Proposal'), key: ProposalKey,
  move: Schema.Literals(['open', 'submit', 'accept', 'remove', 'review', 'sendBack']), input: ProposalValue,
}
const answerFields = { _tag: Schema.String, text: ShortAnswer, picked: OptionIndex, cells: OptionIndex }
const foundFields = { _tag: Schema.String, evidence: Evidence }

// The one command table. The CLI reference is generated from it and from the input schemas, so
// a new field or command shows in the reference without a second list to update.
export const COMMANDS: readonly {
  readonly path: readonly string[]
  readonly usage: string
  readonly summary: string
  readonly input: readonly {
    readonly name: string
    readonly fields?: Readonly<Record<string, Schema.Top>>
    readonly schema?: Schema.Top
  }[]
  readonly guides: readonly GuideTopic[]
  readonly surface: Surface
  // 'main' commands are dispatched before the project CLI, by bin/main.ts.
  readonly dispatch: 'cli' | 'main'
}[] = [
  { path: ['help'], usage: 'work help', summary: 'List the commands. Each command prints its guide with its output.',
    input: [], guides: [], surface: 'work', dispatch: 'cli' },
  { path: ['guide'], usage: 'work guide [<topic>]',
    summary: 'Print the atlas, or one guide topic exactly as written. An unknown topic prints the atlas.',
    input: [], guides: ['introduction'], surface: 'work', dispatch: 'main' },
  { path: ['version'], usage: 'work --version', summary: 'Print the package version, the code root, the journal format, and the Bun version.',
    input: [], guides: [], surface: 'host', dispatch: 'main' },
  { path: ['doctor'], usage: 'work doctor', summary: 'Check Bun, Git, tmux, the code root, the journal format, and how the page starts.',
    input: [], guides: ['live-work'], surface: 'host', dispatch: 'main' },
  { path: ['start'], usage: 'work start [--project=<name>] [--detach]', summary: 'Start the local Project page for this project, open it in the browser, and print its address.',
    input: [], guides: ['live-work'], surface: 'host', dispatch: 'main' },
  { path: ['stop'], usage: 'work stop [--project=<name>]', summary: 'Stop this project’s page service or detached page.',
    input: [], guides: ['live-work'], surface: 'host', dispatch: 'main' },
  { path: ['hook', 'stopped'], usage: 'work hook stopped <run>',
    summary: 'Mark a stopped session’s 32-hex run identity for the project page; the marker is transport, never journaled.',
    input: [], guides: ['live-work'], surface: 'host', dispatch: 'main' },
  { path: ['status'], usage: 'work status', summary: 'Print the project projection and its read basis.',
    input: [], guides: ['live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['onboard', 'open'], usage: 'work onboard open --file=project.yaml',
    summary: 'Open the project from the checked opening file. The host may run it; the owner’s choices stay on the page.',
    input: [{ name: 'opening', schema: opening, fields: openingFields }], guides: ['onboarding'], surface: 'host', dispatch: 'cli' },
  { path: ['onboard', 'check'], usage: 'work onboard check --file=project.yaml',
    summary: 'Read the opening file without writing the journal; it fails while a REPLACE value remains.',
    input: [{ name: 'opening', schema: opening, fields: openingFields }], guides: ['onboarding'], surface: 'host', dispatch: 'cli' },
  { path: ['onboard', 'status'], usage: 'work onboard status',
    summary: 'Print the project and its read basis before assessing and drafting.',
    input: [], guides: ['onboarding'], surface: 'host', dispatch: 'cli' },
  { path: ['onboard', 'show'], usage: 'work onboard show <token> <proposal>',
    summary: 'Read a draft and its review feedback.', input: [], guides: ['onboarding'], surface: 'work', dispatch: 'cli' },
  { path: ['onboard', 'rules'], usage: 'work onboard rules',
    summary: 'Print the built-in proposal review direction and its rules.', input: [], guides: ['review'], surface: 'work', dispatch: 'cli' },
  { path: ['onboard', 'submit'], usage: 'work onboard submit <token> --on=<read> --file=proposal.yaml',
    summary: 'Submit a proposal draft or response through the journal.',
    input: [{ name: 'ProposalSubmission', schema: ProposalSubmission, fields: proposalSubmissionFields }], guides: ['onboarding', 'task', 'how-it-works'], surface: 'work', dispatch: 'cli' },
  { path: ['onboard', 'accept'], usage: 'work onboard accept <proposal> --on=<read>',
    summary: 'Accept the exact reviewed proposal version, or apply a Settings draft after activation.',
    input: [], guides: ['onboarding'], surface: 'host', dispatch: 'cli' },
  { path: ['onboard', 'remove'], usage: 'work onboard remove <proposal> --on=<read>',
    summary: 'Remove a proposal.', input: [], guides: ['onboarding'], surface: 'host', dispatch: 'cli' },
  { path: ['onboard', 'send-back'], usage: 'work onboard send-back <proposal> --on=<read> --why=<reason>',
    summary: 'Send a proposal back to its draft with the reason.', input: [], guides: ['onboarding'], surface: 'host', dispatch: 'cli' },
  { path: ['activation'], usage: 'work activation resume|relaunch|rollback',
    summary: 'Recover a project activation; the host may run it.', input: [], guides: ['onboarding'], surface: 'host', dispatch: 'cli' },
  { path: ['project', 'start'], usage: 'work project start --on=<read>',
    summary: 'Start work on an activated project.', input: [], guides: ['live-work'], surface: 'host', dispatch: 'cli' },
  { path: ['project', 'delete'], usage: 'work project delete <name> [--confirm=<name>]',
    summary: 'Preview, then with the exact confirmation stop this project’s sessions and page and remove only its .work area. The bound host runs it; the owner confirms in the conversation.',
    input: [], guides: ['live-work'], surface: 'host', dispatch: 'cli' },
  { path: ['session', 'launch'], usage: 'work session launch <staff>',
    summary: 'Launch a staff session on the project’s runner (tmux pane or T3 Code thread); the host may run it.', input: [], guides: ['staffing'], surface: 'host', dispatch: 'cli' },
  { path: ['session', 'start'], usage: 'work session start --project=<name>',
    summary: 'Bind the current tmux pane or T3 Code thread as the host session and print its token. The pasted AI runs it; the owner never does.',
    input: [], guides: ['onboarding', 'live-work'], surface: 'host', dispatch: 'cli' },
  { path: ['session', 'observe'], usage: 'work session observe <session>',
    summary: 'Report whether the session ended, is live, is starting, or is paused.', input: [], guides: ['live-work'], surface: 'host', dispatch: 'cli' },
  { path: ['session', 'end'], usage: 'work session end <session>',
    summary: 'End a staff session.', input: [], guides: ['live-work'], surface: 'host', dispatch: 'cli' },
  { path: ['session', 'ack'], usage: 'work session ack <session>',
    summary: 'Acknowledge a launched session in its own pane.', input: [], guides: ['live-work'], surface: 'host', dispatch: 'cli' },
  { path: ['session', 'collect'], usage: 'work session collect <session>',
    summary: 'Collect the private credential and introduction in the host’s own pane.', input: [], guides: ['onboarding'], surface: 'host', dispatch: 'cli' },
  { path: ['usage'], usage: 'work usage --model | <session> --tokens=<total>',
    summary: 'Print the per-model usage derivation, or correct the measured total on a paused or ended session’s own observation.',
    input: [], guides: ['staffing', 'live-work'], surface: 'host', dispatch: 'cli' },
  { path: ['wait'], usage: 'work wait <token> [--on=<last-read>]',
    summary: 'Show the changed journal and the next step for this session or review.', input: [], guides: ['live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['send'], usage: 'work send [<token>] --on=<read> --file=task.yaml',
    summary: 'Send a task with its owner summary and staff brief for a deliverable and its artifacts, with its partition when it has parts.',
    input: [{ name: 'TaskDraft | TaskDraftWithPartition', schema: SendInput, fields: sendFields }], guides: ['task', 'split'], surface: 'work', dispatch: 'cli' },
  { path: ['brief'], usage: 'work brief <token> <task>',
    summary: 'Show a task’s staff brief, pinned versions, stages, criteria, phase, and feedback.', input: [], guides: ['task'], surface: 'work', dispatch: 'cli' },
  { path: ['report'], usage: 'work report <token> <task> --on=<read> --file=report.yaml',
    summary: 'Begin or report a work attempt, or raise a problem with the task.',
    input: [{ name: 'WorkResult | raise', schema: ReportInput, fields: ReportFields }], guides: ['task', 'live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['track'], usage: 'work track <token> <task> --on=<read> --file=operation.yaml',
    summary: 'Record one operation status change on the working attempt: NotStarted, Running, Succeeded, or Failed with evidence. A retry names the failed operation it replaces in `previous`.',
    input: [{ name: 'Operation', schema: operation, fields: operation.fields }], guides: ['task', 'live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['review'], usage: 'work review <token> <task|proposal> --on=<read> --file=facts.yaml',
    summary: 'Report the outcomes and findings of a fresh review. A grouped review puts every member in `members`; one task’s `facts` is a group of one.',
    input: [{ name: 'facts', schema: TaskReviewFacts, fields: TaskReviewFacts.fields },
      { name: 'members [ { task, facts } ]', schema: membersInput, fields: membersInput.fields }],
    guides: ['review'], surface: 'work', dispatch: 'cli' },
  { path: ['split'], usage: 'work split [<token>] <task> --on=<read> --file=split.yaml',
    summary: 'Split a task by meaning and deliverable into ordered parts.',
    input: [{ name: 'PartitionDraft', schema: PartitionDraft, fields: PartitionDraft.fields }], guides: ['split', 'contract'], surface: 'work', dispatch: 'cli' },
  { path: ['join-parts'], usage: 'work join-parts [<token>] <task> --on=<read> --file=split.yaml',
    summary: 'Merge adjacent parts into fewer parts; the file carries the full partition.',
    input: [{ name: 'PartitionDraft', schema: PartitionDraft, fields: PartitionDraft.fields }], guides: ['split'], surface: 'work', dispatch: 'cli' },
  { path: ['redistribute'], usage: 'work redistribute [<token>] <task> --on=<read> --file=split.yaml',
    summary: 'Change the parts while keeping the part count; the file carries the full partition.',
    input: [{ name: 'PartitionDraft', schema: PartitionDraft, fields: PartitionDraft.fields }], guides: ['split'], surface: 'work', dispatch: 'cli' },
  { path: ['send-back'], usage: 'work send-back [<token>] <task> --on=<read> --file=brief.yaml',
    summary: 'Send a correction or a split brief for the same part.',
    input: [{ name: 'Correction', schema: correction, fields: correction.fields }], guides: ['split', 'task'], surface: 'work', dispatch: 'cli' },
  { path: ['assess'], usage: 'work assess <token> <task> --on=<read> --file=assessment.yaml',
    summary: 'Record why a raised result missed: Staff, Guidance, or MovingArtifact.',
    input: [{ name: 'Assessment', schema: Assessment, fields: Assessment.fields }], guides: ['raised'], surface: 'work', dispatch: 'cli' },
  { path: ['try-again'], usage: 'work try-again <token> <task> --on=<read>',
    summary: 'Return a raised task to its role once, with the breaks and a fresh retry count.',
    input: [], guides: ['raised', 'staffing', 'roles'], surface: 'work', dispatch: 'cli' },
  { path: ['add-budget'], usage: 'work add-budget <task> --on=<read> --tokens=<n> --minutes=<m>',
    summary: 'The owner extends a Budget-raised run’s limit; the run resumes with the added tokens and minutes.',
    input: [], guides: ['raised'], surface: 'host', dispatch: 'cli' },
  { path: ['take-as-is'], usage: 'work take-as-is <task> --on=<read> --why=<reason>',
    summary: 'The owner takes a raised result as it stands.', input: [], guides: ['raised'], surface: 'host', dispatch: 'cli' },
  { path: ['drop'], usage: 'work drop <task> --on=<read> [--why=<reason>] [--file=found.yaml]',
    summary: 'The sender drops a task; a started one reads the finding and its observation evidence from the file: Finished, NotStarted or Partly. After a session end closed the drop, the same move takes only the finding file and settles it.',
    input: [{ name: 'Found', schema: Found, fields: foundFields }], guides: ['raised', 'live-work'], surface: 'host', dispatch: 'cli' },
  { path: ['stopped'], usage: 'work stopped <token> <task> --on=<read> --file=found.yaml',
    summary: 'Confirm that a stopped attempt or review is no longer running, with what its work left.',
    input: [{ name: 'Found', schema: Found, fields: foundFields }], guides: ['live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['question'], usage: 'work question [<token>] <recipient> --on=<read> --file=question.yaml',
    summary: 'Ask the owner or a staff member a checked question.',
    input: [{ name: 'QuestionDraft', schema: QuestionDraft, fields: QuestionDraft.fields }], guides: ['live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['answer'], usage: 'work answer [<token>] <question-address> --on=<read> --file=answer.yaml',
    summary: 'Answer a question in the form it expects.',
    input: [{ name: 'Answer', schema: Answer, fields: answerFields }], guides: ['live-work'], surface: 'work', dispatch: 'cli' },
  { path: ['act', 'relay'], usage: 'work act relay <token> --on=<read> --file=act.yaml',
    summary: 'Relay the owner’s words and exact move as an Act. The move’s bucket applies it at once or asks the owner; only a split carries the host’s risk judgement.',
    input: [{ name: 'RelayedActDraft', schema: RelayedActDraft, fields: RelayedActDraft.fields }], guides: ['relay'], surface: 'work', dispatch: 'cli' },
  { path: ['act', 'accept'], usage: 'work act accept <act> --on=<read>',
    summary: 'The owner accepts an asked act; its move applies in the same append.',
    input: [], guides: ['relay'], surface: 'work', dispatch: 'cli' },
  { path: ['act', 'decline'], usage: 'work act decline <act> --on=<read> --why=<reason>',
    summary: 'The owner declines an asked act with a reason; nothing applies.',
    input: [], guides: ['relay'], surface: 'work', dispatch: 'cli' },
  { path: ['act', 'withdraw'], usage: 'work act withdraw <act> --on=<read> --why=<reason>',
    summary: 'The relaying host withdraws its own moot ask with a reason.',
    input: [], guides: ['relay'], surface: 'work', dispatch: 'cli' },
  { path: ['skill', 'install'], usage: 'work skill install',
    summary: 'Link the aristoteles skill into .claude/skills and .agents/skills, out of git.',
    input: [], guides: ['introduction'], surface: 'host', dispatch: 'cli' },
]
