// Short guides: constants code shows by id. This module imports no schemas, so the domain's
// own review-rule builder can read it without a registry cycle.
export const SHORT_GUIDES = {
  'pointer/AtlasTitle': 'Aristoteles guides',
  'pointer/Atlas': 'Run `work guide <topic>` to print that topic exactly as written. An unknown topic prints this atlas.',
  'pointer/HelpCommand': 'work help',
  'pointer/MissingGuide': 'The guide guides/{file} is missing from this checkout. Run work doctor from a full checkout.',
  'pointer/ReviewReread': ' Reread work guide {topic}.',
  'pointer/GuideHeader': 'Guide for {command}. Read it before you act; --noguide silences the guides.',
  'pointer/GuideTopic': 'Run `work guide {topic}` for the full guide.',
  'pointer/GuideHelp': 'Run `work guide cli` for every command, input and example.',
  'pointer/ContinueWait': 'Continue with work wait <token> --on={read}',
  'pointer/Answer': 'work answer "$ARISTOTELES_TOKEN" {address} --on={read} --file=answer.yaml',
  'pointer/Review': 'work review "$ARISTOTELES_TOKEN" {key} --on={read} --file=facts.yaml',
  'pointer/ReviewStopped': 'After stopping the review, run work stopped "$ARISTOTELES_TOKEN" {task} --on={read} --file=found.yaml.',
  'pointer/Stopped': 'After stopping work, run work stopped "$ARISTOTELES_TOKEN" {task} --on={read} --file=found.yaml.',
  'pointer/DropSettled': 'Report what the stopped attempt found: work drop "$ARISTOTELES_TOKEN" {task} --on={read} --file=found.yaml.',
  'pointer/Split': 'work split "$ARISTOTELES_TOKEN" {task} --on={read} --file=split.yaml',
  'pointer/Assess': 'work assess "$ARISTOTELES_TOKEN" {task} --on={read} --file=assessment.yaml',
  'pointer/TryAgain': 'work try-again "$ARISTOTELES_TOKEN" {task} --on={read}',
  'pointer/Fix': 'work onboard "$ARISTOTELES_TOKEN" submit --on={read} --file=fix.yaml',
  'pointer/Contract': 'work onboard "$ARISTOTELES_TOKEN" submit --on={read} --file=contract.yaml',
  'pointer/Report': 'work report "$ARISTOTELES_TOKEN" {task} --on={read} --file=report.yaml',
  'pointer/LaunchAck': 'Run work session ack session:{launch} from this pane to read your introduction, then work session collect session:{launch}.',
  'pointer/LaunchWait': 'After Start work, use the collected credential in the printed work wait command.',
  'pointer/ReviewWait': 'You have a fresh review. Run work wait with the credential in ARISTOTELES_TOKEN and report facts with evidence.',
  'pointer/SessionAck': 'Run work session ack {session} in this pane to read your introduction. Follow its work wait command with ARISTOTELES_TOKEN.',
  'pointer/ActiveWait': 'The project is active. Run work wait (with $ARISTOTELES_TOKEN in a staff or host runner) for the next step.',
  'pointer/PageDown': 'The Project page server is not running. Restart it with work start --detach.',
  'pointer/DeleteHost': 'Only the bound host of {name} can delete it. Start or join it with work session start --project={name}.',
  'pointer/DeleteConfirm': 'Run work project delete {name} --confirm={name} to delete it.',
  'pointer/SkillInstall': 'Unavailable · The /aristoteles skill could not be linked; run work skill install.',
  'pointer/InvalidInput': 'Use the arguments and flags shown by work help.',
  'pointer/OwnerShell': 'Use the project owner’s shell or a current project credential.',
  'pointer/ReadAhead': 'That read is ahead of the journal. Run work wait from your last read.',
  'pointer/Retired': 'Use the current live session. Run work wait to see what is due.',
  'hint/Stale': 'Run work wait and use the new read position.',
  'hint/WrongMove': 'Read the task brief or proposal again; the phase decides the legal move.',
  'hint/WrongActor': 'Use the session that owes this move, or the owner’s page or relayed words.',
  'hint/InvalidInput': 'Copy the complete example from the topic named by the command guide.',
  'hint/InvalidEvidence': 'Report the observation with a quote or command output, naming the artifact when one applies.',
  'hint/RetiredSession': 'Wait for the current assignment; do not retry the old session.',
  'hint/NoCapacity': 'Wait for a free subagent slot or ask the owner to change staffing.',
  'hint/StaffingMinimum': 'Read `work guide staffing`.',
  'hint/Unavailable': 'Re-read the subject phase; the move is not available now.',
} as const

export type ShortGuideId = keyof typeof SHORT_GUIDES

export const REFUSAL_HINTS: Readonly<Record<string, ShortGuideId>> = {
  Stale: 'hint/Stale', WrongMove: 'hint/WrongMove', WrongActor: 'hint/WrongActor',
  InvalidInput: 'hint/InvalidInput', InvalidEvidence: 'hint/InvalidEvidence',
  RetiredSession: 'hint/RetiredSession', NoCapacity: 'hint/NoCapacity',
  StaffingMinimum: 'hint/StaffingMinimum', Unavailable: 'hint/Unavailable',
}
export const refusalHint = (code: string): string | undefined => {
  const id = REFUSAL_HINTS[code]
  return id === undefined ? undefined : guideText(id)
}

export const guideText = (id: ShortGuideId, vars: Readonly<Record<string, string | number>> = {}): string =>
  SHORT_GUIDES[id].replace(/\{(\w+)\}/gu, (_, key: string) => String(vars[key] ?? '{' + key + '}'))

// The built-in proposal review questions. Each rule's id names this entry; the rest of the
// rule (the source citation and examples) stays in the domain's rule builder.
export const REVIEW_QUESTIONS = {
  D1: 'Does every standard and rule quote a project source for the deliverable or artifact it checks?',
  D2: 'Can this rule fail for only one reason?',
  D3: 'Do the examples really hold and break when the question is applied to them?',
  D4: 'Is every condition a program can decide written as a Command, and only real judgment as a Prompt?',
  D5: 'Does each Standard apply only to the role and context facts its source calls for?',
  D6: 'Do the stages list the real steps, in order, each with the role doing it and where the result lives?',
  D7: 'Where two sources disagree, does the draft show both and ask the owner?',
  D8: 'Are existing failures recorded as known breaks without being hidden or counted as new?',
  D9: 'Are the topics the draft leaves out named, so the owner sees the gaps?',
  D10: 'Is the whole result’s purpose in the Direction, each check across parts in a Standard, and each independently failing condition for a direct executor in a Rule?',
  R1: 'Does the role say what kind of work it does as a verb and its object, as widely as possible?',
  R2: 'Is every “how” left out of the role and placed in directions?',
  R3: 'Does it name what the role produces and is answerable for?',
  C1: 'Does every promise state what one part provides another, and nothing about how?',
  C2: 'Can the parent’s review check each promise against the parts’ results?',
  C3: 'Do the promises cover every dependency between the parallel parts?',
  G1: 'Does the retry limit match the rework this project’s work needs, with the evidence for it stated?',
  G2: 'Does the host wait leave time for a real pane answer without hiding a pane that never answers?',
  S1: 'Does each staff’s model match the judgment its roles need, with the reason stated?',
  S2: 'Is each usage estimate backed by named evidence, or “No estimate”?',
  F1: 'Direct only if the change adds scope (a new rule scoped to some tasks) and changes no goal, stage, role, artifact or existing rule.',
} as const

export type ReviewQuestionId = keyof typeof REVIEW_QUESTIONS
export const reviewQuestion = (id: ReviewQuestionId): string => REVIEW_QUESTIONS[id]
