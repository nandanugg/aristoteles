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
The target is 120 seconds per row, with a 600-second cutoff. The shared model
stays under about 500 lines and each check stays under about 80.

The task line accepts `WrongTask` and `TooBig` as raises from Working. Raised
ends the modeled task. The sender decides how to re-split the work.
