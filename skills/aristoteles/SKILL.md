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
owner can access the project. The owner reviews guidance proposals, never Task results: after
activation a fresh review judges every proposal Minor or Major, a Minor change is accepted by
its review, and a Major change waits for the owner. The page is read-only after onboarding and
says to tell the host; the owner decides in conversation and the host relays their checked act
(`Answer`, `Accept`, `SendBack`, `Remove`, `Start`, `Settings`, `Back`, `TakeAsIs`, `TryAgain`,
`Drop`, `AddBudget`, `Split`), which applies at once. Onboarding keeps the page's **Accept and
activate** button, and the host may relay `Start` for the same acceptance and activation. The
review file for a proposal carries `{ findings, risk }`, where `risk` is `{ _tag: Minor }` or
`{ _tag: Major, why }` under the Major rule in `work guide review`.

The five staff checks are `Started`, `Answered`, `Watched`, `Stopped`, and `Metered`;
`Answered` is a real message round trip. Staff are tested before they enter: a staffing draft
that adds or changes a staff member's `launch`, `model`, or `subagents` runs a trial start,
probes the five checks, ends the trial, and stores the passed `checks` on that staff record in
the draft value; it is refused naming the failed checks if a new or changed staff member passes
none, and unchanged staff keep stored checks without a new trial. The host is the first staff
member and is checked by its own bound session: opening must run from a tmux pane or T3 Code
thread and stores host checks `[Started, Watched]` in the opening record, while `Answered`,
`Stopped`, and `Metered` arrive later from its session `check` events. Status is stored
`checks` unioned with session `check` events. The page shows green **Ready** only when all five
checks pass and yellow **n of 5 checks** otherwise; every accepted or drafted staff member has
at least one check, so there is no red or `0 of 5` state.

Characteristics notes are files under
`.aristoteles/characteristics/<own-model>-to-<other-model>/` for different models only. Read
them before briefing, reviewing, or reporting to that model and update them when something new
is learned. A staff session reads `.aristoteles/characteristics/<own-model>-to-<subagent-model>/`
before briefing its subagents. Never use a same-model folder; the notes are files only, with no
engine store, evidence, or acceptance.
