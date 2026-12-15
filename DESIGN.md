# Project implementation

The `work` CLI and the Project page use checked schemas from
[`core/schema/project.ts`](core/schema/project.ts). Commands, host relayed acts, and page
submissions supply a line, a move, checked input, and a read position. Task, Proposal, and
Question submissions carry a key directly, and a Question also carries its owner.
The engine establishes actor authority from the owner terminal, the bound host
session, or a live staff session and review assignment. The journal records a
staff act under the session key and checks that exact lifetime during replay.
The Project page is read-only after onboarding: it shows what waits on the owner
and says to tell the host, who relays the owner's checked Act. Onboarding keeps
the page's one **Accept and activate** button, and the host may relay `Start`
for the same acceptance and activation.

## Journal

The SQLite Project journal stores ordered events using the same line fields as
submissions. Each write reads the current projection inside a transaction, checks
the actor and read position, and appends the event. Consequences on other lines
have their own events in the same transaction. Activation appends Project.next
after Session.next. Retirement appends Task.restart and the Task or Proposal
review releases it triggers. Staffing and responsibility acceptance appends
Project.apply. The fold applies one line's move per event.
CLI and page views derive their next steps from that projection. The page loads a
snapshot and reads later events by position to stay current through reconnects.

## Lines

The folder's shared guidance store owns directions, roles and staffing; every project
follows the latest versions and reads roles and staffing through that snapshot. The
opening roles and staffing seed the first project's folder and a later project opens
straight to Started with no onboarding. Staff reference roles by key and subscriptions by key;
sessions keep the assignments they started with.

- A submitted proposal after onboarding goes to a fresh reviewer who reports findings
  and a Minor or Major change-size judgement. A held Minor change is accepted by
  that review; a held Major change waits for the owner, who decides through the
  host's relayed `Accept`, `SendBack`, or `Remove` with their words. The page shows
  a waiting proposal as its change only. An onboarding proposal goes straight to
  the owner behind activation. Settings is the owner's own accept through a
  relayed `Settings`. An answered Question belongs to its staffing draft and
  closes when the draft advances. Each Project, Proposal, or Task keeps its own
  question map. A question move addresses the owner and the question’s key within
  that map.
- The Act line has one move, `relay`, which applies the owner's checked move at
  once and leaves the act `Applied`. There is no asked or declined act; every
  owner step after onboarding is a relayed act.
- Accepted staffing assigns every role, with session limits per subscription and
  subagent capacity per staff. The journal reserves a Starting session before
  spawn. Its pane proves authority to become Live and reads its roles’
  responsibilities and the current accepted directions. The printed wait
  command uses the session’s start position to continue when no act has been
  recorded yet. Paused sessions hold their work and slots through a reset. Ended
  sessions release both after the provider confirms the process has stopped. To
  move a paused staff assignment, the host first ends the session with `work session end`.
- The Project moves through Onboarding, Activating, RollingBack and Started. A later project in
  an onboarded folder opens straight to Started. Onboarding has one acceptance: Project.next,
  from the page's button or a relayed Start, accepts every waiting onboarding draft, enters
  Activating and approves the instruction files and declared artifacts implicitly. A rollback
  returns it to Onboarding. A project has no end.
  Activation pins the approved instruction inventory and binds one acknowledged
  host. The host binding comes from the live staff session. Activating.next enters
  Started, so activation starts work with no further owner step. Recovery reconciles launch
  material and file markers against the journal.
- The host sends a leaf task with accepted versions pinned. A staff report can
  record a result or raise a problem such as WrongTask. The engine records command
  outcomes, and a fresh reviewer supplies the assigned prompt evidence. Checked
  outcomes determine completion, retry with feedback, or Raised. The pipeline
  assesses a raised result and can retry a staff miss once. A repeat staff
  miss can lead to a Staffing proposal. An applicable rule change goes through
  a Direction proposal. The owner keeps a finished result with a reason or drops a raised
  task as its sender through the host's relayed `TakeAsIs` or `Drop`; a spent run extends
  through the relayed `AddBudget`.
- A sender can split before sending or revise a sent or raised brief. The
  partition splits the work by meaning and deliverable and opens a journaled
  task for each new part. An assignee can raise TooBig before or during work. Serial
  parts wait for their predecessors to finish. Joining parts and moving
  boundaries preserve active and completed work and leave replaced parts in
  history.

## Adapters

The CLI and loopback page use the same submission and projection contracts.
The local adapters own process launches, credential delivery, command capture,
and instruction-file changes. Credentials stay in private launch and session
material. Journal events and page responses carry only the state required for
review and coordination.

The [Project model](core/model/README.md) checks the registered transition
properties. Conformance witnesses replay success, fault, and mutant paths
against the current journal, including its browser projection.
