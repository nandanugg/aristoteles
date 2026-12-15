# Draft and open a project

## Open the project

The host opens the project from its own runner: a tmux pane, or a T3 Code thread on the VPS.
The host is checked by its own bound session: opening must run from a tmux pane or a T3 Code
thread, or it is refused. The opening observes that address and stores host checks
`[Started, Watched]` on the host staff record in the opening record; the opening file's staff
omits `checks`. `Answered`, `Stopped`, and `Metered` arrive later from the host session's
`check` events. There is no unchecked host record.
Plain `work session start --project=<name>` opens a
fresh project with the host's own staff card and the default Host and Pipeline roles, then
starts the page. The first page the owner sees is Onboarding on the Directions step; they
never fill an opening form. The host's own staff card is `staff:host`, named `Host staff`, serving both
default roles with a `subagents` entry that counts two child sessions on their own model and
one local subscription. A direction, a role change, and a staffing change are then proposals
the host drafts; the page shows them read-only, and the owner tells the host what to change.

A host that needs other roles, staff, or subscription values may open the project explicitly
with `work onboard open --file=project.yaml`; `work session start` in the host runner opens the page. Run
`work onboard check --file=project.yaml` before opening; it reads the whole opening file
without writing the journal, and it fails while any `REPLACE` value remains, naming the
fields.

The host runs setup from its own shell; no TTY is required. The host runs `work session start --project=<name>` in its own runner once. The owner makes their choices in conversation with the host, which relays them as checked acts; onboarding also keeps the page's **Accept and activate** button. There is no owner terminal and no copy-paste block. The owner never runs a setup or session command. The journal lives in `<project>/.work/<name>/journal.db`.

```sh
cd <the project directory>
work
```

The opening records the owner as the name-less `Human`; the project does not store the
owner's name, so there is no Git user name to match.

Write every `summary` in Pyramid order: `lead` is one sentence with the main point, then
`points` is a non-empty list of supporting sentences. Never open a summary by repeating the
item's own name; start with what the thing does. A `summary` is for the owner; a `brief` is the
staff instruction on a task, stage, direction, standard, rule or artifact. A relation has a
`summary` for the owner and `handsOver` and `expectsBack` as its staff text (two `Brief` values),
never shown to the owner where the summary exists. A role keeps its `summary`, `introduction`
and `duties`; its `introduction` and `duties` are the staff instruction. A role also carries
its `icon`: an http or https URL the host finds. The owner sees the icon, or a plain
placeholder when the URL is unreachable. The host changes it through the normal role proposal
flow.

The opening file has `owner`, `roles`, `staff` (the initial AI staff assigned to the host), and
`subscription`. `roles` is `{ host, pipeline, work }`: one Host role record, one Pipeline role
record, and a list of Work role records under `work`. A Role is `{ key, name, icon,
responsibility }` and carries no `_tag`; its place under `host`, `pipeline`, or `work` names its
kind. Use the checked records. Opening needs only the host and pipeline roles; a work role that
the assessment shows is added later as a Role proposal. A later staffing proposal assigns that
work role to AI staff; staffing admits no person. A task names a stage for its worker role, and
the sender chooses its `reviewer` role (any role, including its own for self-review), served by
AI staff. The owner reviews guidance proposals, not Task results. There is no identity, login,
or invite for anyone else, ever.
This complete example needs only the CLI values replaced:

```yaml
# schema: Opening
owner: { _tag: Human }
roles:
  host:
    key: role:host
    name: Host
    icon: https://example.com/icons/host.svg
    responsibility:
      number: 1
      acceptedIn: 1
      value:
        summary:
          lead: Sends scoped work to the role a direction names.
          points:
            - Keeps each task tied to one accepted direction.
            - Relays the owner’s acts to the journal.
        introduction: Read the project and establish the scope.
        duties: [Send a task with one role drawn from an accepted direction.]
  pipeline:
    key: role:pipeline
    name: Pipeline
    icon: https://example.com/icons/pipeline.svg
    responsibility:
      number: 1
      acceptedIn: 1
      value:
        summary:
          lead: Finds the cause when work is raised and drafts the fix.
          points:
            - Assesses raised results from their recorded evidence.
            - Sends a missing change through proposal review.
        introduction: Read the raised result and its evidence.
        duties: [Record the cause of a raised finding.]
  work:
    - key: role:builder
      name: Builder
      icon: https://example.com/icons/builder.svg
      responsibility:
        number: 1
        acceptedIn: 1
        value:
          summary:
            lead: Turns an accepted direction into its declared deliverable.
            points:
              - Builds the assigned artifact against the direction.
              - Reports the files and evidence its result rests on.
          introduction: Read the brief and the accepted direction.
          duties: [Build the assigned deliverable against its artifacts.]
    # A work role for confirmation work. It is staffed below; a task names the Confirm stage and
    # may choose role:reviewer as its reviewer.
    - key: role:reviewer
      name: Reviewer
      icon: https://example.com/icons/reviewer.svg
      responsibility:
        number: 1
        acceptedIn: 1
        value:
          summary:
            lead: Checks a deliverable against the pinned criteria.
            points:
              - Confirms the result before it is published.
              - Reports each check with the evidence it rests on.
          introduction: Read the deliverable and its evidence.
          duties: [Confirm the deliverable against the pinned criteria.]
staff:
  _tag: Staff
  key: staff:host
  name: Host staff
  roles: [role:host, role:pipeline, role:builder, role:reviewer]
  brief: { _tag: None }
  subagents:
    _tag: Present
    count: 2
    model: claude-haiku-4-5
    roles: [role:host, role:pipeline]
  model: claude-sonnet-4
  launch: "claude --model {model} --session-id {session} {prompt}"
  why: The host runs the project and its reviews.
  subscription: subscription:local
subscription:
  key: subscription:local
  account: local
  plan: Team
  usageWindow: 300
  sessions: { _tag: Unlimited }
  estimate: { _tag: NoEstimate }
```

Put the Host role under `roles.host`, the Pipeline role under `roles.pipeline`, and any work
roles in the `roles.work` list, using the same role shape without `_tag`. A work role may be
listed at opening when it is already known. The initial staff has `_tag: Staff`, `key`, `name`,
its list of assigned `roles` as role keys such as `role:host`, `brief`, `subagents`, `model`,
`launch`, `why`, and `subscription`. `brief` is either `{ _tag: None }` or
`{ _tag: Present, text }`: the custom instruction printed into every session brief of that staff
member, at session start and in child launches; it is `None` when absent. The onboarding Staff
step shows it under **Custom instruction** or **None**. `subagents` is either
`{ _tag: None }` or `{ _tag: Present, count, model, roles }`: `count` is at least 1, and
`subagents.roles` is a subset of the staff's own `roles`. A role listed in `subagents.roles` is
worked by child sessions running `subagents.model`; every other role is worked by the staff
itself. Capacity reads `subagents.count`. A staff member is still one person with one session
and one model; staffing stays per role, one staff member per role, so two workers are two roles.
The staff's `subscription` is a subscription key string such as `subscription:local`. The host
launches the staff session with `work session launch <staff-key>`.

The `launch` template is CLI-specific and runs with `sh -c` in a new tmux pane. `{session}` is
a session UUID; `{model}` and `{prompt}` are shell-quoted. When the template has no
`{prompt}`, the launch appends it as the last argument. Examples:
`claude --model {model} --session-id {session} {prompt}` for Claude Code,
`codex --model {model} {prompt}` for Codex, and
`opencode run --model {model} --session {session} {prompt}` for opencode. Aristoteles does not
guess the CLI. `work guide staffing` has the ready templates.

An `aristoteles.yaml` file is optional. Create it when the project should link the
`aristoteles` skill into a CLI-specific folder:

```yaml
# schema: AristoteleseYaml
models:
  local:
    skills: .claude/skills
```

The host launches each staff session; the launched agent runs `work session ack <session-key>`
itself in its own pane, then collects its own credential. The owner never runs it.

## Adding a work role after the assessment

The assessment shows the work the project needs. When that work does not fit the Host or
Pipeline, propose a Work role as a `Role` value with `change._tag: Added`. The change carries
the role's name, its `icon` (an http or https URL), and the same responsibility fields as a
role edit:

```yaml
# schema: ProposalValue
_tag: Role
change:
  _tag: Added
  name: Builder
  icon: https://example.com/icons/builder.svg
  summary:
    lead: Turns an accepted direction into its declared deliverable.
    points:
      - Builds the assigned artifact against the direction.
      - Reports the files and evidence its result rests on.
  introduction: Read the brief and the accepted direction.
  duties: [Build the assigned deliverable against its artifacts.]
```

A Role proposal (`Added` or `Edited`) carries the built-in rules R1–R3 from `work onboard rules`
(a wide verb and object, no method, and the output it owns). A new role is a Major change: the
page shows the proposal read-only, and the owner decides through the host's relayed `Accept`,
`SendBack`, or `Remove` with their words. The proposal key names the new role key:
`proposal:builder` adds `role:builder`. Accepting it adds one entry to the roles map; it never
changes another role. A role is edited by a `Role` proposal with `change._tag: Edited` and
removed by one with `change._tag: Removed`. Both `Added` and `Edited` changes carry the role's
`icon`; the owner sees that icon on the page, or a plain placeholder when its URL is unreachable.

A role removal is a `Role` proposal with `change._tag: Removed` carrying the active work role
and a `why`. It is always Major and applies folder-wide through that role's shared guidance item.
Host and Pipeline cannot be removed. Work at a removed role may finish or be moved, and its staff
keep serving it until that work ends; no new task, part or review may be sent to it, and a new
Direction cannot name it. A removed role may be added back later by a new `Role` (`Added`)
proposal.

The new role is uncovered until a staffing proposal assigns it to AI staff. No stage may be
worked while its role has no staff, so propose the staffing change after the role is accepted.
A role given in the opening file counts the same way and needs staffing before tasks use it.
A task's worker role comes from its stage, and its reviewer is the role the sender chooses
(any role, including the worker's own for self-review); both are roles served by AI staff. The
owner reviews guidance proposals, not Task results. Pipeline assesses raised work and drafts its
fix; it is not the role of a stage unless a direction names it as a stage's role.

## The page and activation

Run `work session start --project=<name>` in the host runner; the journal lives in
`<project>/.work/<name>/journal.db`. The page is a project dashboard, not a terminal. Share the
printed local page address with the owner.

`work session start --project=<name>` in the pasted AI's own runner (a tmux pane or a T3 Code thread)
reserves that address as the host session and
prints its token; there is no second host launch. The host uses that token for setup. The
owner's one control on the activation panel is **Accept and activate**: it accepts every
waiting onboarding draft and activates in one transaction, starting work with no further owner
step. The owner may instead confirm in conversation: the host relays `Start`, which accepts
every waiting onboarding draft and activates in the same transaction with the owner's words
recorded (work guide relay). A relayed `Start` outside onboarding is refused. The instruction
files the host marks and every artifact the accepted directions declare are approved with the
activation, never reviewed per step. The engine binds the host session already running in that
pane. A task may write only a declared `Write` artifact. The owner never runs a setup or
session command. Staff sessions are launched by the host; each launched agent runs its own
`work session ack` and collects its own credential in its pane.

`work activation resume`, `relaunch`, or `rollback` is a recovery path for the host when
activation needs it.

## Propose the structure

Before drafting a large direction, the host proposes the project's structure to the owner as
options and asks: how many directions the work takes, how the standards are grouped, how the
stages are ordered and related, and which roles work them. Ask with a Question addressed to the
owner and wait for the answer. The owner chooses the structure; the host does not pick one
itself.

## Drafting proposals

A direction declares its `labels` (the label names a task or a Standard may use) and its
artifacts (`name`, `brief`, `access: Read | Write`, `count: One | Many`) beside its stages (each
with a name, `role`, `brief`, and `where`), its required `relations` array, and standards (each
with a `summary` for the owner and a `brief` for the staff). Each relation is `{ name, from, to,
kind, summary, handsOver, expectsBack }`:
`from` and `to` are unique stage names of the same direction, `kind` is `Delegation` or
`Completion`, `summary` is owner-facing Pyramid text, and `handsOver` and `expectsBack` are
staff text (`Brief`). Relations impose no completion count and no relation points from a stage
to itself. The sender chooses each task's `reviewer` role when sending it; it is stored on the
task and never derived from a relation. Write every summary in Pyramid order and never open it
by repeating the item's own name. Only a declared label may appear on a task or scope a Standard, and every
artifact reference must name a declared artifact. Draft and submit the
directions, staffing, and role proposals through the journal.
Use `work status` or `work onboard status` to find the read basis and
`work onboard show <proposal-key>` to inspect a draft. A staffing consultation is a Question
about the staffing proposal at its current basis. Use `work question owner` and address the
proposal as the question's `owner` in YAML. Wait for the owner's answer before submitting the
draft.

```yaml
# schema: QuestionDraft
key: question:staffing-basis
owner: { _tag: Proposal, key: proposal:staffing }
text: Which model should serve the confirmation stage's role?
expects: { _tag: ShortAnswer }
```

Keep authored drafts in a local folder such as `.work/drafts/`. Submit each through
`work onboard submit "$ARISTOTELES_TOKEN" --on=<read> --file=<draft.yaml>`. The file gives the
line, proposal key, move, and input. Open with `move: open` and
`input: { value: ..., previous: { _tag: None } }`. For a new version of an accepted direction,
give `previous: { _tag: Version, version: ... }` with the complete accepted version. Then use
`move: submit` with the exact candidate in `input.value`.

```yaml
# schema: ProposalSubmission
line: Proposal
key: proposal:direction
move: open
input:
  subject: { _tag: Onboarding }
  previous: { _tag: None }
  value:
    _tag: Direction
    name: Deliver the result
    summary:
      lead: The published deliverable is ready for the owner to read and approve.
      points:
        - Every claim cites the source artifact it came from.
        - The confirmation stage checks the result before publication.
    brief: A direction for the deliverable, its artifacts, and its confirmation.
    source: { _tag: Local }
    labels: [item, region, basis]
    artifacts:
      - name: deliverable
        brief: The result the owner reads and approves
        access: Write
        count: One
      - name: source
        brief: The material the deliverable is built from
        access: Read
        count: Many
    stages:
      - name: Build
        role: role:builder
        brief: Build the deliverable from the source.
        where: { _tag: Project }
      - name: Confirm
        role: role:reviewer
        brief: Confirm the deliverable before it is published.
        where: { _tag: Project }
    relations:
      - name: Send the build
        from: Confirm
        to: Build
        kind: Delegation
        summary:
          lead: Confirm hands the build to the builder and expects the deliverable back for a check.
          points:
            - The builder works only the declared deliverable and source artifacts.
            - The result returns to Confirm with the evidence it rests on.
        handsOver: The accepted direction, its labels, and the declared source artifact.
        expectsBack: The deliverable with the files and evidence its result rests on.
      - name: Return the build for confirmation
        from: Build
        to: Confirm
        kind: Completion
        summary:
          lead: Build returns the deliverable to Confirm for its check before publication.
          points:
            - Confirm checks the delivered artifact against the pinned criteria.
            - A pass publishes the result; a break returns it with feedback.
        handsOver: The built deliverable with the files and evidence its result rests on.
        expectsBack: The review outcome and any breaks with their evidence.
      - name: Confirm the deliverable
        from: Confirm
        to: Build
        kind: Completion
        summary:
          lead: Confirm returns the checked deliverable to Build.
          points:
            - Confirm checks the builder's deliverable.
        handsOver: The confirmed deliverable and its review outcome.
        expectsBack: The deliverable after any revision.
    standards:
      - _tag: Standard
        name: Evidence
        summary:
          lead: Each result reports what the check showed and the artifact it came from.
          points:
            - Every observation cites the artifact it read or wrote.
        brief: Report what the check shows, with the artifact it came from.
        scope: { _tag: Everywhere }
        rules:
          - _tag: Rule
            name: Cite the artifact
            brief: Cite the artifact each observation came from.
            verification:
              _tag: Prompt
              question: Does each observation cite its artifact?
              source: { _tag: Quote, file: notes/brief.md, lines: { first: 8, last: 8 }, text: Cite the artifact. }
            examples:
              holds: [{ _tag: MadeUp, text: The result cites the source artifact. }]
              breaks: [{ _tag: MadeUp, text: The result names no artifact. }]
            knownBreaks: []
```

After the draft exists, submit the exact candidate with `move: submit` and
`input: { value: <the same value> }` under the same `line`, `key`, and `move` file shape.

A role edit uses `_tag: Role` with `change._tag: Edited`, the role key, the role's `icon`, and
the responsibility's owner summary, staff introduction, and duties. Write the summary in Pyramid
order and never open it by repeating the role's own name.

```yaml
# schema: ProposalValue
_tag: Role
change:
  _tag: Edited
  role: role:builder
  icon: https://example.com/icons/builder.svg
  summary:
    lead: Turns an accepted direction into its declared deliverable.
    points:
      - Builds the assigned artifact against the direction.
      - Reports the files and evidence its result rests on.
  introduction: Read the brief and the accepted direction.
  duties: [Build the assigned deliverable against its artifacts.]
```

A staffing value uses `_tag: Staffing`, the single subscriptions list, and all staff
assignments; work guide staffing describes what to put in it. A staffing draft's staff records
omit `checks`: for each added or changed staff member's `launch`, `model`, or `subagents`, the
engine runs a trial start, probes the five checks, ends the trial, and stores the passed
`checks` on that staff record in the draft value. A draft is refused if a new or changed staff
member passes none, naming the failed checks. Unchanged staff members keep their stored checks
without a new trial. A direction value is described in work guide task.

When you need the owner's input, ask a Question about the proposal and its current draft. Use
`work question owner` with `owner: { _tag: Proposal, key: ... }` in the input. The draft owns
the Question. During onboarding the page shows the open question read-only; the owner tells the
host their answer,
which the host relays as an `Answer` act (work guide relay). Wait for its answer before
submitting.

An onboarding proposal goes straight to the owner and waits; there is no fresh child. Draft
the direction first, with its roles and staffing alongside it. There is no per-step acceptance:
the owner reviews the drafts and uses **Accept and activate** once on the page, or the host
relays `Start` with their words; either accepts every waiting onboarding draft and activates in
one transaction. The page shows onboarding read-only and offers only **Accept and activate**;
to change anything, tell the host. When the owner asks in conversation for a change to a
draft waiting for them, that request is their send-back: relay `SendBack` with their words (work
guide relay), revise the same proposal, and resubmit it as the next version. To drop a waiting
proposal entirely, relay `Remove` with their reason. Never open a second proposal to replace the
one they asked to change. A changed version returns to the owner the same way.

After activation, every submitted proposal (except Settings) goes to a fresh review. The
reviewer judges the change **Minor** or **Major** using the rule in work guide review: a
Minor change is accepted by that review with no owner step; a Major change waits for the owner
in the pipeline as its change diff only, and the owner decides through the host's relayed
`Accept`, `SendBack`, or `Remove` with their words. Settings remains the owner's own act through
a relayed `Settings`, applied at once. A proposal waiting for the owner on the read-only page
tells the host to decide; the page has no accept, send-back, or remove control.


## Start from the shared guidance store

Check what earlier projects in this folder already accepted before drafting a gap:

```sh
work guidance list
work guidance show Direction/<name>
```

Every project in the folder uses all of the folder's guidance at its latest version.
Onboarding runs once per folder; a later project in the same folder opens straight to Started
on the store's latest versions. An accepted change appends the next version for every
project in the folder.
