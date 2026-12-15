# How it works

## One journal

Aristoteles writes every change to one append-only SQLite journal per named project in
`<project>/.work/<name>/journal.db`. A bound session or `--project=<name>` names it; one project
in a folder is implicit. The CLI, the page, and every session of that project share it.

Each committed event has a number. A reader holds a **read position**: the last event it has
seen. A command names the position it read with `--on=<read>`. If the journal moved past that
position, the command is **Stale** and changes nothing; run `work wait` again and use the new
read. A command that is ahead of the journal is also refused.

The page and `work status` show the current projection and its read basis. The journal is the
source of truth; `.work/<name>/assess` and `.work/<name>/drafts` are local working folders, not
journal data. Another project in the same folder has its own area and is untouched.

## Staff liveness

Each staff session has a local liveness record beside the journal at
`.work/<name>/liveness/`, one private JSON file per session. It is never journaled: `work ping`
and any staff `work` command touch its `at` without a journal event or a read-position change,
and the journal format does not change. While working, a staff session runs `work ping` about
every minute as part of its work, not a shell loop; any staff `work` command also counts as
activity, and owner commands do not.

The derived `StaffLiveness` (`Waiting`, `Active`, `Quiet`, `Gone`) reads this record with the
staff member's latest Live or Paused session, its journal session acts and the latest runner
observation. A staff, host or review `work wait` is long-running while nothing is due: it
prints its waiting lines, records its process id in the session's record (`Waiting` with a pid
on the same machine), and returns when a due step or applicable change arrives or the session
retires; it clears the pid on return and on signals. A remote T3 Code thread is judged by its
thread, never by a local pid. `Quiet` begins after three minutes without activity; after the
host wait, an `Ended` observation shows `Gone`. The host's and owner's `work wait` warn with a
line for each quiet staff member (check that staff) and each gone one (the staff stops
answering). The owner's wait returns at once and records no staff pid. Nothing here is
journaled and the journal format does not change.

## Deliverables and artifacts

Work is one **deliverable** against an **artifact set**. An artifact is a named thing the project may
read or write: a repository, a region of a document, a service, a ticket. The Direction declares
each artifact with `access: Read | Write` and `count: One | Many`; a task names its one artifact
through `artifact: None | Named { name, instance }` and its context through `labels`. Acceptance
approves every artifact the accepted directions declare, so a task never reaches outside it. A
deliverable is the result one task owes; the artifact is where it lands.

Three shapes cover most work:

- **A document region** (Shape A) is a region deliverable with `Read`/`Write` artifacts, a
  confirmation stage in the flow, a sender-chosen reviewer, and a publish `Operation`.
- **A recurring fan-out refresh** (Shape B) is a root run whose `run` names its `basis`, a
  change-set stage that computes changed versus unchanged items, generated parts carrying item
  `labels`, carried unchanged items from the basis run's `Done` collection, and a run `budget`
  (`tokens`, `minutes`) plus `concurrency`.
- **A live-runtime ticket** (Shape C) is a ticket over a multi-repo artifact set (`Read`/`Write`
  artifacts), `Operation` tracking (`work track` with `NotStarted` → `Running` →
  `Succeeded | Failed`, and a retry naming `previous`).

## Lines and moves

The engine is a set of line tables. Each line has phases and moves from one phase to another.
A move states the checked input it accepts and the party that owes it. The lines are:

- **Project** — opening, onboarding, activation, started work, ending.
- **Proposal** — draft, submit, fresh review, owner decision on a Major change, acceptance or
  removal. Onboarding drafts wait behind the single activation; after activation a fresh review
  accepts a Minor change and sends a Major change to the owner.
- **Question** — open, answer, drop.
- **Task** — sent, working, ready to review, reviewing, done, split, raised, requested, dropped.
  A working attempt records one operation status change per `track` event.
- **Session** — starting, live, paused, ended.
- **Act** — a relayed owner instruction: the host records the owner's words and the move, and
  the move applies at once (`Applied`). There is no asked or declined act.

A move is either a **submission** or a stored event. A submission is what a host, owner, or
staff member sends; the engine checks the actor, the read position, the line edge, and the
input. A stored event is written by the engine itself when it applies a move or its required
companions. A refusal names the first check that failed and changes nothing.

Line tables also name the party owed the next move: `Owner`, `Host`, `Pipeline`, `Sender`,
`Assignee`, `Reviewer`, `Staff`, `Recipient`, `Proposer`, `Engine`, or `None`. `work wait` and the page
derive the next step from that duty, not from a marker an agent writes.

## Who owes the next move

- A newly sent task owes its assignee a start.
- A working task owes its assignee a report or raise.
- A requested stop owes the staff whose session runs the stopped work a stop confirmation.
- A ready result owes the engine the command observations; then it owes a fresh reviewer.
- A raised task owes the pipeline an assessment, and then its fix path.
- A split parent owes its sender a join, redistribute, or collection; its parts follow their
  order.
- A proposal owes its fresh reviewer; a Minor change is accepted by the review, and a Major
  change then owes the owner. An onboarding draft waits behind the single activation step.
- A question owes its recipient.
- An act applies at once on relay; the owner decides through the host's relayed acts.

`work wait <token>` prints the journal changes since your read, then your exact next step and
the command to run. Use the printed `Continue with work wait <token> --on=<read>` value. Without
`--on`, wait starts from your last act in this session, or repeats the introduction if you have
not acted yet.

## Proposals and fresh review

Onboarding is made of proposals. Each draft has a subject and a value:

- **Direction** — the result's purpose, ordered stages, its `relations` between those stages,
  standards, rules, examples, known breaks, and the label names and artifacts a task may use.
- **Staffing** — subscriptions and every staff assignment, with each staff's `brief` custom
  instruction (`None` or `Present { text }`), `subagents` entry or `None`, and its subscription
  key.
- **Role** — a role change (`change._tag` is `Added`, `Edited`, or `Removed`): adding a new work
  role with its icon and responsibility, editing a role's icon and responsibility, or removing an
  active work role with its role key and why.
- **Settings** — project-wide retry limit and host wait.
- **Contract** — promises between dependent parts of one parent task.
- **Fix** — a direction, staffing, role, settings, or contract change tied to a raised task.

Draft with `work onboard submit` and `move: open` or `move: submit`. Outside onboarding, a
submitted proposal gets a fresh child review, except a Settings change: after activation the
owner tells the host, and the host relays a `Settings` act that opens and accepts the Settings
draft in the same transaction. The child runs `work wait`, reads the exact draft, and submits
`{ findings, risk }` under `work review` (or `work onboard submit` for a proposal response).
Every built-in criterion including F1 change size gets one outcome, any note names its
evidence, and `risk` is the reviewer's `{ _tag: Minor }` or `{ _tag: Major, why }` judgement.
A held Minor proposal is accepted by that review with no owner step; a held Major proposal
waits for the owner with its reason. A broken review sends the draft back to its proposer; a
changed version goes through fresh review again. The engine refuses a Minor judgement when the
submitted values show a Major change.

An onboarding proposal has no fresh child: the drafts wait for the owner behind the single
activation step. Onboarding runs once per folder; the opening roles and staffing are seeded as
folder guidance, and every later project in the folder opens straight to Started on the store's
latest versions. The host drafts the direction, roles and any staffing change; nothing is
accepted per step. The page's one control, **Accept and activate**, accepts every waiting
onboarding draft and activates in one transaction; the host may also relay `Start {}` with the
owner's words to perform the same acceptance and activation. Artifacts and instruction files
are approved implicitly with it. An in-conversation request is their send back: the host relays
`SendBack` with their words, revises the same proposal, and resubmits it as the next version.

Outside onboarding, a proposal review is a **fresh** review: the reviewer did not write the
draft. The review records Holds/Breaks for the built-in rules, any note, and the Minor/Major
change-size judgement; it never edits the draft. A Minor proposal is accepted by its review. A
Major proposal waits for the owner: the pipeline shows its change (the diff) only, with no
accept, send-back, or remove control. The owner decides in conversation with the host, which relays
`Accept`, `SendBack` with their words, or `Remove` with their words. The owner never reviews Task
results. The Major rule is that a change is Major when it:

- changes what the direction is for;
- adds or removes a stage, relation or role (a renamed stage is a removal and an addition);
- changes the role of a stage;
- adds or removes a staff member or changes a staff member's model;
- removes an artifact.

Every other change is Minor. A Role addition (`Added`) or removal (`Removed`) is always Major,
while a Role edit (`Edited`) is judged by its change. Settings stays the owner's own act through
a relayed `Settings`. A role removal applies folder-wide through the role's shared guidance item.
Host and Pipeline cannot be removed. Existing work at a removed role may finish or move, its
staff keep serving it until that work ends, no new task or review may be sent to it, and a later
Role (`Added`) proposal may add it back.

The Project page is read-only after onboarding. It shows the live workflow canvas, the
guidance pipeline (including a Major proposal's change diff), the staff sidebar with usage and
liveness warnings, the finished-tasks drawer and the folder projects page; it offers no answer
form, proposal accept/send-back/remove button, task drop/add-budget/take-as-is control, act
yes/no, or settings or staffing editor. Every owner step goes through the
host as a relayed act and applies at once: `Answer`, `Drop`, `AddBudget`, `TakeAsIs`, `Remove`,
`Start` during onboarding, `Accept`, `SendBack`, `Back`, `TryAgain`, `Settings`, and `Split`
(work guide relay). During onboarding the page keeps **Accept and activate** as its one owner
button.

## The review queue and groups

A task review is assigned to a fresh child of the host's staff, or worked by the reviewer
staff itself or its children: a role in that staff's `subagents.roles` is worked by children
running `subagents.model`, bounded by `subagents.count`, and every other role by the staff
itself. A grouped review puts every member in `members`, one `{ task, findings }` entry per task.
One task's findings are a group of one. The group shares one credential and one queue position;
every member gets its own outcome set.

The host queue is the ordered set of reviews waiting for the host to open a child. The page
shows the queue and the host's next step. A review command only observes: it never changes the
reviewed artifact. A command that would write to the artifact is not a review command; report what
it would change as a note.

## Tasks and attempts

A task is one brief for one stage under one accepted direction version, with the labels that
place it and a review that decides it. Its `labels` place the deliverable and its `artifact`
names the artifact it works on. A task has a key, name, summary, brief, `stage`, direction
version, labels, artifact, run settings (`run: None | Run { basis, budget, concurrency }`), and
questions. The stage names a stage of the direction version: its `role` works the task, and
the sender chooses the task's stored `reviewer` role (any role, including its own for
self-review). The summary is written for the owner in Pyramid order; the brief is the staff
instruction. A leaf task is one attempt. A parent task owns a partition
of parts. A part inherits its parent's labels (own labels override by name), states its
artifact explicitly, and has no run settings (`run: None`).

An attempt is one agent in one session producing one result for one review. The attempt record
pins its number, actor, location, feedback, contract, and retry limit when it begins. A later
accepted settings change does not move a running attempt's limit. A parent collection pins the
limit the same way.

The task phases are `Sent`, `Working`, `ReadyToReview`, `Reviewing`, `Done`, `Split`, `Raised`,
`Requested`, and `Dropped`. A leaf follows the result line; a parent collects its parts before
review. `work brief` prints the staff brief, pinned versions, stages, criteria, phase, and feedback.

## Unsettled work

An attempt is **unsettled** when it began (the journal has its start) and no result follows it.
The journal decides this, never a marker an agent sets. Settling it is the first duty of the
next attempt: observe what the earlier attempt left, then report it.

A result, raise, or started drop after an earlier started attempt carries a finding:
`found: Finished | NotStarted | Partly` with the observation evidence. Even `NotStarted` names
the file or command output that showed nothing happened. A result or raise without the finding
is refused when the engine knows an earlier attempt is unsettled.

- Already done: that observation is the result. Do not redo the work; report what stands.
- Not done: there is nothing to keep; do the work.
- Partly done: report what stands first, then finish the rest.

A restart after a crash, a `try-again`, a re-split, or a correction follows the same rule. A
re-split part inherits the parent's started attempt and reports what it found for its slice.
When the app shows the earlier attempt in the brief or wait step, it opens with "observe what
attempt N left and report it."

## Returns and attempts

A fresh review can return a task instead of accepting it. A return carries the breaks (or a
broken promise) with their evidence. A live or paused executor keeps the **same attempt** and
receives the feedback on the spot; the result it just reported is kept as the returned result.
The earlier attempt it replaced was already observed when this attempt began.

An ended or absent executor starts a fresh attempt from `Sent`: the return is shown with its
feedback and previous result, and pickup begins the next numbered attempt under the current
staff serving the stage's role. A crash before the returned attempt reports again leaves that
attempt unsettled; the next attempt must observe it before fresh work. This is derived from the
attempt's own review feedback and the reviewed result it keeps — never from a separate flag.

The task keeps its retry count and feedback. The next attempt reads both. A task returned to its
stage stays with that stage's role; whichever staff serves it now continues from the result and
feedback, and pickup checks capacity like any start.

## Splits and contracts

A partition has `why`, `reviewFit`, and one or more parts. Each part names its task, name,
summary, brief, `stage`, `reviewer`, order, why it fits, its `labels` (the item values it works
on), and its explicit `artifact`; it has no `run`. Its role comes from its stage and its
`reviewer` is the sender's chosen role stored on the child task. No part stores a stage range.
The order is:

- `Independent` — starts on its own.
- `Serial { after, needs }` — starts after the named parts; `Finished` accepts Done or Dropped,
  `Result` needs Done.
- `Parallel` — starts beside its siblings under the parent's accepted contract.

A run is a root task whose `run` carries `basis`, `budget`, and `concurrency`; its `basis` is
`None` or `Previous { task }`. Its partition is the change set: each item is named by its
labels. A changed item gets a fresh part with the same item labels and records its state with
the Done result (`Revision` of one ref or `Snapshot` of observed evidence). An unchanged item
keeps its basis item key. The engine records those carried keys in the parent's `previous` and
collects their basis Done results without opening a task. The parent review judges the changed
parts and the carried results together. That is Shape B: a recurring fan-out whose change set
keeps unchanged items from the basis run's `Done` collection. An empty change set names every
carried item and the run collects them at once. A child inherits its parent's labels, with the
part's own values overriding a same-name label.

A split parent reviews the exact current Done results in partition order. `work join-parts`
merges adjacent parts into fewer parts; `work redistribute` changes the parts while keeping the
count. Both take the full partition. A correction or split brief for the same part uses
`work send-back` with `{ summary, brief, why }`. The correction replaces both the owner-facing
Pyramid `summary` and the staff `brief`; the owner reads the summary and staff read the brief.

Dependent parallel parts need an accepted **Contract** proposal. Each promise states what one
part provides another, never how. A broken promise is a parent-review note whose text is
exactly one promise; the parent's return carries every broken promise with its evidence and
raises `ContractWrong`. Fix it with a new Contract proposal through the same path. A partition
change needs a new contract: the earlier accepted version no longer admits dependent starts.

## Settings

A settings value uses `_tag: Settings` and states two project-wide numbers: `retryLimit` and
`hostWait`.

`retryLimit` is how many times a review may send a task back before the next break raises
`Tries`. `hostWait` is how many whole minutes the host waits for a launched pane's words before
it stops waiting. The retry limit is a whole count, zero or more; zero retries means the first
break raises.

A staff's model and launch command are not settings: they stay in the staffing plan and change
by a staffing proposal (`work guide staffing`).

The retry limit is pinned per attempt when the attempt begins (and when a parent collects its
parts). An attempt in progress keeps the limit it began under: an accepted settings change does
not move it, and its review still raises at that older limit. The next attempt that begins after
the acceptance reads the accepted settings and pins the new limit. The host wait is not stored
on a session: `work session launch` reads the accepted value once when its wait begins, so a
later acceptance does not move a wait already under way.

A settings change is the owner's own act. The page has no settings form after onboarding. The owner tells the host in conversation, and the host relays a
`Settings` act with the new retry limit and host wait and the owner's reason. It applies at once
as the next settings version, opening and accepting the Settings draft in the same transaction.
There is no fresh review and no separate acceptance. A value equal to the current settings is
refused with `Change at least one setting.`

Change the retry limit when reviews show a task reworked beyond what its work needs. Change
the host wait when a pane takes longer than the owner is willing to wait. Give the person the
evidence for the change and let them decide.

## Relays

The bound host relays the owner's instruction as an Act: the owner's words and the exact move.
Every move applies at once in the same append as the Act. There is no asked or declined act,
and no bucket: the owner decides in conversation, and the host records their words and the
checked move. The moves are `Answer`, `Accept`, `SendBack`, `Remove`, `Start`, `Settings`,
`Back`, `TakeAsIs`, `TryAgain`, `Drop`, `AddBudget`, and `Split`.

A relayed `Start {}` applies only during onboarding: it accepts every waiting onboarding draft
and activates the project in the same transaction with the owner's words recorded; outside
onboarding it is refused. A relayed `Remove { proposal, why }` ends a proposal waiting for the
owner as `Removed`, recording their reason. A relayed `AddBudget { task, value }` extends a run's
budget with the same `Budget` value the task's `addBudget` move takes. A relayed `Drop` of a
started attempt carries the same `found` observation as a direct drop; on a working task it
asks the staff to stop first. `Reviewing.sendBack`, session end, contract acceptance, and task
review are not relay moves. An in-conversation request to change a draft waiting for the owner
is their send back, not a new proposal: the host relays `SendBack`, revises the same proposal,
and resubmits it as the next version. A stale or infeasible relay is refused and changes
nothing.

## Usage

`work usage --model` prints each subscription's window and the recorded total for each model
under it, with the estimate or `No estimate`. A session's Paused or Ended observation carries
the measured total, or `NotReported` when it has no report; a model's total is the sum of its
sessions' reports. The estimate is the measured share of the subscription's usage
window from the sessions that reported a total; the subscription's own estimate is the fallback
when no real usage exists.

`work usage --model` is read-only. A manual total is `work usage <session> --tokens=N` from the
owner's terminal, for a paused or ended session; it corrects that session's own observation and
never ends or stops the session.

## Where the rest lives

`work guide onboarding` has assess, draft/open, and handoff. `work guide staffing` has roles,
models, subscriptions, and launch templates. `work guide task`, `split`, `contract`, `review`,
`raised`, `live-work`, `roles`, and `relay` cover the work itself. `work guide cli` lists every
command, input file, and refusal. `work guide troubleshooting` maps common refusals to the next
step.

## A complete settings change

Open the Settings draft:

```yaml
# schema: ProposalSubmission
line: Proposal
key: proposal:settings
move: open
input:
  subject: { _tag: Onboarding }
  previous: { _tag: None }
  value: { _tag: Settings, retryLimit: 2, hostWait: 15 }
```

During onboarding the same draft waits for the owner behind **Accept and activate** or a
relayed `Start`. After activation the owner tells the host, which relays `Settings` with the
new values and their reason; that act opens and accepts the Settings draft in the same
transaction, applying the new version at once.

## Run settings

A run is a root task with `run: { _tag: Run, basis, budget, concurrency }`; `run: { _tag: None }`
leaves an ordinary task with no limit. `basis` is `None` or `Previous { task }`, naming the
earlier root run. `budget` is `{ tokens, minutes }`, each `Unlimited` or `Limited { max }` with
at least one dimension limited; `minutes` is wall time measured from the instant the run's root
task opened. `concurrency` is a positive whole number. `mode` is not a run field: when a
direction uses it, it is an ordinary label with no engine meaning. Every item start reads the
run settings: a full run refuses with `NoCapacity`, and a spent run raises with cause `Budget`
until its sender requests more and the owner extends it through the host's relayed `AddBudget`
act. The page, the brief and `work wait` show the same meter, and the journal holds every move
and operation.
