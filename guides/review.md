# Review

## A fresh review

A reported result, or a proposal submitted outside onboarding, goes to a fresh child of the
staff that serves the reviewer's role. An onboarding proposal has no fresh child: the drafts
wait for the owner behind the single **Accept and activate** step, or a relayed `Start`. Run
the command printed by `work wait` for your fresh child. A review judges one deliverable
against the artifact it names; the direction declares both.

A task names a `stage` for its worker role and the sender chooses its `reviewer` role (any
role, including the worker's own for self-review), served by AI staff. A pass moves the task to
`Done`; a fix is `back` with feedback, with no fix relation stored. The owner reviews guidance
proposals, never Task results: a hold or a break on a result is the reviewer's.

Before reviewing work from a different model, read and update
`.aristoteles/characteristics/<own-model>-to-<other-model>/` (work guide live-work); the review
wait prints the exact folder paths.

Quote exact passages in the reviewed file images. A task report gives one outcome for each
criterion printed by wait, with the complete pinned criterion in the outcome's `criterion`
field: a Rule or a Standard, Direction or Contract criterion. The journal already has the
command outcomes. Task evidence is `{ source, observed }`: `observed` is a `Quote` (file and
lines) or a `CommandOutput` (the exact recorded command evidence), and `source` is
`{ _tag: None }` for this review's own observation, `{ _tag: Part, task, doneIn }` when it cites
a part's captured result, or `{ _tag: Artifact, name }` when the task names an artifact; a
citation from another artifact is refused. A command outcome's evidence observes a
`CommandOutput` with source `{ _tag: None }` or `{ _tag: Artifact, name }`, never a part.

A result needs no files. A prompt criterion is judged from a quoted file image when the result
reports one, and from the review's recorded command output when the criterion's command proves
it; either way the evidence comes from this review's own observation, so report no file you do
not need.

A note carries `{ text, evidence }` and names a problem the criteria do not cover.

## A ticket over several artifacts (Shape C)

A live-runtime ticket reviews one deliverable over a multi-repo artifact set. Each part reads or
writes its own artifact, the outcomes cite the artifact they observed, and the operations the parts
started are part of the evidence. Every task's reviewer is the sender's chosen role, stored on the task, and is a role served by
AI staff.

## Carried results in a run

A run's parent collection contains the generated parts for changed items and the carried Done
results of unchanged items. The review sees both sets; a quote may cite a carried result's file.
A carried item keeps the review it already passed, so the parent cannot return it: a `Breaks`
outcome that cites a carried result is refused. Cite a break in the changed work, or raise the
run itself with a note.

The result's operation list is part of the evidence. A `Failed` operation carries the evidence
that failed, and a `Succeeded` one carries the handle of the effect that now stands. Judge the
failure's evidence like any other claim; do not ask the worker to redo a succeeded operation.

```yaml
# schema: TaskReviewFindings
outcomes:
  - _tag: Holds
    criterion:
      _tag: Rule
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
    evidence:
      source: { _tag: Artifact, name: Site }
      observed: { _tag: Quote, file: result.md, lines: { first: 1, last: 1 }, text: A shorter queue preserves order. }
notes: []
```

A group file wraps one findings set per member:

```yaml
# schema: ReviewSubmission
members:
  - task: task:example
    findings: { outcomes: [], notes: [] }
  - task: task:example-report
    findings: { outcomes: [], notes: [] }
```

Use `Breaks` for a broken criterion; the engine checks the evidence and derives the next move.
A role in the reviewer staff's `subagents.roles` is worked by children running
`subagents.model`, bounded by `subagents.count`; every other role is worked by the staff
itself. When a role has no available subagent slot, the host serves the review queue in
journal order.

## A proposal review

A fresh proposal review judges every reviewed proposal kind except a Settings change. Give one
outcome for each built-in rule printed by wait, including the F1 change-size rule, copy the
complete `criterion` into each outcome, and quote the submitted `proposal.json` at the stated
lines. A proposal review's quote is a plain Quote: unlike task evidence it carries no `source`
field. The proposal review file carries `{ findings, risk }`, where `findings` is the review findings and
`risk` is the fresh reviewer's change-size judgement: `{ _tag: Minor }` or
`{ _tag: Major, why }`.

The change-size rule:

> A change is Major when the direction’s purpose (summary lead) changes, a stage, relation or
> role is added or removed, a stage changes role, a staff member is added, removed or changes
> model, or an artifact is removed; every other change is Minor.

So standards, rules, scopes, brief and summary-point wording, an added artifact, a contract
between parts, and a fix within those are Minor; a changed direction purpose, an added, removed
or renamed stage (remove plus add), an added or removed relation or role, a stage changing
role, an added or removed staff member or changed model, or a removed artifact is Major. The
engine refuses a Minor judgement when the submitted values show a Major change (for example a
changed summary lead, a removed stage, a stage changing role, a staffing model change, or a
removed artifact).

When the review holds a Minor proposal, that review accepts it: the proposal moves to
`Accepted` with no owner step. When the review holds a Major proposal, it moves to
`WaitingForOwner` with the review findings and the Major reason. The pipeline shows a proposal
waiting for the owner as its change diff only, with no accept, send-back or remove control. The
owner decides
in conversation with the host, which relays `Accept`, `SendBack` with their words, or `Remove`
with their words (work guide relay). A broken review sends a revised draft back to its proposer; a
changed version goes through fresh review again. Settings stays the owner's own act through a
relayed `Settings` after activation.

Every built-in proposal rule names the practice file it enforces in its source. Its text names
the guide to reread, and the feedback on a break repeats that guide.

## Observation only

A review command only observes; it never changes the artifact. Read-only credentials are the
app's guarantee, and the runner does not try to detect a change
(work guide live-work). Every Command criterion is re-observed for each review and
recheck; an observation is a receipt of its moment and is never reused.

## Grouped and reused reviews

Waiting reviews are grouped under their parent in the guidance tree, across tasks, and one
group takes one fresh child. The child's assignment covers every member: wait prints every
member's own findings and one review command, and the file carries `members` with one
`{ task, findings }` per member. Each member's findings cite that member's own result, never a
sibling's. A single task's `findings` is a group of one. A group report is all or nothing: every
member's findings are required, so a file that names only some members is refused. A member with a
requested stop gets the stop command under the same group credential. Stopping a later member
keeps the group's review for the rest; stopping the head ends the group's assignment, and the
remaining members return to the queue together at the group's place for a fresh review.

A Done outcome is reused on a recheck, a serial reuse, or a parent review only when the file
image it quotes is unchanged (the same hash). A command observation is never reused: every
Command criterion runs again for the new review and its new output is the evidence. A reused
quote that no longer resolves to the same image is re-observed, not passed on empty results.

A parent never runs commands. When its break cites a part's `CommandOutput`, it names that
part's exact Done result in `source: { _tag: Part, task, doneIn }` and repeats the bytes that
part's review captured in `observed`; wait prints that `source` beside the observation. This
cites the part's recorded receipt, not a new observation of a Command criterion (the parent
has none). Rerunning the command and citing new bytes proves nothing for the parent, and
leaving `source` out is refused.
