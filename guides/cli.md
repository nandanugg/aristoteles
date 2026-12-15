# CLI

Run `work` from the project directory. If it is absent from PATH, run
`bun <aristoteles>/bin/work.js`. Keep the CLI, the page, and every local session on the same
journal. `$ARISTOTELES_TOKEN` is a staff or host credential; the owner's shell has no token.
Every command prints a short guide and points to its topic; `--noguide` silences the footer.

## Find the forms

```sh
work guide                     # the atlas: every topic, one line each
work guide cli                 # this topic
work guide onboarding          # the onboarding folder, all three files
work help                      # every command and its generated input shape
work --version                 # package, code root, journal format, Bun version
```

`work help <command>` prints that command's input type generated from its Schema, including each
field's meaning; use it with the one-line examples here and the complete examples below.

## Host and owner setup

```sh
work doctor
work start --project=<name> --detach
work stop
work hook stopped <run>
work status
work onboard open --file=project.yaml
work onboard check --file=project.yaml
work onboard status
work onboard show "$ARISTOTELES_TOKEN" proposal:direction
work onboard rules
work onboard submit "$ARISTOTELES_TOKEN" --on=<read> --file=proposal.yaml
work onboard accept proposal:direction --on=<read>
work onboard remove proposal:direction --on=<read>
work onboard send-back proposal:direction --on=<read> --why="Clarify the stage."
work activation resume
work activation relaunch
work activation rollback
work project delete <name> [--confirm=<name>]
work session start --project=<name>
work session launch staff:host
work session observe session:<32-hex>
work session end session:<32-hex>
work session ack session:<32-hex>
work session collect session:<32-hex>
work usage --model
work usage session:<32-hex> --tokens=1200
work skill install
```

The owner decides in conversation with the host, which relays their words and the exact move as
an Act; it applies at once (work guide relay). Onboarding keeps the page's **Accept and
activate** button, and the host may relay `Start` instead. After onboarding the page is
read-only and shows the live work — the workflow canvas, guidance pipeline, staff sidebar and
folder projects page; a proposal waiting for the owner shows its change diff. The host's relayed
`Accept`,
`SendBack`, or `Remove` with their words. A send back is their request to revise that same
proposal; never open a second proposal to replace it. Their `Answer`, `Drop`, `AddBudget`,
`TakeAsIs`, `Back`, `TryAgain`, `Settings`, and `Split` choices are relayed the same way.
`work onboard accept`, `remove`, and `send-back`, `work take-as-is`, `work drop`, and
`work add-budget` are the owner-terminal forms of those moves; `work activation` recovers an
activation. The host may run `onboard open`, `check`, `session launch`, and the setup commands
from its own shell. The owner never runs a setup or session command; launched staff agents run
their own `session ack` and `session collect` in their panes.

## The page server

`work start` serves the page in this terminal. `work start --project=<name> --detach` and `work session start`
start it outside the command's process tree: a transient `systemd --user` service when the host
has one, otherwise a detached process. `work doctor` prints `page systemd --user (<unit>)` or
`page plain detached (<reason>)`.

The page keeps one port per project in `.work/project-ui/<digest>.port`. A later start reuses it
while that port is free; when another process holds that port, the start says
`The recorded port N is taken; the page now uses M.` and records the new port. `WORK_PORT`
chooses the port explicitly and wins over the record. `work stop` stops
the service or process, removes the live record, and leaves the port record, so the next start
prints the same address.

## Work

```sh
work ping
work wait "$ARISTOTELES_TOKEN" --on=<read>
work brief "$ARISTOTELES_TOKEN" task:example
work send "$ARISTOTELES_TOKEN" --on=<read> --file=task.yaml
work report "$ARISTOTELES_TOKEN" task:example --on=<read> --file=report.yaml
work track "$ARISTOTELES_TOKEN" task:example --on=<read> --file=operation.yaml
work review "$ARISTOTELES_TOKEN" task:example --on=<read> --file=findings.yaml
work review "$ARISTOTELES_TOKEN" proposal:direction --on=<read> --file=findings.yaml
work split "$ARISTOTELES_TOKEN" task:example --on=<read> --file=split.yaml
work join-parts "$ARISTOTELES_TOKEN" task:example --on=<read> --file=split.yaml
work redistribute "$ARISTOTELES_TOKEN" task:example --on=<read> --file=split.yaml
work send-back "$ARISTOTELES_TOKEN" task:example --on=<read> --file=brief.yaml
work assess "$ARISTOTELES_TOKEN" task:example --on=<read> --file=assessment.yaml
work try-again "$ARISTOTELES_TOKEN" task:example --on=<read>
work add-budget task:example --on=<read> --tokens=5 --minutes=0
work take-as-is task:example --on=<read> --why="The result stands."
work drop task:example --on=<read> --why="The brief is no longer needed."
work drop task:example --on=<read> --file=found.yaml
work stopped "$ARISTOTELES_TOKEN" task:example --on=<read> --file=found.yaml
work question "$ARISTOTELES_TOKEN" owner --on=<read> --file=question.yaml
work question "$ARISTOTELES_TOKEN" staff:host --on=<read> --file=question.yaml
work answer "$ARISTOTELES_TOKEN" task:example/question:catalog --on=<read> --file=answer.yaml
work act relay "$ARISTOTELES_TOKEN" --on=<read> --file=act.yaml
```

While working, a staff session runs `work ping` about every minute as part of its work, not a
shell loop. Ping authenticates the staff session, touches its local liveness record beside the
journal, prints `Pong <session> <at>`, and never writes the journal or changes its read position.
Any staff `work` command also counts as activity; owner commands do not. The owner shell, a
retired credential, and extra ping arguments or flags are refused.

`work wait` for a staff, host or review session is long-running: when no step is due and no
journal change applies, it prints its waiting lines, records its process id in the session’s
liveness record beside the journal, and stays alive until a due step or applicable change
arrives or the session retires. A wait with a due step returns at once. The recorded pid is
cleared on return and on `SIGINT`, `SIGTERM` or `SIGHUP`; it is checked only on the same
machine, and a remote T3 Code thread is judged by its thread. The host’s and owner’s wait warn
when a staff member is quiet (three minutes without activity: check that staff) or gone (the
host wait passed and the pane or thread ended: the staff stops answering). The owner’s wait
returns at once and records no staff pid.

## Input files

Each input is checked YAML. Copy the complete example from the named topic and fill its values.
The `# schema:` comment is for the guide test; it is harmless YAML and may stay.

| File | Command | Complete example |
| --- | --- | --- |
| `project.yaml` | `work onboard open/check` | `work guide onboarding` (Opening) |
| `proposal.yaml` | `work onboard submit` | `work guide onboarding` (Proposal) |
| `task.yaml` | `work send` | `work guide task` (TaskDraftWithPartition) |
| `split.yaml` | `work split/join-parts/redistribute` | `work guide split` (PartitionDraft) |
| `report.yaml` | `work report` | `work guide task` (WorkResult) |
| `operation.yaml` | `work track` | `work guide task` (Operation) |
| `brief.yaml` | `work send-back` | `work guide split` (Correction) |
| `findings.yaml` | `work review` | `work guide review` (TaskReviewFindings; a proposal review carries `{ findings, risk }`) |
| `assessment.yaml` | `work assess` | `work guide raised` (Assessment) |
| `found.yaml` | `work drop/stopped` | `work guide raised` (Found) |
| `question.yaml` | `work question` | `work guide live-work` (Question) |
| `answer.yaml` | `work answer` | `work guide live-work` (Answer) |
| — | `work guidance list` | read the shared guidance items |
| — | `work guidance show <kind>/<name>` | read one item's versions |
| `act.yaml` | `work act relay` | `work guide relay` (RelayedActDraft) |
| `contract.yaml` | `work onboard submit` | `work guide contract` (Contract proposal) |
| `fix.yaml` | `work onboard submit` | `work guide raised` (Fix proposal) |
| `settings.yaml` | `work onboard submit` | `work guide how-it-works` (Settings change) |

A complete task file with a partition and a run:

```yaml
# schema: TaskDraftWithPartition
key: task:billing-fix
name: Fix the billing queue
summary:
  lead: Billing requests keep their order under load.
  points:
    - Concurrent writes no longer reorder queued requests.
    - A serial check proves the fixed queue.
brief: Preserve billing order under load.
stage: Fix
reviewer: role:reviewer
direction:
  kind: Direction
  name: Ship the billing fix
  number: 1
labels:
  - name: repository
    value: billing-service
  - name: ticket
    value: TICKET-4821
  - name: mode
    value: incremental
artifact: { _tag: Named, name: billing-service, instance: main }
run:
  _tag: Run
  basis: { _tag: None }
  budget: { tokens: { _tag: Limited, max: 50000 }, minutes: { _tag: Limited, max: 120 } }
  concurrency: 2
partition:
  why: The result has two independent deliverables.
  reviewFit: The parent reviews both parts together.
  parts:
    - task: task:billing-fix
      name: Fix the billing queue
      summary:
        lead: Billing requests keep their order under load.
        points:
          - Concurrent writes no longer reorder queued requests.
      brief: Preserve billing order under load.
      stage: Fix
      reviewer: role:reviewer
      order: { _tag: Independent }
      why: The fix is one deliverable.
      labels:
        - name: item
          value: queue
      artifact: { _tag: Named, name: billing-service, instance: queue }
    - task: task:billing-check
      name: Check the billing queue
      summary:
        lead: A serial check proves that the fixed queue keeps its order.
        points:
          - The check runs after the fix is reported.
      brief: Prove billing order under load.
      stage: Check
      reviewer: role:reviewer
      order: { _tag: Serial, after: [task:billing-fix], needs: Result }
      why: The check uses the fix.
      labels:
        - name: item
          value: check
      artifact: { _tag: Named, name: billing-service, instance: check }
```

A complete report file:

```yaml
# schema: WorkResult
attempt: 1
answer: Preserved billing order
files:
  - path: src/billing/queue.ts
    image: { _tag: Present, contents: "export const order = 1\n" }
    changed: [{ first: 1, last: 1 }]
found: { _tag: None }
```

A complete fresh-review file:

```yaml
# schema: TaskReviewFindings
outcomes:
  - _tag: Holds
    criterion:
      _tag: Rule
      name: Give the rationale
      brief: State why the change is needed.
      verification: { _tag: Prompt, question: Does the result explain why?, source: { _tag: Quote, file: src/billing/queue.ts, lines: { first: 1, last: 1 }, text: export const order = 1 } }
      examples:
        holds: [{ _tag: MadeUp, text: A shorter queue keeps requests in order. }]
        breaks: [{ _tag: MadeUp, text: The queue changed. }]
      knownBreaks: []
    evidence:
      source: { _tag: Artifact, name: billing-service }
      observed: { _tag: Quote, file: src/billing/queue.ts, lines: { first: 1, last: 1 }, text: export const order = 1 }
notes: []
```

A grouped review wraps one findings set per task:

```yaml
# schema: ReviewSubmission
members:
  - task: task:billing-fix
    findings: { outcomes: [], notes: [] }
  - task: task:billing-check
    findings: { outcomes: [], notes: [] }
```

A complete assessment, finding, question, answer, and correction:

```yaml
# schema: Assessment
missed: Guidance
why: The brief did not state the required evidence.
```

```yaml
# schema: Found
_tag: Partly
evidence:
  - source: { _tag: Artifact, name: billing-service }
    observed: { _tag: Quote, file: src/billing/queue.ts, lines: { first: 1, last: 1 }, text: The first section is written. }
```

```yaml
# schema: QuestionDraft
key: question:catalog
owner: { _tag: Task, key: task:example }
text: Which catalog should the result use?
expects:
  _tag: OneChoice
  options: [Local catalog, Company catalog]
```

```yaml
# schema: Answer
_tag: OneChoice
picked: 0
```

```yaml
# schema: Correction
summary:
  lead: Billing requests keep their order under load.
  points:
    - Concurrent writes no longer reorder queued requests.
    - A serial check proves the fixed queue.
brief: Preserve billing order under load.
why: The brief named the wrong order.
```

## Refusals

A refusal prints `Code · explanation`. The common codes:

| Code | Meaning | What to do |
| --- | --- | --- |
| `Stale` | The read is behind or ahead of the journal. | Run `work wait`; use its read. |
| `WrongMove` | The phase does not allow that move. | Read the brief or proposal; use the owed command. |
| `WrongActor` | This actor does not owe the move. | Use the assigned session, sender, or the host relaying the owner's words. |
| `InvalidInput` | YAML or a flag does not match the checked shape. | Copy the complete example from the topic. |
| `InvalidEvidence` | A result, raise, or review lacks its required evidence. | Report the observation with a quote or command output. |
| `RetiredSession` | The session or review is no longer current. | Wait for the new assignment; do not retry. |
| `NoCapacity` | No free subagent slot. | Wait, end a session, or ask for staffing. |
| `StaffingMinimum` | A required role or assignment is missing. | Read `work guide staffing`. |
| `Unavailable` | The subject cannot take the move now. | Re-read the subject's phase. |

`work guide troubleshooting` expands these with the next step.
