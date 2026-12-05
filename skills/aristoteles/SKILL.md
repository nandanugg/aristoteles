---
name: aristoteles
description: How to interact with Aristoteles: start with `work guide`, read the topic that answers the question, run the work CLI, silence the per-command guide with --noguide, and find your next step.
---

# Use Aristoteles

Run `work` from the project directory. If it is absent from PATH, run
`bun <aristoteles>/bin/work.js`. Keep the CLI, the page, and local sessions on the same fresh
journal; set `ARISTOTELES_DB` before opening the project when you need an isolated run.

## Start with `work guide`

Run `work guide` first. It prints the atlas: every topic and one line on what it holds. Run
`work guide <topic>` for the topic exactly as written. The guides are the contract: they name
the commands, the input files, the complete YAML examples, the roles, and the refusals. Do not
read Aristoteles' source or another project's files to guess an input shape. If a guide does
not answer a question, tell the owner what is missing.

`work <command>` prints a short guide for that command and points to the topic it needs.
`work <command> --noguide` prints the output alone, to save tokens when you already know it.
`work help` prints the command forms.

The topics are:

- `introduction` — what Aristoteles is, the roles, and the project flow end to end;
- `how-it-works` — the journal and read positions, lines and moves, duties, proposals and fresh
  review, the review queue and groups, tasks and attempts, unsettled work, returns, splits and
  contracts, settings, relays, usage;
- `onboarding` — assess, draft and open, review proposals, activate, and hand off;
- `staffing` — roles, models, subscriptions, and ready launch templates for Claude Code, Codex
  and opencode;
- `task`, `split`, `contract`, `review`, `raised`, `live-work`, `roles`, `relay` — the work
  itself;
- `cli` — every command, its input file, a complete example, and its refusals;
- `troubleshooting` — common refusals and what to do.

## Relay the owner’s instruction

Read `work guide relay`. When the bound host hears an instruction from the owner in its
session, relay it with `work act relay <token> --on=<read> --file=act.yaml`. A direct target
applies at once as the owner’s act: an answer to an owner question, a fix send back, a raised
brief correction, take as is, try again, or start work. `End`, `Drop`, and an `Accept` (a task
fix, staffing, a project-wide direction, a responsibility edit, or a new role) are recorded as
asked until the owner accepts or declines on the page. A relayed `Drop` of a started attempt
carries the same `found` observation (`Finished`, `NotStarted`, or `Partly`, with evidence) as a
direct drop. `Split` is the judged target. Do not relay a session end, a reviewing send back, a
contract, onboarding activation, or task review. A stale ask stays asked; the host may withdraw
it with a reason when its words are moot.

## Find your next step

In a staff pane, follow the launch prompt to become Live, then run the wait command printed
with the session's introduction. The wait step names the topic to read; `work guide live-work`
has the full loop. `work wait <token> [--on=<last-read>]` shows the journal
changes since your read position and then your next step, with the exact command to run and
`Continue with work wait <token> --on=<read>`. Use that value. Without `--on`, wait starts
from your last act in this session, or repeats the introduction if you have not acted yet.

`work status` prints the project and its read basis. `work session observe <session>` reports
whether the session ended, is live, is starting, or is paused. `work usage --model` prints the
recorded per-model usage and its estimate and is read-only. A manual total is
`work usage <session> --tokens=N` from the owner's terminal, for a paused or ended session; it
corrects that session's own observation and never ends or stops the session. `work doctor`
names a missing host tool.

The host runs opening, page start, and staff launch from its own shell; no TTY is required.
The owner's choices — proposals, staffing, and activation — stay on the page.
