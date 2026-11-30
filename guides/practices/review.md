# Review

## A fresh review

A submitted proposal or a reported result goes to a fresh child of the staff that serves the
reviewer's role. Run the command printed by `work wait` for your fresh child.

Quote exact passages in the reviewed file images. A task report gives one outcome for each
pinned prompt criterion printed by wait, with the complete pinned criterion in the outcome. A
Rule outcome keeps the complete pinned `rule`; a Standard or Direction outcome carries the
complete pinned `criterion` instead. The journal already has the command outcomes. An
outcome's evidence is a Quote or a CommandOutput; a Quote names the file and lines, and a
CommandOutput must be the exact recorded command evidence.

A result with no changed files is reviewed on the review's command observations. A prompt
criterion quotes a reported file image, so it needs that file in the result; a task with only
Command rules stays reviewable because its captured output is the evidence.

A finding carries `{ text, evidence }` and names a problem the criteria do not cover.

```yaml
outcomes:
  - _tag: Holds
    rule: <the complete pinned prompt rule>
    evidence: { _tag: Quote, file: proposal.md, lines: { first: 1, last: 1 }, text: A shorter queue preserves order. }
findings: []
```

Use `Breaks` for a broken criterion; the engine checks the evidence and derives the next move.
Review assignment uses the reviewer's own available subagent slots when their allowance is
positive; when it is zero, the host serves the queue in journal order.

## A proposal review

Give one outcome for each built-in rule printed by wait. Copy the complete `rule` into each
outcome, and quote the submitted `proposal.json` at the stated lines. The owner decides
whether to accept the exact reviewed version.

Every built-in proposal rule names the practice file it enforces in its source. Its text names
the guide to reread, and the feedback on a break repeats that guide.

## Observation only

A review command only observes; it never changes the target. Read-only credentials are the
app's guarantee, and the runner does not try to detect a change
(guides/practices/live-work.md). Commands whose output the review cites are re-observed every
time; an observation is a receipt of its moment and is never reused.

## Grouped and reused reviews

Waiting reviews are grouped under their parent in the guidance tree, across tasks, and one
group takes one fresh child. The child's assignment covers every member: wait prints every
member's own facts and one review command, and the file carries `members` with one
`{ task, facts }` per member. Each member's facts cite that member's own result, never a
sibling's. A single task's `facts` is a group of one. A group report is all or nothing: every
member's facts are required, so a file that names only some members is refused. A member with a
requested stop gets the stop command under the same group credential. Stopping a later member
keeps the group's review for the rest; stopping the head ends the group's assignment, and the
remaining members return to the queue together at the group's place for a fresh review.

A Done outcome is reused on a recheck, a serial reuse, or a parent review only when the file
image it quotes is unchanged (the same hash). A command observation is never reused: re-run
the command and cite the new output. A reused quote that no longer resolves to the same image
is re-observed, not passed on empty artifacts.
