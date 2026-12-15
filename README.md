# Aristoteles

Aristoteles coordinates project work between an owner, a host, and assigned staff. The work is a
deliverable produced against declared artifacts: a document region, a data set, a deployment, a
ticket over several repositories. The `work` CLI and the local Project page read the same SQLite
journal. The owner accepts onboarding directions, roles and staffing with one **Accept and
activate** (or a host-relayed `Start`), which approves the instruction files and artifacts
implicitly; onboarding runs once per folder, and a later project opens Started on the folder’s
latest guidance. After activation a fresh review judges every submitted proposal Minor or Major:
a Minor change is accepted by its review, and a Major change waits for the owner. The owner
decides in conversation with the host, which relays their words and checked move as an Act that
applies at once. The page is read-only after onboarding, showing the live workflow, pipeline
and staff sidebar and telling the host what to decide. Activation starts work. A bound host sends a leaf task; the role of
the task's stage works it, and the sender chooses the reviewer role stored on the task (any
role, including its own for self-review), both from the same accepted versions.

Only the one owner can access the project. There is no identity, login, or invite for anyone
else. The owner reviews guidance proposals, never Task results.

## Start from your AI CLI

Open the AI CLI you use (Claude Code, Codex, or another) in the project directory and
paste this prompt into it. That session is the host: it installs Aristoteles, opens the
project with its own staff card and the default Host and Pipeline roles, starts the page,
and keeps the project moving. The host may run in a tmux pane or, on the VPS, in a T3 Code
thread: `work session start` binds whichever runner it runs in. The owner's first page is
Onboarding on the Directions step. Onboarding has one **Accept and activate** button; elsewhere
the page is read-only and tells the host. The owner tells the host what to change or decide, the
host relays the checked Act with their words, and the host needs no owner terminal and no
copy-paste blocks.

```text
Use aristoteles in this folder.
If `work` is not installed: git clone https://github.com/nandanugg/aristoteles.git
~/.aristoteles/code and run ~/.aristoteles/code/install.sh
Then run `work guide`, read the topic you need, and run `work session start` in this pane or T3 Code thread. You are the host; the owner never runs a setup or session command.
```

Start with `work guide`: the atlas names every topic, and `work guide <topic>` prints it
exactly as written. The guides are the contract. Do not read Aristoteles' source or another
project's files to guess an input shape; if a guide does not answer a question, tell the owner
what is missing.

With no command, `work` prints the next step for this folder: it links the /aristoteles
skill when it is missing, opens a fresh project and starts the page when no project exists,
shows the onboarding step, or says `work wait` on an active project. Every command prints a
short guide and points
to its topic; `--noguide` silences it. The topics ship with the CLI under `guides/`; start with
`work guide`.

`work skill install` links the /aristoteles skill in `.claude/skills` and
`.agents/skills`, and lists the links in `.git/info/exclude`. When the project
already has its own skill file, the install keeps it and reports it. A link that
still points at another Aristoteles checkout is replaced with this checkout's
skill; a link to some other skill is reported with where it points and how to relink.
When you activate the project, Aristoteles adds one marker line to each
`CLAUDE.md` and `AGENTS.md` that your CLIs load; **Accept and activate** approves those files
implicitly: a session whose first prompt is an Aristoteles launch ignores that file,
and every other session of the directory reads your files as before. Rolling back
the activation restores the files.

This is the prompt to paste in the project you want to run. The host then
follows the guides each onboarding command prints; no separate project-specific
install prompt is needed.

## Open a project

Install Bun 1.4.3 or later, Git, and tmux. From the Aristoteles checkout run
`./install.sh`; it installs dependencies, links `work`, and runs `work doctor`.
The host may also keep `bin/` on your PATH. All commands run from the project
directory.

```sh
cd <the project directory>
work
```

Plain `work` prints the next step for this folder. Before a project exists it
opens the project with the host's own staff card and the default Host and
Pipeline roles, starts the page, and points the owner to the Onboarding Directions step;
during onboarding it prints the current step; on an active project it points to
`work wait`. `work start` starts the page directly, and `work stop` stops it. The
host runs every setup command itself; the owner decides in conversation with the host,
which relays their checked acts, with no owner terminal and no copy-paste blocks. Onboarding
also keeps the page's **Accept and activate** button; after onboarding the page is read-only.

`work onboard check --file=project.yaml` is optional: it reads an opening file
and reports the first failing field without writing the journal. A host that
wants other roles or staff values may still open the project with `work onboard
open --file=project.yaml`; otherwise plain `work` or `work session start` opens
it with the defaults. `work start` also works from an empty project and opens
the page on the setup steps. `work --version` prints the package version, code
root, journal format, and Bun version. `work doctor` checks Bun 1.4.3 or later,
Git, tmux, the code root, the journal format, and whether the page starts as a
`systemd --user` service or a detached process.

`work guide onboarding` shows the opening file and the proposal shapes;
`work onboard open` prints its short guide with its output. The host opens the
project from its own shell; during onboarding the owner accepts on the page or through a
host-relayed `Start`. The opening records the owner as the name-less `Human`, so no Git
user name is read or compared.

A complete opening file looks like this. Replace the model and launch template
with the project’s values.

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
staff:
  _tag: Staff
  key: staff:host
  name: Host staff
  roles: [role:host, role:pipeline, role:builder]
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

`roles` is `{ host, pipeline, work }`: one role record each for the host and pipeline, and a
list of work roles. A role is `{ key, name, icon, responsibility }` with no `_tag`. Each role
carries a required `icon`, an http or https URL; the page shows it, or a plain placeholder when
the URL is unreachable. A staff's `subagents` is `None` or `Present { count, model, roles }`,
where `roles` is a subset of the staff's own roles; roles in `subagents.roles` are worked by
children on `subagents.model` up to `count`, and other roles by the staff itself. The staff's
`subscription` is a subscription key string; the page and CLI show a subscription as
`<plan> · <account>`. Staffing stays per role: one staff member per role, so two workers are
two roles.

The host picks the `launch` template for its CLI; Aristoteles does not guess it.
The template runs with `sh -c` in a new tmux pane. `{session}` is a session
UUID; `{model}` and `{prompt}` are shell-quoted. When the template has no
`{prompt}`, the launch appends it as the last argument. Examples:

```yaml
# schema: LaunchTemplate
# Claude Code
launch: "claude --model {model} --session-id {session} {prompt}"
```

```yaml
# schema: LaunchTemplate
# Codex
launch: "codex --model {model} {prompt}"
```

An `aristoteles.yaml` file is optional. Create it when you want `work start` to
link the /aristoteles skill into a folder of your CLI’s choice:

```yaml
# schema: AristoteleseYaml
models:
  local:
    skills: .claude/skills
```

The /aristoteles skill from `work skill install` is enough without this file.

Open the printed loopback URL to inspect the Project page. Each project keeps its
journal in `<project>/.work/<name>/journal.db`; name it with `--project=<name>` or
start from a session bound to it. `.work/<name>/assess` and `.work/<name>/drafts`
are that project's local folders, not journal data. Several projects in one folder
each have their own journal, page unit, port and folders.

## Onboard and send work

1. Launch the initial staff with `work session launch <staff-key>` from the
   host shell. A project runs all its sessions on one runner: tmux panes, or T3 Code
   threads on the VPS. A T3 Code thread gets its credential in a private launch file
   named by its first prompt; a tmux pane acknowledges and collects with `work session
   ack` and `work session collect`. The owner runs no setup or session command. The host
   submits direction, staffing, and responsibility proposals at the current read
   position. A direction declares its `labels` and artifacts, its stages, its required
   `relations` between stages, and its standards. `work status` and `work onboard status` show
   the read basis. After activation a fresh review records findings and a Minor or Major
   change-size judgement for each submitted proposal: a Minor change is accepted by its review,
   and a Major change waits for the owner, who decides through the host's relayed `Accept`,
   `SendBack`, or `Remove` with their words. The pipeline shows a waiting proposal's change
   diff only, with no decision controls.
2. Choose **Accept and activate** on the page, or tell the host to relay `Start`: one acceptance
   accepts every waiting onboarding draft and activates, approving the instruction files and
   artifacts implicitly. Onboarding runs once per folder; a later project opens straight to
   `Started` on the folder’s latest guidance without onboarding. The pasted AI runs `work` in
   its own pane or T3 Code thread; that runner is the bound host session and activation binds
   it. There is no second host launch. The owner never runs a setup or session command.
   Activation starts work with no further owner step.
3. Send a leaf task naming one `stage` of a pinned accepted direction; the stage's role works
   it, and the sender chooses its `reviewer` role (any role, including self-review). A task
   carries its `labels`, its explicit `artifact`, and its `run` (`None` or
   `Run { basis, budget, concurrency }`); a part states its reviewer and artifact and has no
   `run`. Staff
   use `work wait` and `work brief` to read the current task, then report their result
   against the task's artifact. The engine records command outcomes.
   A fresh reviewer supplies the assigned prompt outcomes and evidence. The task
   reaches Done, returns with feedback, or reaches Raised with a checked reason
   and evidence.

Long work records each operation with `work track`: a handle moves from
`NotStarted` to `Running` to `Succeeded` or `Failed`, and a retry names the
`previous` operation it replaces.

```yaml
# schema: Operation
kind: publish
handle: publish-1
status: { _tag: Running }
previous: { _tag: None }
```

A root task's `run` may carry a `budget` in `tokens` and `minutes` and a `concurrency` limit.
A recurring run names its `basis` run in `run.basis` (`Previous { task }`) and carries unchanged
items instead of regenerating them; `mode` is an ordinary label when a direction uses it.

See `work guide` for the topics, `work guide cli` for every command form and example, and
`work help <command>` for its generated input type; each command prints a short guide and
points to its topic. `work session observe <session>` reports whether the
session ended, is still live, is starting, or is paused. If the launch template
is wrong, `work session launch` says that the pane exited and names the template.
`work doctor` names a missing host tool; `work stop` stops this project’s page
service or detached page.

### Relay an owner act

The bound host may relay the owner’s instruction as an Act. The host records the
owner’s words and the exact move; the move applies at once, in the same append
as the Act:

```sh
work act relay "$ARISTOTELES_TOKEN" --on=<read> --file=act.yaml
```

The moves are the owner's checked decisions: `Answer` to an owner question,
`Accept`, `SendBack`, or `Remove` for a proposal waiting for the owner, `Start`
for onboarding activation, `Settings` after activation, `Back` for a raised
brief correction, `TakeAsIs`, `TryAgain`, `Drop`, `AddBudget`, and `Split`.
`Start` applies only during onboarding; it accepts every waiting onboarding
draft and activates in the same transaction with the owner's words recorded.
`Remove { proposal, why }` ends a waiting proposal as `Removed` with their reason.
`AddBudget` extends a run's budget with the same `Budget` value the task's
`addBudget` move takes. A relayed `Drop` of a started attempt carries the same
`found` observation as a direct drop: `Finished`, `NotStarted`, or `Partly`,
each with its evidence; on a working task it asks the staff to stop first.
`Reviewing.sendBack`, `Session.next`, contract acceptance, and task review are
not relay moves. There is no asked or declined act. The page is read-only after
onboarding and shows the live work with "tell the host" wording; the owner decides
in conversation and the host relays the move.

## Verify

Install the local Chromium test browser with `bunx playwright install chromium`.
The process-level rehearsal also uses a local tmux server; the owner's choices
are made in conversation with the host (and onboarding's one button on the page),
with no owner terminal.

```sh
bun run typecheck
bun run test
bun run spec:check
bun run spec:tlc
bun run spec:conformance
```

The [implementation design](DESIGN.md) describes the journal and its adapters.
The [model registry](core/model/README.md) describes the simulator, TLC, and
conformance runs.
