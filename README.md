# Aristoteles

Aristoteles coordinates project work between an owner, a host, and assigned staff.
The `work` CLI and the local Project page read the same SQLite journal. The owner
accepts reviewed directions and staffing, approves activation, and opens work. A
bound host sends a leaf task, and its assigned staff and reviewer work from the
same accepted versions.

## Start from your AI CLI

Open the AI CLI you use (Claude Code, Codex, or another) in the project directory,
in a tmux pane, and paste this prompt into it. That session is the host: it gets
Aristoteles, installs its skills in the directory, onboards a new directory with
you, starts the page, and starts or continues a project with you. The page is a
project dashboard; it shows the project state, proposals, questions, activation
and tasks, not a terminal. The host lives in its tmux pane, and you talk with it
there.

```text
Use aristoteles in this folder.
1. Find aristoteles. When `work` is on the PATH, run `work --version` and `work doctor`.
   If not, run: git clone https://github.com/nandanugg/aristoteles.git ~/.aristoteles/code
   Then run `bun install --frozen-lockfile` in that folder (Bun 1.4.3 or later; git, tmux and
   flock are necessary), and either put <the aristoteles folder>/bin on the PATH or link the CLI:
   mkdir -p ~/.local/bin && ln -s ~/.aristoteles/code/bin/work.js ~/.local/bin/work
   When `work` is still not on the PATH, use `bun <the aristoteles folder>/bin/work.js` in its place.
2. Before any work, choose the project's journal and keep the AI shell and the owner pane on the exact
   same absolute path. `$PWD/.work/journal.db` inside the project is the recommended path:
   cd <the project directory>
   export ARISTOTELES_DB="<the project directory>/.work/journal.db"
   `.work/assess` and `.work/drafts` are not isolated by ARISTOTELES_DB. Use a fresh copy of the
   project, or clean those folders, when you trial a project that already has them.
3. Run `work skill install` in this folder. It links the /aristoteles skill in
   `.claude/skills` and `.agents/skills`, out of git. A project-owned
   skill file is kept and reported, not overwritten.
4. Read <the aristoteles folder>/skills/aristoteles/SKILL.md and do what it says: you are the host.
5. Your shell is not the owner's terminal. Fill every REPLACE value in project.yaml first:
   `work onboard check --file=project.yaml` fails while one remains. Then ask the owner to run this
   block in their own tmux pane, with the same absolute project and journal paths:
   cd <the project directory>
   export ARISTOTELES_DB="<the project directory>/.work/journal.db"
   work onboard open --file=project.yaml
   work session launch <staff-key>
   Run `work start --detach` with that same cd and ARISTOTELES_DB: you may run it with the same
   environment, or the owner may run it in that pane. Do not run the open, the launch, or the
   activation commands from your AI shell, and do not wrap them in `script`. On a headless host,
   ask the owner to attach to a tmux pane and run them there.
```

`work skill install` links the /aristoteles skill in `.claude/skills` and
`.agents/skills`, and lists the links in `.git/info/exclude`. When the project
already has its own skill file, the install keeps it and reports it. A link that
still points at another Aristoteles checkout is replaced with this checkout's
skill; a link to some other skill is reported with its target and how to relink.
When you activate the project, Aristoteles adds one marker line to each
`CLAUDE.md` and `AGENTS.md` that your CLIs load, after you approve the list of
files: a session whose first prompt is an Aristoteles launch ignores that file,
and every other session of the directory reads your files as before. Rolling back
the activation restores the files.

This is the prompt to paste in the project you want to run. The host then
follows the guides each onboarding command prints; no separate project-specific
install prompt is needed.

## Open a project

Install Bun 1.4.3 or later, Git, tmux, and `flock`. In the Aristoteles checkout,
run `bun install --frozen-lockfile`. Keep its `bin/` on your PATH (the `bin/work`
shim runs the CLI next to it), or link the CLI:
`ln -s <the aristoteles folder>/bin/work.js ~/.local/bin/work`. The commands
below run from the project directory.

```sh
cd <the project directory>
export ARISTOTELES_DB="<the project directory>/.work/journal.db"
work skill install
work onboard check --file=project.yaml
# In the owner's interactive terminal, with the same cd and export:
work onboard open --file=project.yaml
# The AI shell may run this with the same cd and export, or the owner may run it in that pane:
work start --detach
```

`work --version` prints the package version, the code root, the journal format,
and the Bun version. `work doctor` checks Bun 1.4.3 or later, Git, tmux, `flock`,
the code root, and the journal format. `work stop` stops the detached page for
this project. `work onboard check` reads the opening file and reports the first
failing field; it does not write the journal. It also fails while any `REPLACE`
value remains, naming the fields to fill. The AI shell and the owner’s pane must
use the exact same absolute `ARISTOTELES_DB`; `$PWD/.work/journal.db` inside the
project is the recommended path. Then launch the staff with
`work session launch <staff-key>` from the owner’s pane.

The [drafting guide](guides/onboarding/draft.md) shows the required opening
file and the proposal shapes; `work onboard open` prints it with its output. Use the owner’s interactive terminal for project
opening. The `owner.name` in the file must match the project’s Git user name
(`git config user.name`). A mismatch says which name the file has and which name
the directory uses.

A complete opening file looks like this. Replace the owner name, model, and
launch template with the project’s values.

```yaml
# owner.name must equal `git config user.name` in this directory.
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

The host picks the `launch` template for its CLI; Aristoteles does not guess it.
The template runs with `sh -c` in a new tmux pane. `{session}` is a provider
session UUID; `{model}` and `{prompt}` are shell-quoted. When the template has no
`{prompt}`, the launch appends it as the last argument. Examples:

```yaml
# Claude Code
launch: "claude --model {model} --session-id {session} {prompt}"
# Codex
launch: "codex --model {model} {prompt}"
```

An `aristoteles.yaml` file is optional. Create it when you want `work start` to
link the /aristoteles skill into a folder of your CLI’s choice:

```yaml
models:
  local:
    skills: .claude/skills
```

The /aristoteles skill from `work skill install` is enough without this file.

Open the printed loopback URL to inspect the Project page. The journal lives at
`~/.aristoteles/aristoteles.db` by default. Set `ARISTOTELES_DB` before opening
the project to use a separate file, and keep the CLI, page, and local sessions on
that same journal. `.work/assess` and `.work/drafts` are local project folders,
not journal data: a fresh `ARISTOTELES_DB` does not isolate them.

## Onboard and send work

1. Launch the initial staff with `work session launch <staff-key>` from the
   owner’s terminal. The launched staff acknowledges from its pane with
   `work session ack <session>`. The host submits direction, staffing, and
   responsibility proposals at the current read position. `work status` and
   `work onboard status` show the read basis. A fresh review records facts
   before the owner can accept a proposal.
2. Approve the instruction-file inventory on the page. Activation starts a new
   host pane, not the original host session. That pane runs
   `work session ack <session>` and then `work session collect <session>`, which
   delivers its private credential and its introduction. The owner chooses
   **Start work** once the host session is Live.
3. Send a leaf task with one role and a pinned accepted direction.
   Staff use `work wait` and `work brief` to read the current task, then report
   their result. The engine records command outcomes. A fresh reviewer supplies
   the assigned prompt outcomes and evidence. The task reaches Done, returns with
   feedback, or reaches Raised with a checked reason and evidence.

See `work help` for the command forms, and the [guides](guides/) for onboarding, task and
review inputs, and activation and recovery; each command prints its guides. `work session observe <session>` reports whether the
session ended, is still live, is starting, or is paused. If the launch template
is wrong, `work session launch` says that the pane exited and names the template.
`work doctor` names a missing host tool; `work stop` stops this project’s detached
page.

### Relay an owner act

The bound host may relay the owner’s instruction as an Act. The host records the
owner’s words, its risk assessment, and the exact target:

```sh
work act relay "$ARISTOTELES_TOKEN" --on=<read> --file=act.yaml
work act accept <act-key> --on=<read>
work act decline <act-key> --on=<read> --why=<reason>
work act withdraw <act-key> --on=<read> --why=<reason>
```

`work act relay` applies a reversible target at once as the owner’s act: an
answer to an owner question, a fix send back, a raised brief correction, take as
is, try again, or start work. It asks the owner first for `End`, `Drop`, and a
A relayed `Drop` of a started attempt carries the same `found` observation as a direct
drop: `Finished`, `NotStarted`, or `Partly`, each with its evidence. `Accept` for a fix
proposal, and `End`, are recorded as asked; the owner accepts or declines on the page.
`Split` is the host’s judged target. `Reviewing.sendBack`, `Session.next`, contracts, onboarding
activation, and task review are not relay targets. A stale or infeasible ask is
refused; the host can withdraw a moot ask.

## Verify

Install the local Chromium test browser with `bunx playwright install chromium`.
The process-level rehearsal also uses a local tmux server and the `script` utility
to exercise owner terminals.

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
