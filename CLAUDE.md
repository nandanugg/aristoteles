# Aristoteles

## Review principles

- Read `plan/PRINCIPLES.md` before starting a round. Check the changes against
  it before marking the round done.
- The full suite checks the ruled vocabulary in `plan/types/CORE.md` §1,
  record and key rules, and the journal’s line tables.

## Only the current model and implementation are tested

- Keep the models in `core/model/` and run the simulator and TLC on its registered checks.
- Delete replaced modules together with their checks, mutants, fixtures, and replays.
- Keep the runtime and its tests on the current Project journal format.
- Run the registered witnesses against the current implementation. The journal opens
  only its supported format.
