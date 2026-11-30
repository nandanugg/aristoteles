---
name: assess
description: Discover a project’s work and draft Aristoteles roles, staffing, and directions for review in the Project journal.
---

# Assess a project

Read `AGENTS.md`, `CLAUDE.md`, existing skills and agent instructions, the README and docs, examples of the outputs, and the recent relevant Git history. Keep the sources and locations for each finding, where you looked for contrary examples, and areas you could not verify. Compare output types topic by topic. Draft shared guidance once and scope the differences. Keep conflicting sources together with the owner’s decision or open question.

Prepare drafts against the built-in proposal review direction printed by `work onboard rules`. Use the role-fitness skill to gather staffing evidence. The owner edits and accepts responsibility proposals.

## Open and draft

The owner opens the project with `work onboard open --file=project.yaml` and starts the page with `work start --detach`. Run `work onboard check --file=project.yaml` before asking the owner to open; it reads the whole opening file without writing the journal, and it fails while any `REPLACE` value remains, naming the fields. The owner’s pane must use the same absolute project directory and `ARISTOTELES_DB` as the shell that runs `work start`. The opening file has `owner`, `roles` (exactly one Host and one Pipeline, and any Work roles), `staff` (the initial staff assigned to the host), and `subscription`. Use the checked records. This complete example needs only the owner name and the CLI values replaced:

```yaml
# owner.name must equal this project’s Git user name (`git config user.name`).
owner: { _tag: Human, name: your-git-user-name }
roles:
  - _tag: Host
    key: role:host
    name: Host
    responsibility:
      number: 1
      acceptedIn: 1
      value:
        summary: Send scoped work
        introduction: Read the project and establish the scope.
        duties: [Send a task with one role drawn from an accepted direction.]
  - _tag: Pipeline
    key: role:pipeline
    name: Pipeline
    responsibility:
      number: 1
      acceptedIn: 1
      value:
        summary: Review raised work
        introduction: Read the raised result and its evidence.
        duties: [Record the cause of a raised finding.]
  - _tag: Work
    key: role:writer
    name: Writer
    responsibility:
      number: 1
      acceptedIn: 1
      value:
        summary: Write the result
        introduction: Read the brief and the accepted direction.
        duties: [Write the assigned result.]
staff:
  _tag: Staff
  key: staff:host
  name: Host staff
  roles: [role:host]
  subagents: 2
  model: claude-sonnet-4
  launch: "claude --model {model} --session-id {session} {prompt}"
  why: The host runs the project and its reviews.
  subscription: { key: subscription:local }
subscription:
  key: subscription:local
  provider: Claude
  account: local
  plan: Team
  usageWindow: 300
  sessions: { _tag: Unlimited }
  estimate: { _tag: NoEstimate }
```

Use the same role shape with `_tag: Pipeline` or `_tag: Work` for the other roles. The initial staff has `_tag: Staff`, `key`, `name`, its list of assigned `roles` as role keys such as `role:host`, `subagents`, `model`, `launch`, `why`, and `subscription`. The staff’s `subscription` is a `{ key: subscription:example }` reference. The opening file’s subscription record has a key, provider, account, plan, usage window, a session limit or Unlimited, and an estimate or NoEstimate. The owner launches the staff session with `work session launch <staff-key>`. The launched staff follows the pane prompt to run `work session ack <session-key>` before using its credential.

The `launch` template is CLI-specific and runs with `sh -c` in a new tmux pane. `{session}` is a provider session UUID; `{model}` and `{prompt}` are shell-quoted. When the template has no `{prompt}`, the launch appends it as the last argument. Examples: `claude --model {model} --session-id {session} {prompt}` for Claude Code and `codex --model {model} {prompt}` for Codex. Aristoteles does not guess the CLI. The `work start` command links the work, assessment, and role-fitness skills only when an optional `aristoteles.yaml` names the folder; `work skill install` already links all four skills.

Keep authored drafts in a local folder such as `.work/drafts/`. Submit each through `work onboard submit "$ARISTOTELES_TOKEN" --on=<read> --file=<draft.yaml>`. The file gives the line, proposal key, move, and input. Open with `move: open` and `input: { value: ..., previous: { _tag: None } }`. For a new version of an accepted direction, give `previous: { _tag: Version, version: ... }` with the complete accepted version. Then use `move: submit` with the exact reviewed candidate in `input.value`.

```yaml
line: Proposal
key: proposal:document
move: submit
input:
  value: <the complete direction>
```

A staffing value uses `_tag: Staffing`, the single subscriptions list, and all staff assignments. Reference the subscription records from their assignments. Assign each role once. When you need the owner’s input, ask a Question about the staffing proposal and its current draft. Use `work question owner` with `owner: { _tag: Proposal, key: ... }` in the input. The draft owns the Question. Wait for its answer before submitting. A responsibility value uses `_tag: Responsibility`, the role key, and the responsibility’s summary, introduction and duties.

## Directions and evidence

A direction has a name, summary, text, source, ordered stages, and standards. Use `{ _tag: Local }` for a local source. For company directions record the repository, merged commit and folder in a Company source. Each stage carries its name, role key, work, and location (Project, File, or Passage).

Put the purpose of the whole result in the Direction’s text, a check across parts in a Standard’s text, and one independently failing condition for a direct executor in a Rule.
Use the Direction or Standard text as the review prompt at its tier. Direct work at every tier follows its applicable Rules. Record which Rules hold or break alongside the Direction or Standard outcome where that tier applies.

A Standard’s scope is Everywhere or Where. Where names a role, or `None` for every role, and the matching context facts it applies to. Fact names are `System`, `Field`, `Language`, `Repository`, `Audience`, and `Output`.

Use `{ _tag: Command, text: ... }` for a deterministic test, or `{ _tag: Prompt, question: ..., source: <Quote> }` for a judgment check. The `holds` and `breaks` example lists each require a Quote or MadeUp excerpt. Put baseline failures in `knownBreaks` with their source locations. Include `knownBreaks: []` when there are none.

```yaml
_tag: Rule
name: Give the rationale
text: State why the change is needed.
verification:
  _tag: Prompt
  question: Does the result explain why this change is needed?
  source: { _tag: Quote, file: docs/format.md, lines: { first: 8, last: 8 }, text: Explain why. }
examples:
  holds:
    - { _tag: MadeUp, text: A shorter queue keeps requests in order. }
  breaks:
    - { _tag: MadeUp, text: The queue changed. }
knownBreaks: []
```

## Handoff from an existing app harness

Use instruction documents as evidence for guidance. Map broad responsibilities to roles and each independent validator condition to a rule. Read the validator’s tests and invocation before choosing the rule scope. Include the local command, arguments and expected output for the exact condition. The task runs those commands in ReadyToReview. In the assessment report, name each duplicate check or conflicting retry loop the app harness must hand off, with the file and invocation the owner needs to change. Retain separately owned publishing and other integrations and identify where they run.

Finish with the topics covered and omitted, the proposed roles and staffing reasons, the proposed direction scopes and evidence, and the app-harness changes the owner must make. Use `work onboard status` for the current project and read basis. The page shows the drafts after fresh review and the exact versions after owner acceptance.

When using an accepted direction to split work, use its ordered stages as
guidance for the whole result. The sender splits the work by meaning and
deliverable, gives each part its own role, goal and place in the order, and
states what fits in the parent’s cross-part review. See the work skill for the
partition input.
