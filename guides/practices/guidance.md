# Place guidance at its tier

Guidance lives in the direction and its parts, not in the role or the task. The task pins an
accepted version and follows it; a change comes as a new version through review.

## A direction

A direction has a name, summary, text, source, ordered stages, and standards. Use
`{ _tag: Local }` for a local source. For company directions record the repository, merged
commit, and folder in a Company source. Each stage carries its name, role key, work, and
location (Project, File, or Passage).

Put the purpose of the whole result in the Direction, a check across parts in a Standard, and one independently failing condition in a Rule.

## Stages

Every stage names its role, its work, and where the result lives.
Stages are guidance for the whole result, in order. A task stores no stage slice; it delivers
the part of the stages its goal names.

## Standards and scope

A Standard's scope is `Everywhere` or `Where`; `Where` adds a role, or `None` for every role, and the context facts it applies to.
A Standard's scope names the role and the context facts it applies to.
Fact names are `System`, `Field`, `Language`, `Repository`, `Audience`, and `Output`.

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
_tag: Rule
name: Give the rationale
text: State why the change is needed. Reread guides/practices/guidance.md.
verification:
  _tag: Prompt
  question: Does the result explain why this change is needed?
  source: { _tag: Quote, file: docs/format.md, lines: { first: 8, last: 8 }, text: Explain why. }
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

A reopened task keeps its immutable Done artifact and the outcomes whose criteria did not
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
