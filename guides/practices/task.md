# Make a task

A task is one goal for one role under one accepted direction version, with the facts that
place it and a review that decides it. Everything here is about making a task that one
attempt can finish and one review can judge.

## One goal

State the result in `goal`: what is true when the task is done, in the project's own words.
The method, the standards, and the checks belong to the direction, not to the goal. If the
goal needs "and" to join two outcomes, it is two tasks.

## Send the brief

`work send <token> --on=<read> --file=task.yaml` sends a root task; a part is sent inside a
partition (guides/practices/split.md). The file carries `key`, `name`, `goal`, `role` (the
worker's role key), `reviewer` (a role key), the complete accepted
`direction: { number, value, acceptedIn }`, and the attached `facts`. Sending pins the
worker's and the reviewer's responsibility versions.

## The right stages

A direction lists ordered stages, each with a role and the work it does there. The task pins
the whole accepted direction version as guidance and stores no stage slice. Say in the goal
which part of the direction this task delivers, and leave the other stages to their own
tasks. A stage with no work is a Direction fix or ordinary work with its usual evidence; the
engine has no stage omission move.

## Facts

Facts pin the context that changes what a check would accept: `System`, `Field`, `Language`,
`Repository`, `Audience`, `Output`. Use one value per name. Add a fact only when it changes
the work or the check; a fact that changes nothing only narrows the task for no reason.

## Sized to one attempt

One attempt is one agent in one session producing one result for one review. If the task
needs two roles, two independent deliverables, or a result that waits for another part, it
is a parent: split it by meaning and deliverable (guides/practices/split.md). A dependent
part that starts beside its sibling needs an accepted contract
(guides/practices/contract.md).

## What done looks like

The brief names the criteria the review applies; the direction supplies them:

- every applicable Command rule runs in ReadyToReview and its exact output is the evidence;
- every criterion the brief prints gets one outcome, with a quote from a reported image or the
  recorded command output as its evidence (guides/practices/review.md);
- the summary says what changed and why.

A report is `attempt`, `summary`, the `files` images you touched, the review's command
observations, and `found` with its observation evidence when the brief reports an earlier
started attempt.
Omit `files` (or leave it empty) when no file image is part of the result:
ReadyToReview runs the pinned Command rules and their exact output is the evidence. Report an
image for every file you touched; the file check applies only to images that were reported. A
prompt criterion is judged from a quoted image when you report that file, and from the
review's recorded command output when its command proves it.

## Begin and report

When you begin, submit `{}` with
`work report <token> <task-key> --on=<read> --file=report.yaml`. Follow the brief and report
the whole image of every file you touched. Paths are relative to the project. Changed ranges
are inclusive, one-based, ordered, and nonoverlapping; a deletion uses
`image: { _tag: Deleted, previousContents: ... }`.

```yaml
attempt: 1
summary: Added the rationale
files:
  - path: proposal.md
    image: { _tag: Present, contents: "A shorter queue preserves order.\n" }
    changed: [{ first: 1, last: 1 }]
```

ReadyToReview runs the pinned command rules and records their exact output. A review that
returns the work keeps the attempt and adds feedback. The return also carries the previous
result and, for a parent return, every broken promise with its evidence; the next attempt
continues from it. The task keeps its retry count and its feedback; the next attempt reads
them (guides/practices/live-work.md).
