# Review

## A fresh review

A submitted proposal or a reported result goes to a fresh child of the staff that serves the
reviewer's role. Run the command printed by `work wait` for your fresh child.

Quote exact passages in the reviewed file images. A task report gives one outcome for each
pinned prompt criterion printed by wait, with the complete pinned criterion in the outcome. A
Rule outcome keeps the complete pinned `rule`; a Standard or Direction outcome carries the
complete pinned `criterion` instead. The journal already has the command outcomes.

A result with no changed files is refused when the task pins a prompt criterion; raise the
work problem instead. A task with only Command rules stays reportable because its captured
output is the evidence.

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
