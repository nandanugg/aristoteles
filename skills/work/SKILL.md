---
name: work
description: Take the next step of an Aristoteles task, answer a Question, or report facts from an assigned fresh review.
---

# Work in an Aristoteles Project

In a new staff pane, follow its launch prompt to become Live. The output shows relevant journal changes, the role responsibilities and accepted directions, and a `work wait <token> --on=<last-read>` command. Use your private credential and the latest printed read position. Each wait shows changes since that position before it gives the next step. Without `--on`, it derives the starting point from your last act in this session or repeats the introduction if you have yet to act. `work status` prints the project and its read basis; `work doctor` names a missing host tool; `work session observe <session>` reports whether the session has ended, is still live, is starting, or is paused.

A fresh review child uses `work wait <token>` to get its assigned review. Use the read basis and address from that response. Your credential is private to its session or review. If an act is stale, run wait again before retrying. A refusal for a retired session or review calls for a new assignment.

## Task brief and result

`work brief <token> <task-key>` shows the goal, accepted direction and responsibility versions, the direction’s stages as guidance, rule guidance, phase, and feedback. The host sends a task using `work send <token> --on=<read> --file=task.yaml`. The file carries `key`, `name`, `goal`, `role` (the worker’s role key), `reviewer` (a role key), the complete accepted `direction: { number, value, acceptedIn }`, and the attached `facts`. The task pins that direction and stores no stage slice. Sending pins the worker’s and reviewer’s responsibility versions.

When you begin, submit `{}` with `work report <token> <task-key> --on=<read> --file=report.yaml`. Follow the brief and report the whole images of touched files. Paths are relative to the project. Changed ranges are inclusive, one-based, ordered, and nonoverlapping. For a deletion use `image: { _tag: Deleted, previousContents: ... }`.

```yaml
attempt: 1
summary: Added the rationale
files:
  - path: proposal.md
    image: { _tag: Present, contents: "A shorter queue preserves order.\n" }
    changed: [{ first: 1, last: 1 }]
```

ReadyToReview runs the pinned command rules and records their exact output. If a review returns the work, it keeps the attempt and adds feedback. After a confirmed crash without a checkpoint, wait for a fresh session and begin the next numbered attempt. The task keeps its retry count and feedback.

If a task is too big, the cut contradicts the work, or other work interferes in a shared checkout, report `{ attempt, reason: TooBig | WrongTask | Interference, evidence }` on the same command. Give a nonempty list of checked Quote or CommandOutput evidence. Raised preserves the list and stops work.

### When review raises a finished result

The pipeline reads the task’s evidence and records its assessment with `work assess <token> <task-key> --on=<read> --file=assessment.yaml`. Write `{ missed: Staff | Guidance | MovingTarget, why }`. Explain the cause with the recorded breaks and any relevant prior work.

- **Staff** runs `work try-again <token> <task-key> --on=<read>` once per task. The task returns with the breaks and a fresh review retry count. On a second Staff miss, propose staffing with a stronger model for the role that did the work. Give a reason in the staffing draft. End the previous-model session before the owner accepts.
- **Guidance** submits the full direction with one applicable rule added or revised. Keep the rest of the direction intact.
- **MovingTarget** follows the app’s directions and takes the same one automatic retry. On another miss, use the Staffing proposal route.

To submit the first fix, write `{ line: Proposal, key: <proposal-key>, move: submit, input: { subject: { _tag: Fix, task: <task-key> }, value } }` and run `work onboard submit <token> --on=<read> --file=fix.yaml`. The submitted draft goes to fresh review. If the owner sends it back, read the reason with `work onboard show <token> <proposal-key>`, assess the task again, and submit a revised draft with `move: submit` and `input: { value }` on the same proposal. If the assessment changes the cause, the old draft is withdrawn.

The owner can take a finished result as is with `work take-as-is <task-key> --on=<read> --why=<reason>`. As sender of the root task, the owner can also `work drop <task-key> --on=<read> --why=<reason>`. These choices are available from the Project page.

A sender can drop unclaimed work immediately. When a drop request appears for your current attempt or parent review, stop that assignment and run `work stopped "$ARISTOTELES_TOKEN" <task-key> --on=<read>` from the read that showed the request. The task remains active until the stop is confirmed. A paused session keeps the assignment until it resumes or its process is confirmed stopped.

## Fresh review

Run the command printed by `work wait` for your fresh child. Quote exact passages in the reviewed file images. A task report gives one outcome for each pinned prompt criterion printed by wait, with the complete pinned criterion in the outcome. A Rule outcome keeps the complete pinned `rule`; a Standard or Direction outcome carries the complete pinned `criterion` instead. The journal already has the command outcomes. A result with no changed files is refused when the task pins a prompt criterion; raise the work problem instead. A task with only Command rules stays reportable because its captured output is the evidence. A finding carries `{ text, evidence }` and names a problem the criteria do not cover.

```yaml
outcomes:
  - _tag: Holds
    rule: <the complete pinned prompt rule>
    evidence: { _tag: Quote, file: proposal.md, lines: { first: 1, last: 1 }, text: A shorter queue preserves order. }
findings: []
```

Use `Breaks` for a broken criterion. The engine checks the evidence and derives the next move. Review assignment uses the reviewer's own available subagent slots when their allowance is positive. When their allowance is zero, the host serves the queue in journal order.

For a proposal, give one outcome for each built-in rule printed by wait. Copy the complete `rule` into each outcome. Outcomes and findings quote the submitted `proposal.json` at the stated lines. The owner decides whether to accept the exact reviewed version.

## Questions

The addressed recipient answers using the form and read basis printed by wait. Staff use `work answer <token> <question-address> --on=<read> --file=answer.yaml`. The full address is `project/<question-key>`, `<proposal-key>/<question-key>`, or `<task-key>/<question-key>`. The owner may answer from the page. Use the advertised `_tag` in the answer YAML. `ShortAnswer` takes one line in `text` and `Markdown` takes Markdown in `text`. `OneChoice` takes a zero-based index in `picked`. `ManyChoices` takes one or more zero-based indices in `picked`. `Matrix` takes one zero-based column index per row in `cells`.

When asking, provide Markdown `text` and an `expects` record such as `{ _tag: ShortAnswer }`. For a choice supply `options`. For a matrix supply `rows` and `columns`. Set `owner` in the question YAML to the Project, Proposal, or Task line. For a task use `owner: { _tag: Task, key: task:example }`.

## Splitting a task

The sender judges what fits the assignee’s staff and model. For a root task, the
owner is the sender. For a part, the staff serving the parent’s role is the sender.
To send a root with parts, use `work send --on=<read> --file=split.yaml` from
the owner’s terminal. Include `partition` in the normal brief, along with the
coordination `role`. For a sent, raised, or already split task, use
`work split [<token>] <task-key> --on=<read> --file=split.yaml` with the partition
as the file’s top-level record.

A partition has `why`, `reviewFit`, and one or more `parts`. Split the work by
meaning and deliverable, and say what fits in one cross-part review. Each part
provides `task`, `name`, `goal`, `role`, `dependency: { _tag: Serial, dependsOn: [] }`,
and `why` it fits. The parent’s direction stages guide the cut; no part stores a
stage range. Use fresh task keys for changed parts. For a Serial part, list the
earlier parts whose results it needs in `dependsOn`. A Dropped part satisfies
ordering and supplies no result. Use `dependsOn: []` when the later part needs
only ordering. If a shared checkout interferes with the work, raise Interference
so the sender can decide how to handle the shared checkout.

An assignee can report `{ reason: TooBig, why }` on a Sent task before
beginning. While Working, report TooBig, WrongTask, or Interference with the attempt and
evidence. For TooBig or WrongTask, the sender can split the raised brief or send a correction for
the same part with `work send-back <task-key> --on=<read> --file=brief.yaml`
and `{ goal, why }`.

`work join-parts` merges adjacent parts into fewer parts. `work redistribute`
changes the parts while keeping the part count. Both use a full partition file.
A step in the direction with no work is a Direction fix or ordinary work with its
usual evidence; the engine has no stage omission move.

A parent can collect when its current direct parts are Done or Dropped. It
reviews the exact current Done results in partition order. When every part
is Dropped, the sender can drop the parent or replace the parts after
clarifying scope. Use the same parent key and fresh keys for the new parts.

## Contracts between dependent parts

Dependent parts may start together only under the current accepted promises
between them. The staff serving the parent's role writes a `Contract`
proposal whose subject names the parent task and whose `promises` is a
nonempty list of single-line promises.
Each promise states what one part provides another, never how.
Write each promise so the parent's review can check it.
Cover every dependency between the parallel parts.

A contract is accepted by a fresh review with no owner gate. A broken promise
is a parent-review finding whose text is exactly one promise. It raises the
parent with `ContractWrong`, which you fix with a new `Contract` proposal
through the same path. A partition change needs a new contract: the earlier
accepted version no longer admits dependent starts.

Wait prints `work onboard submit` when a dependent part waits for its promises.
Submit the contract as an ordinary proposal.

```yaml
line: Proposal
key: proposal:contract-one
move: submit
input:
  subject: { _tag: Contract, parent: task:parent }
  value: { _tag: Contract, promises: ["The catalog part supplies the schema to the report part."] }
```

A dependent parallel part starts only under the latest accepted contract for
its parent. Independent parts start together without one.

## Changed guidance and rechecks

An accepted Direction version can change guidance that a Done task was reviewed
under. The engine reopens only Done tasks whose own tier gained, lost or rewrote a
review criterion. An identical acceptance or an edit at another tier leaves Done
work alone.

A reopened task keeps its immutable Done artifact and the direction outcome whose
criterion did not change. Run only the changed command rules; the command capture
reuses an unchanged rule at its old receipt. Read the brief for the recheck basis,
the changed and removed criteria, and the kept outcomes. When the fresh review
asks, submit outcomes only for the changed prompt criteria. A first break on that
basis returns the work to its role without counting the pre-recheck retry history.
An ended attempt uses the ordinary fresh-attempt path.

If a newer accepted version arrives while the recheck is open, the old basis is
invalid. A delayed report on it is refused. A live review child must stop first;
after its session ends the engine releases it and replaces the basis. The parent of
a reopened Done part waits in Split and collects the replacement Done results again.
An earlier owner-accepted Done completion stays in the task's completion history.
