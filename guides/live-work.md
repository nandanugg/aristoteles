# Live work

## One journal, one read basis

Run `work` from the project directory. Each project's journal lives in
`.work/<name>/journal.db`; `--project=<name>` names it when the folder holds several, and a
bound session names it implicitly. `.work/<name>/assess` and `.work/<name>/drafts` are that
project's folders, not journal data.

The owner never runs a setup or session command. The host runs `work` in its own runner — a
tmux pane or a T3 Code thread — to bind itself; launched staff agents run their runner's
start (a pane's `session ack` and `collect`, or a thread's private launch file). `work wait <token>`
shows the journal changes since your read position, then your next step. For a staff, host or
review session it is long-running: while nothing is due and no change applies, it prints its
waiting lines, records its pid in the session's liveness record beside the journal, and returns
when a due step or applicable change arrives or the session retires. A wait with a due step
returns at once. It clears the recorded pid on return and on signals; the pid is checked only on
the same machine, while a remote T3 Code thread is judged by its thread. The host's and owner's
wait warn when a staff member is quiet (three minutes without activity: check that staff) or
gone (the host wait passed and the pane or thread ended: the staff stops answering). The
owner's wait returns at once and records no staff pid.
Use your private credential and the latest printed read position. Without `--on`, wait derives
the starting point from your last act in this session, or repeats the introduction if you have
not acted yet. Every wait prints `Continue with work wait <token> --on=<read>`: use that exact
value. If an act is stale, run wait again before retrying. A refusal for a retired session or
review calls for a new assignment, not a retry.

`work status` prints the project and its read basis. `work session observe <session>` reports
whether the session ended, is still live, is starting, or is paused. `work usage --model` prints
the recorded per-model usage and its estimate and is read-only. A manual total is
`work usage <session> --tokens=N` from the owner's terminal, for a paused or ended session; it
corrects that session's own observation and never ends or stops the session. `work doctor`
names a missing host tool, reports the resolved `t3` binary, its version and whether the
pinned thread commands answer, and says whether the page starts as a `systemd --user` service
or a plain detached process. A session's usage comes from the store of the CLI or runner that
ran it: a tmux session from the launched CLI's store, a T3 Code thread from
`~/.t3/userdata/statev2.sqlite` and that thread's native Claude transcript or Codex rollout.

## Staff heartbeat

While working, a staff session runs `work ping` about every minute as part of its work, not a
shell loop. Ping authenticates the staff session with its credential, touches that session's
local liveness record beside the journal, prints `Pong <session> <at>`, and never writes the
journal or changes its read position. Any staff `work` command also counts as activity; owner
commands do not. The owner shell, an unknown or retired credential, and extra arguments or
flags are refused. If the liveness record cannot be written, `work ping` is refused as
`Unavailable`; for any other staff command the heartbeat is best effort and never refuses the
act. An idle long-running `work wait` records its process id in the same local record and clears
it when it returns or receives a signal.

## A ticket over an artifact set

A live ticket is the common runtime shape (Shape C): one deliverable worked across a multi-repo
artifact set. The Direction declares each artifact with `access: Read | Write` and `count: One |
Many`, and the task's `artifact` names the one it works on. Activation approves every declared
artifact, and no task reaches outside that set.

The attempt tracks each long-running effect as an `Operation`. `work track` records one status
change per event: `NotStarted`, then `Running`, then `Succeeded` or `Failed` with evidence. A
retry is a new operation whose `previous` names the failed one, so a failure is never silently
replaced by a fresh handle.

```yaml
# schema: Operation
kind: deploy
handle: deploy-4821
status: { _tag: Running }
previous: { _tag: None }
```

A failed operation kept on the record, with the evidence that failed and the artifact it observed:

```yaml
# schema: Operation
kind: deploy
handle: deploy-4822
status:
  _tag: Failed
  evidence:
    - source: { _tag: Artifact, name: billing-service }
      observed: { _tag: CommandOutput, command: { _tag: Command, text: "bun run deploy" }, exit: 1, stdout: "", stderr: "the deploy was refused" }
previous: { _tag: Present, handle: deploy-4821 }
```

## Job handles

A command or process may outlive the session that started it. The app records a handle for it
(a job id, a worktree, a captured run) and shows that handle to the next attempt. The handle
is optional input: it helps you find what the previous attempt left, and it never decides
whether work is finished or unsettled.

## Reconciling unsettled work

An attempt is UNSETTLED when it began — the journal has its start — and no result follows it.
The journal decides this, never a marker an agent sets. Settling it is the first duty of the
next attempt: observe what the earlier attempt left, then report it.

- Already done: that observation is the result. Do not redo the work; report what stands.
- Not done: there is nothing to keep; do the work.
- Partly done: report what stands first, then finish the rest.

A result or raise after an earlier started attempt carries the finding and what was looked
at: `found: Finished | NotStarted | Partly` with observation evidence. Even `NotStarted`
names the file or command output that showed nothing happened. Dropping a started task
carries the same finding in the drop input, including a task in ReadyToReview, Reviewing or
Raised;
the drop settles the attempt on it, so a `Serial` part with `needs: Finished` proceeds on
that fact. A result, raise or started drop that reports no finding, or a finding with no
observation evidence, is refused.

An attempt's operations follow the same rule. A publish, PR, deploy, or checker run is
reported with `work track`; if the attempt dies with an operation `Running`, the record keeps
it and the next attempt's `found` must state what happened. A retried operation is a new
operation whose `previous` names the failed one, so a failure is never silently replaced by a
fresh handle. `work track` is one status change per event: NotStarted, Running, then Succeeded
or Failed with evidence.

The same rule covers a restart after a crash, a `try-again`, a re-split or a correction. A
correction replaces both the owner-facing Pyramid `summary` and the staff `brief` (staff read
the brief; the owner reads the summary), and its brief says the work may be partly done. A
re-split part inherits the parent's started attempt
and must report what it found for its slice. After a confirmed crash without a checkpoint,
wait for a fresh session and begin the next numbered attempt. When the app shows the earlier
attempt in the brief or the wait step, it opens with "observe what attempt N left and report
it" and the three outcomes above; treat it that way even when you find the attempt yourself.

A returned task joins the work queue and stays with its stage: whichever staff serves that
stage's role now continues from the previous result and the feedback, with every break or broken
promise and its evidence, and pickup checks capacity as for any start.

## A task and its chosen reviewer

A task names a stage for its worker role and the sender chooses its `reviewer` role, served by
AI staff (any role, including the worker's own for self-review), so every review waits for a
fresh child of that role. Relations describe the flow: no relation points from a stage to
itself, and Completion relations impose no completion count. When the deliverable is a document
region, this is Shape A: `Read`/`Write` artifacts, a confirmation stage, a chosen reviewer, and
a publish `Operation` tracked with `work track`.

The reviewer reports ordinary task review facts (work guide review): one outcome for each
pinned criterion, with the evidence it rests on. `Holds` moves the task to Done; `Breaks`
returns it with that break as feedback. A pass is Done and a fix is `back` with feedback; no
fix relation is stored. The owner reviews guidance proposals, never Task results; a Minor
proposal is accepted by its fresh review and a Major proposal waits for the owner. The owner's
coordination choices (a Major proposal decision, take a raised result as is, drop, add budget)
go through the host's relayed acts and stay separate from the reviewer's facts.

## Observation-only review commands

A review command observes; it never changes the artifact. The app guarantees the boundary (for
example read-only credentials for reviewers); the runner does not try to detect a change. If a
command would write to the reviewed artifact, it is not a review command: leave it out, and
report what it would change as a finding. Every Command criterion is re-observed for each
review and recheck; an observation is a receipt of its moment and is never reused
(work guide review).

## Characteristics notes

Use the project folder `.aristoteles/characteristics/<own-model>-to-<other-model>/` to keep
notes about working with another model. Read it before briefing, reviewing, or reporting to
that model, and update it when something new is learned. Use it only for different models;
never read or create a same-model folder. A staff session with subagents reads
`.aristoteles/characteristics/<own-model>-to-<subagent-model>/` before briefing its subagents.
A working or reviewing child's brief prints the exact folder paths to read and update.

The notes are files only: no engine store, evidence, or acceptance.

## Questions

The addressed recipient answers with the form and read basis printed by wait. Staff use
`work answer <token> <question-address> --on=<read> --file=answer.yaml`. The full address is
`project/<question-key>`, `<proposal-key>/<question-key>`, or `<task-key>/<question-key>`. The
page shows an owner question read-only with the form and says to tell the host; the owner
answers in conversation, and the host relays an `Answer` act with their words and answer (work
guide relay).

Use the advertised `_tag`: `ShortAnswer` takes one line in `text`, `Markdown` takes Markdown in
`text`, `OneChoice` takes a zero-based index in `picked`, `ManyChoices` takes one or more
zero-based indices in `picked`, and `Matrix` takes one zero-based column index per row in
`cells`.

When asking, provide Markdown `text` and an `expects` record such as `{ _tag: ShortAnswer }`.
For a choice supply `options`; for a matrix supply `rows` and `columns`. Set `owner` in the
question YAML to the Project, Proposal, or Task line; for a task use
`owner: { _tag: Task, key: task:example }`.

## Stopping on a drop request

A sender can drop unclaimed work immediately. When a drop request appears for your current
attempt or parent review, stop that assignment and run
`work stopped "$ARISTOTELES_TOKEN" <task-key> --on=<read> --file=found.yaml` from the read that
showed the request. The file carries what the stopped attempt left (`Finished`, `NotStarted`
or `Partly`) with the observation evidence. The task remains active until the stop is
confirmed. A paused session keeps the assignment until it resumes or its process is confirmed
stopped.

If the session ends before that confirmation, the task is dropped with no finding and its
sender settles it with `work drop <task-key> --on=<read> --file=found.yaml`; the recorded drop
reason stands. A `Serial` part with `needs: Finished` waits until that finding arrives.

## A complete question file

The command names the recipient (`owner` or a staff key); the file carries the key, the owner
line, and the checked question.

```yaml
# schema: QuestionDraft
key: question:catalog
owner: { _tag: Task, key: task:example }
text: Which catalog should the result use?
expects:
  _tag: OneChoice
  options: [Local catalog, Company catalog]
```

## A complete answer file

```yaml
# schema: Answer
_tag: OneChoice
picked: 0
```

## Run budget and concurrency

A task whose run has spent its budget is first asked to stop: it shows **Stop requested · run
budget spent** and the staff working it confirms the stop. Only after that confirmation is the
task raised with cause `Budget` and shows **Run budget**. The run budget meter is an
`Availability` tag: `Available` until a limit is reached, then `Used`. The page shows the wait
read-only and says to tell the host; the owner tells the host, which relays an `AddBudget` act
with the added `value: { tokens, minutes }` (work guide relay). The added `tokens` and
`minutes` resume the run. A staff session or any non-owner is refused with WrongActor. A run at
its concurrency limit shows **Capacity** on pickup: a running item must finish before another
starts.
