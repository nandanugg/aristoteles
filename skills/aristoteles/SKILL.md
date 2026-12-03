---
name: aristoteles
description: How to interact with Aristoteles: run the work CLI, read the guide that each command prints, silence the guides with --noguide, and find your next step.
---

# Use Aristoteles

Run `work` from the project directory. If it is absent from PATH, run
`bun <aristoteles>/bin/work.js`. Keep the CLI, the page, and local sessions on the same fresh
journal; set `ARISTOTELES_DB` before opening the project when you need an isolated run.

## Every command prints its guide

`work <command>` prints, with its output, the guide for that command: the onboarding file or
practice files it needs and its CLI reference. Read it before you act. The guides ship with
the CLI and are the only source of the instructions; there is nothing else to install or read.

`work <command> --noguide` prints the output alone, to save tokens when you already know the
guide. Run `work help` for the command forms.

The guides are:

- `onboarding/assess`, `onboarding/draft`, `onboarding/handoff` — assessing a project,
  drafting and opening it, and handing off from an app harness;
- `practices/task`, `practices/split`, `practices/contract`, `practices/guidance`,
  `practices/roles`, `practices/staffing`, `practices/review`, `practices/live-work`,
  `practices/raised` — the work itself;
- `cli/work`, `cli/host` — the command reference, generated from the command definitions and
  inputs.

## Relay the owner’s instruction

When the bound host hears an instruction from the owner in its session, relay it with
`work act relay <token> --on=<read> --file=act.yaml`. A reversible target applies at once as
the owner’s act: an answer to an owner question, a fix send back, a raised brief correction,
take as is, try again, or start work. `End`, `Drop`, and an `Accept` (a task fix, staffing, a
project-wide direction, a responsibility edit, or a new role) are recorded as asked until the
owner accepts or declines on the page. A relayed `Drop` of a started attempt
carries the same `found` observation (`Finished`, `NotStarted`, or `Partly`, with evidence)
as a direct drop. `Split` is the judged target. Do not relay a
session end, a reviewing send back, a contract, onboarding activation, or task review. A stale
ask stays asked; the host may withdraw it with a reason when its words are moot.

## Find your next step

In a staff pane, follow the launch prompt to become Live, then run the wait command printed
with the session's introduction. `work wait <token> [--on=<last-read>]` shows the journal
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
