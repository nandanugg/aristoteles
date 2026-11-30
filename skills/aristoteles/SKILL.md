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

## Find your next step

In a staff pane, follow the launch prompt to become Live, then run the wait command printed
with the session's introduction. `work wait <token> [--on=<last-read>]` shows the journal
changes since your read position and then your next step, with the exact command to run and
`Continue with work wait <token> --on=<read>`. Use that value. Without `--on`, wait starts
from your last act in this session, or repeats the introduction if you have not acted yet.

`work status` prints the project and its read basis. `work session observe <session>` reports
whether the session ended, is live, is starting, or is paused. `work doctor` names a missing
host tool.

An AI shell is not a TTY. Run `work onboard check` and `work start --detach` from it, but ask
the owner to run the open, the launch, and the activation commands in their own terminal.
