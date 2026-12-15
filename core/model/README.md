# Project model

The model covers the task and review lines, staff sessions and capacity, questions,
owner acceptance, project settings, and activation. The checks in [the registry](checks/registry.tsv)
exercise those paths with a matching mutant for each safety property. A file that
carries two independent claims names each claim in its own registry row, so the
registered `<name>Mutant` falsifies exactly the row's claim. Each check imports its
transitions from [lines](lines.qnt), [people](people.qnt), or
[activation](activation.qnt); a split row imports the shared case. Page catch-up is bounded by `pageCatchUp`. The wait line is the
`waitLine` module in [lines](lines.qnt); the dead-end checks import it instead of copying
the table.

`settingsAccept` covers the owner's direct `Drafting.accept` on a Settings draft: only a
Settings draft after activation is admitted; another subject or an onboarding draft is refused.
Its guard is `settingsAcceptGuard`.

`onboardingAccept` covers Accept and activate: every waiting onboarding draft is accepted and
the project leaves Onboarding in one append, never partial acceptance while the project stays
Onboarding. Its guard is `acceptsTogether`; the mutant lets one draft be accepted alone.

`sessionCheck` covers the Session check self-loop: a staff check is recorded only on a Live or
Paused session and never on Ended. Its guard is `lineGate`; the mutant records a check on Ended.

`majorRouting` covers the judged size routing a fresh proposal review: a Minor change is
accepted by its review when it holds, while a Major change waits for the owner and never
auto-accepts. Only a Major review reaches WaitingForOwner, and any acceptance of a Major
change is the owner's own. Its guard is `majorGuard`; the mutant routes every held change as
Minor and lets a Major change auto-accept.

`fixJudgement` covers the owner-returned Major no-downgrade rule: once the owner sends back a
Major change, its next review must be Major. Its guard is `noDowngrade`; the mutant lets the
returned change be resubmitted Minor and accept without the owner. The model allows at most
two versions so it stays finite. The AI task review's duplicate and stale guards (`oneReview`, `current`) are carried
by `reviewSlot`, which assigns a slot once and refuses a finished child that is not the live run.

`relayedAct` covers the direct relay: the host records the key and move, and applies that
move to that key once, with no ask, decline or risk phase. A forged, duplicate, stale, late
or infeasible relay is refused and leaves the recorded and applied domain unchanged. Its
guard is `moveGuard`; the mutant records one move and applies a different one.

- `bun run spec:check` checks the models and exercises the good and mutant instances
  with the Quint simulator.
- `bun run spec:tlc` explores the same finite instances with TLC. The good instance
  must finish within its registry budget with no violation. Its mutant must produce
  a counterexample.
- `bun run spec:conformance` replays the registered success, fault and mutant
  witnesses against the Project journal implementation.

Each check defines or imports `init`, `step`, `Safety`, `Success`, and `Fault` in a
shared case. The mutant removes one guard. Use `ONLY` with an extended regular
expression to select registry rows, and `OUT` to choose the log directory.
The expected time is 120 seconds per row, with a 600-second cutoff. A run over its expected time fails. The shared model
stays under about 500 lines and each check stays under about 80.

The four shared task answers live once in the `derivation` module of [lines](lines.qnt):
which attempt is unsettled and which one a report or a drop must account for (`ownUnsettled`,
`observe`, `drop`, with one `settled` predicate), who owes the next move and whether a move is
possible (`defaultOwed`, `parties`, `possible`), whether a Sent part may start (`admission`,
`observationWait`, `mayStart`), and why it waits (`wait`). The `derivationUnsettled`,
`derivationOwes`, `derivationAdmission` and `derivationWait` checks import that module and walk
their case tables; each has one mutant that flips one mechanism flag (`settlesFound`,
`settlesRetained`, `requestedOwesNone`, `resultNeedsDone`, `queueBlocks`). `core/derived/project/replay/
derivation-conformance.test.ts` replays every state of those 12 witnesses against the code,
and the high-risk transition replays call the same `expectConsistent` helper after each move.
`partOrder`, `contractAdmission`, `settledDrop`, `settledSent`, `unsettledAttempt`,
`restartUnsettled` and `unsettledFinding` import the same module; only their named mechanism
guards remain. `WReady` means no staff-session block, not that nobody owes a move.

The task line accepts `WrongTask` and `TooBig` as raises from Working. Raised
ends the modeled task. The sender decides how to re-split the work.
