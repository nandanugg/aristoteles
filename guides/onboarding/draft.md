# Draft and open a project

## The opening file

The owner opens the project with `work onboard open --file=project.yaml` and starts the page
with `work start --detach`. Run `work onboard check --file=project.yaml` before asking the
owner to open; it reads the whole opening file without writing the journal, and it fails while
any `REPLACE` value remains, naming the fields. The owner's pane must use the same absolute
project directory and `ARISTOTELES_DB` as the shell that runs `work start`.

An AI shell is not a TTY: do not run the open, the launch, or the activation commands from
it. Give the owner this block, with the same absolute project and journal paths that your
shell uses:

```sh
cd <the project directory>
export ARISTOTELES_DB="<the project directory>/.work/journal.db"
work onboard open --file=project.yaml
work session launch <staff-key>
```

The owner's name must equal the project's Git user name (`git config user.name`). A mismatch
says which name the file has and which name the directory uses.

The opening file has `owner`, `roles` (exactly one Host and one Pipeline, and any Work roles),
`staff` (the initial staff assigned to the host), and `subscription`. Use the checked records.
This complete example needs only the owner name and the CLI values replaced:

```yaml
# owner.name must equal this project's Git user name (`git config user.name`).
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

Use the same role shape with `_tag: Pipeline` or `_tag: Work` for the other roles. The initial
staff has `_tag: Staff`, `key`, `name`, its list of assigned `roles` as role keys such as
`role:host`, `subagents`, `model`, `launch`, `why`, and `subscription`. The staff's
`subscription` is a `{ key: subscription:example }` reference. The owner launches the staff
session with `work session launch <staff-key>`.

The `launch` template is CLI-specific and runs with `sh -c` in a new tmux pane. `{session}` is
a provider session UUID; `{model}` and `{prompt}` are shell-quoted. When the template has no
`{prompt}`, the launch appends it as the last argument. Examples:
`claude --model {model} --session-id {session} {prompt}` for Claude Code and
`codex --model {model} {prompt}` for Codex. Aristoteles does not guess the CLI.

An `aristoteles.yaml` file is optional. Create it when the project should link the
`aristoteles` skill into a CLI-specific folder:

```yaml
models:
  local:
    skills: .claude/skills
```

The launched staff follows the pane prompt to run `work session ack <session-key>` before
using its credential.

## The page and activation

Run `work start --detach` with the same `cd` and `ARISTOTELES_DB`, or have the owner run it in
the same pane; the AI shell and the owner pane must share the exact journal path. Share the
printed local page address with the owner. The page is a project dashboard, not a terminal.
The staff acknowledges in the launched pane with `work session ack <session>` and follows the
wait command printed with its introduction.

The owner reviews the instruction-file inventory and approves activation from the page.
Activation starts a new host pane, not the original host session. In that pane, run
`work session ack <session>` and then `work session collect <session>`; collect delivers the
private credential and the introduction. Keep the credential private. The owner opens work
with **Start work** once the host session is Live. If the original host session was replaced,
follow the new pane and its credential.

The owner can run `work activation resume`, `relaunch`, or `rollback` from their terminal when
activation needs recovery.

## Drafting proposals

Draft and submit the directions, staffing, and responsibility changes through the journal.
Use `work status` or `work onboard status` to find the read basis and
`work onboard show <proposal-key>` to inspect a draft. A staffing consultation is a Question
about the staffing proposal at its current basis. Use `work question owner` and address the
proposal as the question's `owner` in YAML. Wait for the owner's answer before submitting the
draft.

Keep authored drafts in a local folder such as `.work/drafts/`. Submit each through
`work onboard submit "$ARISTOTELES_TOKEN" --on=<read> --file=<draft.yaml>`. The file gives the
line, proposal key, move, and input. Open with `move: open` and
`input: { value: ..., previous: { _tag: None } }`. For a new version of an accepted direction,
give `previous: { _tag: Version, version: ... }` with the complete accepted version. Then use
`move: submit` with the exact reviewed candidate in `input.value`.

```yaml
line: Proposal
key: proposal:document
move: submit
input:
  value: <the complete direction>
```

A responsibility value uses `_tag: Responsibility`, the role key, and the responsibility's
summary, introduction, and duties.

```yaml
_tag: Responsibility
role: role:writer
summary: Write the result
introduction: Read the brief and the accepted direction.
duties: [Write the assigned result.]
```

A staffing value uses `_tag: Staffing`, the single subscriptions list, and all staff
assignments; guides/practices/staffing.md describes what to put in it. A direction value is
described in guides/practices/guidance.md.

When you need the owner's input, ask a Question about the proposal and its current draft. Use
`work question owner` with `owner: { _tag: Proposal, key: ... }` in the input. The draft owns
the Question. Wait for its answer before submitting.

A submitted proposal goes to a fresh child of the host's staff. The child runs `work wait`
with its credential, reads the exact draft, and submits review facts
(guides/practices/review.md). The owner accepts or sends back the reviewed version on the
page. A changed version goes through review again.
