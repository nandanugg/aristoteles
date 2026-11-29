# Aristoteles

Aristoteles coordinates project work between an owner, a host, and assigned staff.
The `work` CLI and the local Project page read the same SQLite journal. The owner
accepts reviewed directions and staffing, approves activation, and opens work. A
bound host sends a leaf task, and its assigned staff and reviewer work from the
same accepted versions.

## Start from your AI CLI

Open the AI CLI you use (Claude Code, Codex, or another) in the project directory,
in a tmux pane, and paste this prompt into it. That session is the host: it gets
Aristoteles, installs its skill in the directory, onboards a new directory with
you, starts the page, and starts or continues a project with you. The page shows
that same terminal, so you talk with the host there or on the page. No step
guesses which CLI you use.

```text
Use aristoteles in this folder.
1. Find aristoteles. When `work` is on the PATH, it is a link to <the aristoteles folder>/bin/work.js.
   If not, run: git clone https://github.com/nandanugg/aristoteles.git ~/.aristoteles/code
   Then run `bun install --frozen-lockfile` in that folder (Bun 1.4.3 or later; git, tmux and
   flock are necessary), and link the CLI (and put ~/.local/bin on the PATH when it is not there):
   mkdir -p ~/.local/bin && ln -s ~/.aristoteles/code/bin/work.js ~/.local/bin/work
   When `work` is still not on the PATH, use `bun <the aristoteles folder>/bin/work.js` in its place.
   Then run `work skill install` in this folder: it links the /aristoteles skill here, out of git.
2. Read <the aristoteles folder>/skills/aristoteles/SKILL.md and do what it says: you are the host.
```

`work skill install` links the skill in `.claude/skills/aristoteles` and
`.agents/skills/aristoteles`, and lists both links in `.git/info/exclude`. When
you activate the project, Aristoteles adds one marker line to each `CLAUDE.md`
and `AGENTS.md` that your CLIs load, after you approve the list of files: a
session whose first prompt is an Aristoteles launch ignores that file, and every
other session of the directory reads your files as before. Rolling back the
activation restores the files.

This is the prompt to paste in the project you want to run — Metis included. The
host then follows the assessment and onboarding skills; no separate
project-specific install prompt is needed.

## Open a project

Install Bun, Git, tmux, and `flock`. In the Aristoteles checkout, run
`bun install --frozen-lockfile` and put its `bin/` on your PATH. The commands
below run from the project directory.

```sh
work skill install
work onboard open --file=project.yaml
work start --detach
```

The [assessment instructions](skills/assess/SKILL.md) show the required opening
file and the proposal shapes. Use the owner’s interactive terminal for project
opening. The owner name in the file must match the project’s Git user name.

Open the printed loopback URL to inspect the Project page. The journal lives at
`~/.aristoteles/aristoteles.db` by default. Set `ARISTOTELES_DB`
before opening the project to use a separate file. Keep the CLI, page, and local
sessions on that same journal.

## Onboard and send work

1. Launch the initial staff with `work session launch <staff-key>`. The launched
   staff acknowledges from its pane. The host
   submits direction, staffing, and responsibility proposals at the current read
   position. A fresh review records facts before the owner can accept a proposal.
2. Approve the instruction-file inventory on the page. The host acknowledges the
   launch from its assigned tmux pane, collects its private credential, and waits
   for the owner to choose **Start work**.
3. Send a leaf task with one role and a pinned accepted direction.
   Staff use `work wait` and `work brief` to read the current task, then report
   their result. The engine records command outcomes. A fresh reviewer supplies
   the assigned prompt outcomes and evidence. The task reaches Done, returns with
   feedback, or reaches Raised with a checked reason and evidence.

See `work help` for the command forms, the [host instructions](skills/aristoteles/SKILL.md)
for activation and recovery, and the [work instructions](skills/work/SKILL.md) for
task and review inputs.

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
