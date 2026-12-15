# Introduction

Aristoteles coordinates project work between an owner, a host, and assigned staff. The work is a
deliverable produced against declared artifacts: a document region, a data set, a deployment, a
ticket over several repositories. The `work` CLI and the local Project page read one SQLite
journal. The page is the project dashboard; the CLI is how the host and staff act.

Only the one owner can access the project. There is no identity, login, or invite for anyone
else. The owner reviews guidance proposals, never Task results; every task names a stage and
the sender chooses its reviewer role (any role, including its own for self-review), served by
AI staff.

The Project page shows the project read-only: onboarding has the one **Accept and activate**
button, and after onboarding the page shows the live work — the workflow canvas, guidance
pipeline and staff sidebar, and the folder projects page. The owner makes their decisions in
conversation with the host, which relays each one as a checked Act that applies at once.

## The roles

- **Owner** — the person whose project this is. The owner decides proposals (accepting a
  Minor proposal is automatic on its fresh review; a Major proposal waits for them), arranges
  staffing, accepts and activates onboarding once per folder (on the page or through a relayed
  `Start`), and decides every other owner step through the host's relayed acts. They never run
  a setup or session command.
- **Host** — the AI session bound to the project. The host assesses the project, drafts and
  opens it, launches staff sessions, sends tasks, relays the owner's acts with their words, and
  opens fresh review children when the queue owes one.
- **Pipeline** — the role that assesses raised work and drafts the fix for a raised finding.
  It can be served by the host staff or by its own staff.
- **Staff** — one person with one session and one model, serving one or more roles. Roles in
  its `subagents.roles` are worked by children running `subagents.model`, bounded by
  `subagents.count`; its other roles are worked by the staff itself. A staff session starts
  attempts, tracks operations, reports results and raises, asks and answers questions, and
  reviews when assigned.
- **Fresh review** — a child session, opened by the host or the reviewer staff, that reads the
  exact draft or task and records checked outcomes and findings. A fresh proposal review also
  judges the change Minor or Major; a Minor proposal is accepted by that review and a Major one
  waits for the owner. It never changes the artifact.

## Three shapes of work

The same records describe every deliverable; the Direction's labels, artifacts, stages, and
relations and its standards carry what differs.

- **Shape A, a document region.** A Direction declares a region it writes and a brief it reads.
  A build stage writes the region, a confirm stage and Completion relation describe the
  confirmation hand-off, the sender names the reviewer, and a publish operation tracks the
  release.
- **Shape B, a recurring fan-out refresh.** A root run's `run` names its `basis` and carries a
  `budget` in `tokens` and `minutes` and a `concurrency`. A change-set stage compares changed and
  unchanged items, generated parts carry item `labels`, and unchanged items are carried from the
  basis run's Done collection. `concurrency` decides how many parts run at once.
- **Shape C, a live-runtime ticket.** A ticket names a multi-repo artifact set it reads and
  writes. `work track` records each operation from `NotStarted` to `Running` to `Succeeded` or
  `Failed`, and a retry names the `previous` operation it replaces.

## A project end to end

1. **Assess.** The host reads the project's instructions, examples, outputs, and relevant
   history. It names the deliverable the project needs, the artifacts it reads and writes, the
   evidence for the work, and the app-harness changes the owner must make.
2. **Open and draft.** The host writes the opening file with the owner, the Host and Pipeline
   roles, the initial staff, and the subscription. It opens the project, then drafts the
   Direction, Staffing, Responsibility, Role, Settings, and (when needed) Contract proposals.
   The page shows the drafts read-only; the owner answers Questions and asks for draft changes
   in conversation, and the host relays each checked act with their words.
3. **Owner review and acceptance.** Onboarding runs once per folder. During onboarding the
   drafts wait for the owner behind one acceptance; a change they ask for is their send back,
   and the host relays it (`SendBack`) and revises the same proposal. There is no per-step
   acceptance: **Accept and activate** on the page, or a host-relayed `Start` that records their
   words, accepts every waiting onboarding draft and activates in one transaction, approving
   the instruction files and every artifact the accepted directions declare implicitly. A
   later project in the same folder opens straight to Started on the folder's latest shared
   guidance. After activation, every submitted proposal except Settings gets a fresh review
   that records one outcome per built-in criterion and any finding, plus a Minor or Major
   change-size judgement. A Minor proposal is accepted by that review; a Major proposal waits
   for the owner and the pipeline shows its change diff only. The owner decides a waiting proposal in
   conversation with the host, which relays `Accept`, `SendBack`, or `Remove` with their words.
   Settings is the owner's own act through a relayed `Settings` and applies at once.
4. **Activate.** The pasted AI runs `work session start` in its own runner (a tmux pane or a T3 Code thread); that address becomes the host session.
   The page's **Accept and activate** button or the host's relayed `Start` activates the
   project, and the engine binds that same session, starting work with no further owner step.
   The owner never runs a setup or session command.
5. **Send work.** The host or sender sends a task with an owner summary and a staff brief: one
   `stage` of one accepted direction version (the stage's role works it), the `reviewer` role
   the sender chooses (any role, including self), the `labels` that place it, the `artifact` it
   names, and its `run` settings when it is a root run. A larger result is split by meaning and
   deliverable into parts.
6. **Attempt and review.** The assignee begins, does the work, and reports the result with the
   files and findings it observed against each artifact. ReadyToReview runs the pinned Command
   rules. A fresh reviewer records the prompt outcomes and any findings. The task reaches Done,
   returns with feedback, or is raised with a checked cause and evidence.
7. **Keep the line moving.** A return goes back to its stage's role for another attempt. A raise goes
   to the pipeline for assessment, a fix, a retry, take-as-is, or a drop. A split parent
   collects its parts; dependent parts start under an accepted contract. A recurring run keeps
   its run basis, carries unchanged items, and respects its budget. Every owner decision after
   onboarding — answers, drops, added budget, take as is, proposal decisions, settings, and
   splits — goes through the host as a relayed act; the read-only page shows the live work.
   Staff usage stays visible to the owner and staff.

## Start with the guides

Run:

```sh
work guide
```

The atlas names every topic and one line on what it holds. Run `work guide <topic>` for the
full topic, exactly as written. The topics are the contract: use them to find every command,
input shape, role, and refusal. Do not read Aristoteles' source or another project's files to
guess an input shape. If a guide does not answer a question, tell the owner what is missing
instead of inventing a shape.

Every command also prints a short guide with its output, and points to the topic it needs.
`--noguide` silences that footer when you already know it. `work help` prints the command list.
