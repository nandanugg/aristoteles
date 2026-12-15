---
name: aristoteles
description: Use Aristoteles by starting with `work guide`.
---

# Use Aristoteles

Run `work` from the project folder, or `bun <aristoteles>/bin/work.js` if it is not on PATH.
The host runs `work session start` in its pane; the owner never runs a setup or session command.

Start with `work guide`, then `work guide <topic>` for the topic you need. The guides are the
contract. Do not read Aristoteles' source or another project's files; if a guide does not answer
a question, tell the owner what is missing. The owner never runs a setup or session command;
launched staff run their own ack and collect. `--noguide` silences the per-command guides.

Work is a deliverable produced against declared artifacts, not one app's documents. A direction
declares its `labels` and artifacts, the stages, the relations between those stages, and the
standards; a task names one stage of its direction version, its `labels`, and its explicit
`artifact` (`None` or `Named { name, instance }`), with its optional root `run` settings; its
role is that stage's role, the sender chooses its stored `reviewer` role (any role, including
its own for self-review), and evidence is `{ source, observed }` citing that artifact. Only the one
owner can access the project. The owner reviews guidance proposals, never Task results.

The five staff checks are recorded per staff member: `Started`, `Answered`, `Watched`,
`Stopped`, and `Metered`. `Answered` is a real message round trip; the host is the first staff
member. The page shows green **Ready** only when all five checks pass and yellow **n of 5
checks** otherwise, with no red or 0 state.

Characteristics notes are files under
`.aristoteles/characteristics/<own-model>-to-<other-model>/` for different models only. Read
them before briefing, reviewing, or reporting to that model and update them when something new
is learned. A staff session reads `.aristoteles/characteristics/<own-model>-to-<subagent-model>/`
before briefing its subagents. Never use a same-model folder; the notes are files only, with no
engine store, evidence, or acceptance.
