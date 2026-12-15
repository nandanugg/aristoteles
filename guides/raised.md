# Raised work

Raised work stops the task until the owner and host decide how to proceed. The task line has
no move out of it except the ones below. Read the checked reason and evidence in the brief or
the page before deciding.

## Raising a task

If a task is too big, the cut contradicts the work, or other work interferes in a shared
checkout, report `{ attempt, reason: TooBig | WrongTask | Interference, evidence }` with
`work report` on the same command. Give a nonempty list of checked Quote or CommandOutput
evidence. Raised preserves the list and stops work.

## When review raises a finished result

The pipeline reads the task's evidence and records its assessment with
`work assess <token> <task-key> --on=<read> --file=assessment.yaml`. Write
`{ missed: Staff | Guidance | MovingArtifact, why }`. Explain the cause with the recorded breaks
and any relevant prior work. The raised brief also lists operation failures by kind across the
project's tasks and runs; repeated `Failed` operations of one kind are evidence for a guidance
fix at the task's tier, not only for a retry.

- **Staff** runs `work try-again <token> <task-key> --on=<read>` once per task. The task
  returns with the breaks and a fresh review retry count. On a second Staff miss, propose
  staffing with a stronger model for the role that did the work; give a reason in the staffing
  draft (work guide staffing). End the previous-model session before the owner accepts the Major change. The
  task's `automaticRetry` is an `Availability` tag: `Available` while that one automatic retry
  remains, then `Used`.
- **Guidance** submits the full direction with one applicable rule added or revised. Keep the
  rest of the direction intact (work guide task).
- **MovingArtifact** works from the artifact's current state and takes the same one automatic retry. On
  another miss, use the Staffing proposal route.

A failed operation is evidence like any other. The retry is a new operation that names the
failed handle in `previous`:

```yaml
# schema: Operation
kind: Publish
handle: site-publish-17
status:
  _tag: Failed
  evidence:
    - source: { _tag: Artifact, name: Site }
      observed: { _tag: Quote, file: publish.log, lines: { first: 4, last: 4 }, text: 503 from the origin. }
previous: { _tag: None }
```

A change is Major when the direction’s purpose (summary lead) changes, a stage, relation or role is added or removed, a stage changes role, a staff member is added, removed or changes model, or an artifact is removed; every other change is Minor.

The fresh reviewer of every reviewed proposal judges the change **Minor** or **Major** with its
findings. A **Minor** proposal is accepted by that review when it holds; a **Major** proposal waits
for the owner after the review with its reason. The engine refuses a Minor judgement when the
submitted values show a Major change. To submit the first fix, write
`{ line: Proposal, key: <proposal-key>, move: submit, input: { subject: { _tag: Fix, task: <task-key> }, value } }`
and run `work onboard submit <token> --on=<read> --file=fix.yaml`. The submitted draft goes to
fresh review. If the review or the owner sends it back, read the reason with
`work onboard show <token> <proposal-key>`, assess the task again, and submit a revised draft
with `move: submit` and `input: { value }` on the same proposal. If the assessment
changes the cause, the old draft is removed.

## A task and its chosen reviewer

A task names a stage for its worker role and the sender chooses its `reviewer` role (any role,
including the worker's own for self-review), served by AI staff. A break is ordinary review
feedback, not a raise: the reviewer reports `Breaks` with its evidence and the task returns
next or back by the normal review derivation (work guide live-work). A pass is `Done`; a fix is `back` with feedback, and
no fix relation is stored. The owner's choices here — take as is, drop, decide a Major proposal —
remain coordination decisions through the host's relayed acts; they never substitute for the reviewer's findings.

## The owner's choices

The sender can correct a `TooBig` or `WrongTask` raised brief with
`work send-back <task-key> --on=<read> --file=brief.yaml` and `{ summary, brief, why }`. The
owner tells the host, which relays `Back` with the owner's words, `summary`, `brief`, and
`why`. The correction replaces both the owner-facing Pyramid `summary` and the staff `brief`;
the owner reads the summary and staff read the brief.

The owner decides their raised and budgeted tasks in conversation with the host, which relays
the checked move with their words (work guide relay). To take a finished result as is, the host
relays `TakeAsIs` with the owner's `why`. As sender of the root task, the owner drops it
through the host's relayed `Drop` with `why` and, for a started task, `found`; the finding is
`{ _tag: Finished | NotStarted | Partly, evidence }`. The Project page shows a raised task as a
warning on the canvas and in its task view, read-only, and says to tell the host; it has no
take-as-is, drop, or add-budget control.

A direct drop of a started task carries the finding its attempt left and the observation it
rests on, with the same meaning as a report's `found`; the drop settles the attempt on that
finding; a `Serial` part with `needs: Finished` then proceeds
(work guide live-work). While an attempt is Working, the drop is a request: stop the
assignment first and run `work stopped "$ARISTOTELES_TOKEN" <task-key> --on=<read>
--file=found.yaml` from the read that showed the request; that file carries the finding. If
the session ends first, the task is dropped with no finding; its sender settles it with
`work drop <task-key> --on=<read> --file=found.yaml`, and the recorded reason stands.

## A spent run

A run that spent its budget is raised by the engine with cause `Budget`; it asks the owner and
keeps the run's attempt. The owner tells the host, which relays `AddBudget` with the added
`value: { tokens, minutes }` (work guide relay), and the run resumes: a parent returns to
Split and a leaf to Sent. Either field may be zero, but not both. The owner may also take a
retained result as is or drop the run through the host's relayed `TakeAsIs` or `Drop`.

## A complete assessment file

```yaml
# schema: Assessment
missed: Guidance
why: The brief did not state the required evidence.
```

## A complete finding file

```yaml
# schema: Found
_tag: Partly
evidence:
  - source: { _tag: None }
    observed: { _tag: Quote, file: notes.md, lines: { first: 1, last: 1 }, text: The first section is written. }
```

## A complete fix proposal

A Guidance fix submits the full direction with one applicable rule added or revised. A Staff
fix submits the staffing plan; a Contract fix submits the replacement contract. Write every
`summary` in Pyramid order (`lead`, then supporting `points`) and never open it by repeating
the item's own name; a `brief` is the staff instruction, and a relation's `handsOver` and
`expectsBack` are staff text too. This example fixes a direction:

```yaml
# schema: ProposalSubmission
line: Proposal
key: proposal:direction-fix
move: submit
input:
  subject: { _tag: Fix, task: task:example }
  value:
    _tag: Direction
    name: Publish a region
    summary:
      lead: Readers see the region with the evidence that supports it.
      points:
        - Each claim names its source.
        - The region stays unpublished until it is confirmed.
    brief: A direction with a scoped rule and an artifact.
    source: { _tag: Local }
    labels: [region]
    artifacts:
      - name: Site
        brief: The published region
        access: Write
        count: One
    stages:
      - name: Edit
        role: role:editor
        brief: Edit the region.
        where: { _tag: Project }
      - name: Confirm
        role: role:reviewer
        brief: Confirm the region before publishing.
        where: { _tag: Project }
    relations:
      - name: Send the edit
        from: Confirm
        to: Edit
        kind: Delegation
        summary:
          lead: Confirm hands the edit to the editor and expects the region back for a check.
          points:
            - The editor works only the declared region artifact.
            - The result returns with the evidence it rests on.
        handsOver: The accepted direction, its labels, and the declared site artifact.
        expectsBack: The edited region with the files and evidence its result rests on.
      - name: Return the edit for confirmation
        from: Edit
        to: Confirm
        kind: Completion
        summary:
          lead: Edit returns the region to Confirm for its check before publication.
          points:
            - Confirm checks the region against the pinned criteria.
            - A pass publishes it; a break returns it with feedback.
        handsOver: The edited region with the files and evidence its result rests on.
        expectsBack: The review outcome and any breaks with their evidence.
      - name: Confirm the region
        from: Confirm
        to: Edit
        kind: Completion
        summary:
          lead: Confirm returns the checked region to Edit.
          points:
            - Confirm checks the editor's deliverable.
        handsOver: The confirmed region and its review outcome.
        expectsBack: The region after any revision.
    standards:
      - _tag: Standard
        name: Evidence
        summary:
          lead: Every claim names the check and source behind it.
          points:
            - Tests show what the change does.
        brief: Report what the tests show.
        scope: { _tag: Everywhere }
        rules:
          - _tag: Rule
            name: Give the rationale
            brief: State why the change is needed.
            verification:
              _tag: Prompt
              question: Does the result explain why?
              source: { _tag: Quote, file: region.md, lines: { first: 2, last: 2 }, text: Explain why. }
            examples:
              holds: [{ _tag: MadeUp, text: A shorter queue keeps requests in order. }]
              breaks: [{ _tag: MadeUp, text: The queue changed. }]
            knownBreaks: []
```
