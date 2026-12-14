# Make a task

A task is one deliverable for one stage under one accepted direction version, with the facts
that place it, the artifact it touches, and a review that decides it. The task names a `stage`
of its direction version; the stage's `role` is the worker role, and the reviewer is the role
of the stage that the stage's outgoing Completion relation points to. Everything here is about
making a task that one attempt can finish and one review can judge.

## One deliverable

State it in `brief`: what is true when the task is done, in the project's own words. The brief
is the staff instruction. The `summary` is the owner-facing text: write it in Pyramid order,
`lead` first as one sentence with the main point, then `points` as a non-empty list of
supporting sentences. Never open a summary by repeating the item's own name; start with what
the thing does. The method, the standards, and the checks belong to the direction, not to the
brief. If the brief needs "and" to join two outcomes, it is two tasks.

## Send the brief

`work send <token> --on=<read> --file=task.yaml` sends a root task; a part is sent inside a
partition (work guide split). The file carries `key`, `name`, `summary`, `brief`, `stage` (a
stage name of the pinned direction version), the complete accepted
`direction: { number, value, acceptedIn }`, and the attached `facts` that place the deliverable
and name its artifact. The task stores no `role` or `reviewer`: its role is the stage's role,
and its reviewer is the role of the stage named by the stage's one outgoing Completion relation.
Sending pins the reviewer role's responsibility version when AI staff serves it.

A sender's correction of a raised task uses `work send-back` with `{ summary, brief, why }`; it
replaces both the task's owner-facing Pyramid `summary` and its staff `brief`. The owner reads
the summary; staff read the brief.

## A complete task file (Shape A: a region deliverable)

Send a leaf task with `work send`; add `partition` when the task has parts (work guide split).
Replace the keys, summary, brief, stage, facts, and direction with the accepted values. This
region deliverable reads a `Read` artifact, writes one approved `Write` artifact, and has a
confirmation stage reached by a Completion relation. After confirmation the attempt publishes and
reports the publish as an `Operation`.

```yaml
# schema: TaskDraft
key: task:region
name: Publish the pricing region
summary:
  lead: The pricing page shows current regional prices with the review note that approved them.
  points:
    - Every regional price has one review note.
    - The published artifact is ready for the owner to read.
brief: Publish the pricing region and its review note.
stage: Build
direction:
  kind: Direction
  name: Publish a region
  number: 1
facts:
  - name: Region
    value: pricing
  - name: Audience
    value: customers
  - name: Source
    value: pricing-docs
  - name: Site
    value: website
```

## The right stages

A direction lists ordered stages, each with a name, role, staff brief, and location, and the
relations between them. A task names one of those stages and pins the whole accepted direction
version as guidance; it stores no stage slice. The stage's role works the task, and the role of
the stage that its outgoing Completion relation points to reviews the work. Say in the brief
which part of the direction this task delivers, and leave the other stages to their own tasks.
A stage with no brief is a Direction fix or ordinary work with its usual evidence; the engine
has no stage omission move.

## Facts and artifacts

The accepted direction declares its fact names and its artifacts. A task may name only those
declared facts; `work send` refuses an undeclared name, and a Standard may scope only by a
declared name. Within that set, facts pin the context that changes what a check would accept.
Use one value per name. Add a fact only when it changes the work or the check; a fact that
changes nothing only narrows the task for no reason.

An artifact is declared the same way: `name`, `brief` (the staff instruction for what it holds),
`access` (`Read` or `Write`) and `count` (`One` or `Many`). A task names its artifact through a fact
with the artifact’s name; the value is
the artifact instance. Never invent an artifact in the task file. The owner approves the artifact set
at activation, so a task can cite only an artifact the project already holds.

A write result must name an approved `Write` artifact; a result that writes a `Read` artifact, an
unapproved artifact, or no artifact while the direction declares one is refused. Evidence names the
artifact it observed with `source: { _tag: Artifact, name }`, and a citation from another artifact is refused. A task may name
only one artifact; a ticket over several repositories gives each part its own artifact.

## Runs and a basis

A run is a root task whose facts include `basis`, naming the previous run's task key. The
direction declares `basis` like any other fact and names a change-set stage. The app's own
command computes the diff; the host or sender submits the stage's item list as the partition
(work guide split). Facts identify an item: a changed item gets a fresh part with the same
item facts, and its state is recorded with the Done result as a `Revision` of one ref or a
`Snapshot` of observed evidence. An unchanged item keeps its basis key and is carried from the
basis run's Done collection with no task and no tokens. One item may not be both carried and
changed. An empty change set carries every item and collects at once. The run's parent review
judges the changed parts and the carried results together.

A part's `facts` are the item values the part works on; the child inherits its parent's facts
and the part's own values override a same-name parent fact. A split without a `basis` fact is
ordinary fan-out; the engine does not carry items for it. A run may also declare `budget` and
`concurrency`: the budget caps the whole fan-out and the concurrency caps how many changed
items work at once, while carried items spend neither (see Run facts and budgets).

## Sized to one attempt

One attempt is one agent in one session producing one result for one review. If the task
needs two roles, two independent deliverables, or a result that waits for another part, it
is a parent: split it by meaning and deliverable (work guide split). A dependent
part that starts beside its sibling needs an accepted contract
(work guide contract).

## What done looks like

The brief names the criteria the review applies; the direction supplies them:

- every applicable Command rule runs in ReadyToReview and its exact output is the evidence;
- every criterion the brief prints gets one outcome, with a quote from a reported image or the
  recorded command output as its evidence (work guide review);
- the summary says what changed and why.

A report is `attempt`, `summary`, the `files` images you touched, the review's command
observations, and `found` with its observation evidence when the brief reports an earlier
started attempt.
Omit `files` (or leave it empty) when no file image is part of the result:
ReadyToReview runs the pinned Command rules and their exact output is the evidence. Report an
image for every file you touched; the file check applies only to images that were reported. A
prompt criterion is judged from a quoted image when you report that file, and from the
review's recorded command output when its command proves it.

## Report an operation

A long-running external effect — a publish, a PR, a deploy, or a checker run — is an
`Operation` owned by the attempt that started it. Report each status change with
`work track <token> <task-key> --on=<read> --file=operation.yaml`: one `NotStarted`, then
`Running`, then `Succeeded` or `Failed` with the evidence that failed. The handle is the app's
own id (a PR number, a commit sha, a deploy id), so a later attempt can find it.

A failed operation that you retry is a new operation. Name the failed operation's handle in
`previous`; the engine refuses a retry that silently replaces a failed operation of the same
kind. A first operation has `previous: { _tag: None }`. A status change is its own journal
event, and the attempt's operation list is what the page and the next attempt's brief show.

```yaml
# schema: Operation
kind: Publish
handle: site-publish-17
status: { _tag: Running }
previous: { _tag: Present, handle: site-publish-16 }
```

If the attempt dies while an operation is `Running`, the record keeps the operation. The next
attempt's `found` must say what happened to it: observe the handle, then report `Finished`,
`NotStarted`, or `Partly` with the evidence that shows the effect's state. A report that omits
`found` while the earlier attempt left a `Running` operation is refused.

## Begin and report

When you begin, submit `{}` with
`work report <token> <task-key> --on=<read> --file=report.yaml`. Follow the brief and report
the whole image of every file you touched. Paths are relative to the project. Changed ranges
are inclusive, one-based, ordered, and nonoverlapping; a deletion uses
`image: { _tag: Deleted, previousContents: ... }`.

```yaml
# schema: WorkResult
attempt: 1
summary: Added the region rationale
files:
  - path: region.md
    image: { _tag: Present, contents: "A shorter queue preserves order.\n" }
    changed: [{ first: 1, last: 1 }]
```

ReadyToReview runs the pinned command rules and records their exact output. A review that
returns the work keeps the attempt and adds feedback. The return also carries the previous
result and, for a parent return, every broken promise with its evidence; the next attempt
continues from it. The task keeps its retry count and its feedback; the next attempt reads
them (work guide live-work).

## Directions, standards, and rules

Guidance lives in the direction and its parts, not in the role or the task. The task pins an
accepted version and follows it; a change comes as a new version through review.

## A direction

A direction has a name, summary, brief, source, ordered stages, its required `relations` array,
and standards. Use `{ _tag: Local }` for a local source. For company directions record the
repository, merged commit, and folder in a Company source. Each stage carries its name, role
key, brief, and location (Project, File, or Passage); it has no reviewer field. Each relation
carries `name`, `from`, `to`, `kind` (`Delegation` or `Completion`), `summary`, `handsOver`, and
`expectsBack`; `from` and `to` are unique stage names of the same direction. The direction's,
every Standard's, and every Relation's `summary` follow the same Pyramid order for the owner;
their `brief`, and a Relation's `handsOver` and `expectsBack`, are staff text, never shown to
the owner where a summary exists. Never open a summary by repeating the item's own name.

Put the purpose of the whole result in the Direction, a check across parts in a Standard, and one independently failing condition in a Rule.

## Stages and relations

Every stage names its role, its brief, and where the result lives. Stages are guidance for the
whole result, in order. A task stores no stage slice; it delivers the part of the stages its
brief names.

A `Delegation` relation sends work to its `to` stage, and every stage that receives work (is
the `to` of a Delegation) has exactly one outgoing `Completion` relation. The `to` stage of that
Completion relation is the reviewing stage: its role reviews work in the `from` stage. The
reviewer of a task at a stage is therefore the role of the stage that stage's outgoing
Completion points to; there is no stored fix relation. A pass moves the task to `Done`, and a
fix is `back` with feedback.

## Standards and scope

A Standard has a `summary` for the owner and a `brief` for the staff, plus its scope: `Everywhere`
or `Where`; `Where` adds a role, or `None` for every role, and the context facts it applies to.
A Standard's scope names the role and the context facts it applies to.
It may name only the facts and artifacts the accepted direction declares.

## Rules

One rule fails for one reason.
Every direct executor follows its applicable Rules; record which Rules hold or break alongside
the Direction or Standard outcome where that tier applies.

Use `{ _tag: Command, text: ... }` for a deterministic test, or
`{ _tag: Prompt, question: ..., source: <Quote> }` for a judgment check.
A program decides a Command; only real judgment is a Prompt.

The `holds` and `breaks` example lists each require a Quote or MadeUp excerpt.
Examples teach: the holds excerpt passes the question and the breaks excerpt fails it.
Put baseline failures in `knownBreaks` with their source locations, and include
`knownBreaks: []` when there are none.
An existing failure is a known break with its source location.
It is not a new break and not the first task's fault.

```yaml
# schema: Rule
_tag: Rule
name: Give the rationale
brief: State why the change is needed. Reread work guide task.
verification:
  _tag: Prompt
  question: Does the result explain why this change is needed?
  source: { _tag: Quote, file: region.md, lines: { first: 2, last: 2 }, text: Explain why. }
examples:
  holds:
    - { _tag: MadeUp, text: A shorter queue keeps requests in order. }
  breaks:
    - { _tag: MadeUp, text: The queue changed. }
knownBreaks: []
```

## Changed guidance and rechecks

An accepted Direction version can change guidance that a Done task was reviewed under. The
engine reopens only Done tasks whose own tier gained, lost, or rewrote a review criterion. An
identical acceptance or an edit at another tier leaves Done work alone.

A reopened task keeps its immutable Done result and the outcomes whose criteria did not
change. Every Command rule runs again: an observation is a receipt of its moment, so the engine
never reuses an earlier command receipt. Read the brief for the recheck basis, the criteria to
check, the removed criteria and the kept outcomes. The list of criteria to check is every
criterion the fresh review will demand and nothing else: a changed or new criterion, and an
unchanged prompt whose former outcome was a command observation that must be observed again.
Answer exactly that list; the brief has already worked out the difference, so never recompute it
yourself. A first break on that basis returns the work to its role without counting the
pre-recheck retry history. An ended attempt uses the ordinary fresh-attempt path.

If a newer accepted version arrives while the recheck is open, the old basis is invalid. A
delayed report on it is refused. A live review child must stop first; after its session ends
the engine releases it and replaces the basis. The parent of a reopened Done part waits in
Split and collects the replacement Done results again. An earlier owner-accepted Done
completion stays in the task's completion history.

A recheck has one mechanism for every kind of guidance. A part under a contract parent is
judged against the current accepted contract's promises, never the contract it executed
under: a promise whose text is new or reworded is changed, and a promise the current contract
no longer asks for is removed. A promise carried unchanged into a newer contract is unchanged;
its contract number and ordinal are display only, so its earlier outcome is kept and not
checked again. Criteria compare by meaning, not by position, so a duplicate criterion counts
by multiplicity. A removed criterion is listed under removed and is not answered again. The
brief lists every criterion the current review demands, and that list — not your own diff — is
what you answer. A task's earlier execution contract stays in the brief as history, never as a
criterion the current review checks.

## Run facts and budgets

A run is a root task, and three facts describe the run itself: `mode`, `budget`, and
`concurrency`. The direction declares each name like any other fact. Shape B is a recurring
fan-out refresh: the change-set stage generates a part per changed item with that item's
facts, carries each unchanged item from the basis run's Done collection, and the run's budget
and concurrency bound the generated work.

- `mode` is one `ContextValue` word.
- `concurrency` is a positive whole number written as a word: `"1"`, `"2"`. Zero and words that
  are not whole numbers are refused when the run opens.
- `budget` is the one fact whose value is not a word: `{ tokens, minutes }`, both zero or more.
  `tokens` is the measured token total; `minutes` is wall time since the run's root task
  opened, not the sum of its attempts.

A run without a `budget` fact has no limit. With one, an item start is refused when the run's
reported tokens reach the limit or its wall time does. Its sender raises Budget, and the owner
extends it with `work add-budget <task> --on=<read> --tokens=<n> --minutes=<m>`, takes a
retained result as is, or drops the run. An added Budget is additive: either field may be zero,
but not both.

## Item state

A run item records its state with its Done result: `{ _tag: Revision, ref }` for a fixed
revision the app can diff, or `{ _tag: Snapshot, evidence }` for an item without a revision,
observed as a Snapshot. The change-set stage matches items by their facts and compares states; the same
identifying facts may describe a changed item under a fresh key, but one item may never be
both carried and changed in the same run.
