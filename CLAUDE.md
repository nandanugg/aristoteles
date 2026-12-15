# Aristoteles: builders' guide

This guide is for agents that maintain and develop Aristoteles. `AGENTS.md` is a symlink to this
file. Agents that *use* Aristoteles to do project work read `work guide` (`guides/`) and the skill
(`skills/aristoteles/SKILL.md`) instead. Do not copy those topics here.

Aristoteles coordinates project work between one owner, a bound host session and AI staff, across
providers. Every act is a checked move on a line, appended to one SQLite journal. The `work` CLI and
the local Project page read the same journal through the same types.

## Principles

Read [docs/principles.md](docs/principles.md) before every change, and check the change against it
before calling it done. Its first section is the rule most often broken:

1. **Search** what exists: `docs/names.md`, the line tables, the generic shapes, the derived
   questions, and the existing flows.
2. **Reuse** it if it fits.
3. Otherwise **extend** a union, or parameterize a generic shape.
4. Only then **propose** something new, and **stop** for the maintainer's ruling.

Never add a parallel type, a second copy of a fact, a `next` self-loop for a different act, a
wrapper type, or a new word for an existing idea.

## The flow

```
 submission (CLI `work`, HTTP, page)        read position + line + key + move + checked input
        │
        ▼
 core/actions ── authority (owed Party) ── stale read check ──► refusal (tagged)
        │
        ▼  one transaction
 journal (src/store) ◄── consequences on other lines: explicit moves (core/state/required-following.ts)
        │
        ▼
 fold (core/state) ──► Project projection
        │
        ▼
 derived questions (core/derived/project): unsettled? who owes? may it start? why does it wait?
        │
        ▼
 views: `work` next step / `work wait`, Project page (adapters/web/app)
```

### Lines

Each line is a table of `state -> moves -> to-states`. Each move has a checked input and an owed
`Party`. The tables live in `src/domain/project/events.ts`, built with `line` and `protocol` from
`src/domain/project/lines.ts`. Some moves are submitted under another name: the task's Sent `raise`
is submitted as `tooBig`, its Working `stop` (for a sender drop) as `drop`, and the task's and
proposal's Reviewing `next` as `review`.

| Line | States | Moves |
| --- | --- | --- |
| Project | Onboarding, Activating, RollingBack, Started | `open`, `next`, `apply`, `back` |
| Task | Sent, Working, ReadyToReview, Reviewing, Done, Split, Raised, Requested, Dropped | `open`, `next`, `split`, `drop`, `stop`, `raise`, `track`, `restart`, `recheck`, `assign`, `release`, `back`, `joinParts`, `redistribute`, `assess`, `tryAgain`, `applyFix`, `addBudget`, `takeAsIs`, `stopped`, `close` |
| Session | Starting, Live, Paused, Ended | `open`, `next`, `cancel`, `check`, `report` |
| Question | Open, Answered, Dropped | `open`, `answer`, `drop` |
| Proposal | Drafting, Reviewing, WaitingForOwner, Accepted, Removed | `open`, `submit`, `assign`, `release`, `next`, `sendBack`, `accept`, `remove` |
| Act | Applied | `relay` |

The Proposal line's `accept` leaves `Drafting` directly only for a Settings change after
activation; every other accept leaves `WaitingForOwner`. A fresh proposal review judges the
change Minor or Major: a held Minor proposal moves `Reviewing.next` straight to `Accepted`, and
a held Major one moves to `WaitingForOwner` with its reason. Onboarding runs once per folder:
`open` goes to `Onboarding` for the first project and straight to `Started` for a later project
on the folder's latest guidance; `Onboarding.next` accepts every waiting onboarding draft and
enters `Activating` in one transaction. `Activating.next` confirms activation and enters
`Started`, starting work with no further owner step. The Act line has one move, `relay`, which
applies the owner's checked move at once and leaves the act `Applied`; there is no asked or
declined act.

### The flows to reuse

- **Approval.** A proposal (Direction, Staffing, Role with `change: Added | Edited | Removed`, Settings, Contract or Fix) is drafted and
  submitted. Onboarding drafts wait for the owner behind one acceptance: the page's one control,
  **Accept and activate**, or a host-relayed `Start {}` recording the owner's words, accepts
  every waiting onboarding draft and activates in one transaction, with artifacts and
  instruction files approved implicitly. After activation a fresh reviewer reports findings and a
  Minor or Major change-size judgement for every reviewed proposal, except a Settings change,
  which is the owner's own `accept` of its draft through a relayed `Settings` with no submit or
  review. A held Minor proposal is accepted on its review; a held Major proposal waits for the
  owner. The page shows a waiting proposal as its change only, with no accept/send-back/remove
  control: the owner decides at the host, which relays `Accept`, `SendBack`, or `Remove` with
  their words. Acceptance appends `Project.apply` in the same transaction.
- **A version change.** A new direction version is judged by its difference from the version
  before, which includes added and removed artifacts (`src/domain/project/guidance.ts`). Every
  project follows the folder's latest versions: the active artifact set is those declared by
  the latest accepted directions. Work that depends on a changed rule or a removed artifact is
  rechecked (`core/state/guidance-changes.ts`).
- **Role removal.** A `Role` proposal with `change: Removed { role, why }` is always Major and is the
  next version of that role's shared guidance item, so it applies folder-wide. Host and Pipeline
  cannot be removed. Removal is allowed while work runs: existing tasks at the removed role still
  finish, move and review, with `roleOf` resolving active work, then removed work, then
  Host/Pipeline, and `rolesOf` listing active roles only. `Roles.removed` keeps the removed role
  record; admitted roles and new sends (root task, part, stage or reviewer) exclude it with
  `InvalidInput`, and a new Direction cannot name it. Staff keep serving the removed role until
  its current work ends, and a later Role proposal (`change: Added`) may add the same role key back.
- **A person confirming.** This is a proposal waiting for the owner (a Major change, or an
  onboarding draft behind activation): the owner reviews guidance, never Task results. A task
  names its stage for its worker role and stores the reviewer role the sender chooses (any
  role, including its own for self-review); relations impose no completion count, and the
  reviewer is always a Role. There is one person, the owner, and no other identity. The page
  takes no owner decision after onboarding, only browser-local display preferences (theme,
  animation, and sound on alerts); owner steps go through the host's relayed acts (`Answer`,
  `Drop`, `AddBudget`, `TakeAsIs`, `Remove`, `Start`, `Accept`, `SendBack`, `Back`, `TryAgain`,
  `Settings`, `Split`, `Usage`, `Activation`) and apply at once, with no separate owner terminal.
- **Waiting.** A part's wait is a `WaitReason` (`src/domain/project/task-tree.ts`). The owner's own
  waits are listed in `core/derived/project/owner-waits.ts`; the page shows them on the project
  cards and raised task cards, read-only; the owner answers through the host.
- **A failure.** The staff member `raise`s with a reason. The pipeline assesses the raise. The
  sender or owner then fixes it: `back`, `split`, `applyFix`, `tryAgain`, `addBudget`, `takeAsIs`
  or `drop`.
- **Work.** The host opens a task, which is either Sent or Split. Staff take it (Working), report a
  result (ReadyToReview), and the engine records command outcomes. A fresh reviewer judges it
  (Done, or `back` with feedback). Split parents collect their parts' results.
- **Runs and budget.** A root task whose direction declares a `Run` carries a budget (tokens and minutes, each a
  `limitOf`), a concurrency limit and a basis (`src/domain/project/budget.ts`). A spent run raises
  `Budget`. Raising the limit is the owner's `addBudget`. A Working task is first asked to stop.
- **Staff.** A staff member (`src/domain/project/staff.ts`) is one session on one model. Its roles
  are its responsibilities, one staff member per role; subagents are an ability (count, model and
  a subset of its own roles), never staff. The host tests a staff member before it enters
  staffing: a staff check (`Started`, `Answered`, `Watched`, `Stopped`, `Metered`) is a recorded
  fact, and staffing with no passed check is refused. Its optional `brief` is a custom
  instruction printed into every session it starts. A working or reviewing session is told to
  read and update `.aristoteles/characteristics/<own-model>-to-<other-model>/` before it
  interacts with a different model (`adapters/words/project.ts`).
- **Sessions.** A session goes Starting, then Live, then Paused or Ended. A Paused session holds its
  work. Work moves only after the session has Ended and its process has stopped.

## Sessions and the runner

A session's address is a tmux `Pane` or a T3 Code `Thread`. One project runs every session on
one runner, derived from the host session's address tag; `work session start --project=<name>` picks the runner
from where it runs (`T3CODE_THREAD_ID`, else `TMUX_PANE`) and refuses with
"Run this from a T3 Code thread or a tmux pane." The seam is `adapters/live/runner.ts`: one
mapped record with `Pane` and `Thread` jobs for spawn, observe, stop and cleanup. The T3 Code
calls are pinned in `adapters/live/t3-contract.ts`; `t3` resolves from
`~/.t3/runtime/service-state.json`, the newest `~/.t3/runtime/versions/<v>/t3`, then PATH.
A T3 staff thread gets its token, session and nonce in a private chmod-600 launch file under
`.work/<name>/project-runs`, named by its first prompt. A thread's end is the existing cooperative
stop: `Working.stop` asks, the staff confirms `stopped`, and aristoteles records Ended after
`t3 thread show --json` reports `activeRunId` null, `pendingRequestCount` 0 and settled. Usage
for a thread comes from `~/.t3/userdata/statev2.sqlite` and the native Claude transcript or
Codex rollout, read by `adapters/live/usage-store.ts`; `work doctor` checks the resolved `t3`.
Provider quota (Claude OAuth usage endpoint, Codex rollouts, T3 provider state) is a live,
best-effort read by `adapters/live/provider-quota.ts` with the shared `Quota`/`Provider` types
in `core/derived/project/quota.ts`; it is never stored in the journal.
Staff liveness is a local record beside the journal, one private JSON file per staff session
under `.work/<name>/liveness` (`adapters/live/liveness.ts`); it is never journaled and changes no
journal format version. `work ping` touches the authenticated staff session’s `at` without
writing the journal or changing its read position, any staff `work` CLI act also counts as
activity, and while working a staff runs `work ping` about every minute as part of its work, not
a shell loop; `core/derived/project/liveness.ts` derives `StaffLiveness` (`Waiting`, `Active`,
`Quiet`, `Gone`) from the record, the journal’s session acts and the runner observation.
A staff, host or review `work wait` is long-running while nothing is due: it prints its waiting
lines, records its process id in that session’s record (`Waiting`; checked only on the same
machine, a remote T3 thread judged by its thread), clears it on return and signals, and returns
when a due step or applicable event arrives or the session retires. The host and owner waits
print warnings for `Quiet` (check that staff) and `Gone` (stops answering) from the same
derivation, probing the runner only when `observationDue` allows; the owner wait returns at once
and records no staff pid.

## Where things live

- `src/domain/project/`: the checked Effect schemas, the line tables (`events.ts`, `lines.ts`) and
  the shared pure functions (`budget.ts`, `guidance.ts`, `artifacts.ts`, `task-tree.ts`, `version.ts`,
  `proposal.ts`).
- `core/schema/project.ts`: the one schema entry point that the engine and the page import.
- `core/actions/`: submissions, which check authority and read position, then commit.
- `core/state/`: the fold (`project.ts`, `task.ts`), history (`history.ts`) and the required
  following moves (`required-following.ts`).
- `core/derived/project/`: the derived questions: `next-step.ts`, `waits.ts`, `owner-waits.ts`,
  `usage.ts`, `quota.ts` and `review.ts`. Model conformance replays are in
  `core/derived/project/replay/`.
- `core/model/`: the Quint models (`lines.qnt`, `people.qnt`, `activation.qnt`), the checks
  (`core/model/checks/` and `core/model/checks/registry.tsv`) and the runners (`spec.sh`, `tlc.sh`,
  `run-checks.sh`). See `core/model/README.md`.
- `src/store/`: the SQLite journal, locks, the shared guidance store (`guidance.ts`,
  `.aristoteles/guidance.db`, `GUIDANCE_FORMAT`) and the journal format (`schema.ts`).
  `src/domain/project/version.ts` is the reference-only `Version`; the shared guidance
  snapshot lives beside the projection, never in the journal as copies, and roles/staffing are
  read through it.
- `adapters/cli/`: the `work` commands. `adapters/web/`: the HTTP server and the Project page
  (`adapters/web/app/`). `adapters/web/app/work-shell.ts` is the work page shell (onboarding,
  live work view, projects page, sidebar drawer, task/stack/terminal modals, liveness, usage,
  alerts and the lost-connection banner). `adapters/web/app/project-main.ts` renders that shell
  for every route.
  `adapters/live/`: the runner seam (`runner.ts`, `t3-contract.ts`), tmux
  sessions and T3 Code threads, launches, markers, usage reading and provider quota readers.
  `adapters/words/`: the shown wording.
- `guides/`: the end-user topics and their registry (`registry.ts`). `skills/aristoteles/`: the
  end-user skill.
- `docs/names.md`: the ruled vocabulary. `docs/principles.md`: the rules above.
  `DESIGN.md`: an implementation overview.
- `test/`: end-to-end tests (one per page screen and per `work` command group) and the guide
  checks. Unit tests sit beside their code; see Test layers.
- `plan/`: private planning material. It is gitignored, and nothing under it may be tracked.

## Before you change anything

- **New or renamed state, move, tag or field.** Follow the four steps. A name needs a ruling in
  `docs/names.md` first; the name gates compare that table with the code.
- **A line edge.** Change the table in `events.ts`, the `derivation` module and `waitLine` in
  `core/model/lines.qnt`, and the derivation replay traces together. Update the Lines table in
  this file.
- **A new claim.** Add a small Quint check with one claim, one guard and one mutant that removes
  that guard. Register it in `registry.tsv`, and make sure `run-checks.sh` runs that mutant. Keep a
  check under about 80 lines and the shared model under about 500. Drive conformance through real
  moves, not hand-built states.
- **A record or event shape.** Bump `PROJECT_FORMAT` in `src/store/schema.ts`. The old format is
  refused and there is no migration.
- **The page and the engine** share the types in `core/schema/project.ts`. A relayed act must
  exist for every step the owner owes; a move the host cannot relay is a dead end. The page is
  view-only after onboarding: no form, no decision control, and a watch-only terminal. Its only
  control is **Accept and activate** during onboarding.
- **Text for people and for staff.** Text written for the owner is a `Summary` (`lead` and
  `points`, in Minto's pyramid order); text written for staff is a `Brief`. Never put one where
  the other belongs (`src/domain/project/values.ts`).
- **Deleting code.** First list its features as replaced or not yet ported, and never drop an
  unported one. Delete replaced code together with its checks, mutants, fixtures and replays.
- **Guides.** If you change what an end user does, update the topic in `guides/` and keep the
  registry checks passing.
- **Privacy.** Never write the names of private projects that use Aristoteles in a tracked file.
  The maintainer runs a private-name check before every push.
- **Pushing.** Agents never push. Commit one concern per commit; the maintainer pushes.

## Test layers

Each claim is proven once, in exactly one layer. A **claim** is one sentence about behaviour; a
test proves one claim, so a name that joins two claims with "and" is two tests. A **submission** is
one call into `core/actions` (directly, through the `work` CLI or through the page) together with
everything that call commits in its one transaction, including its required following moves.

To pick the layer, ask these questions in order and stop at the first yes:

1. **Can a type make the bad value impossible to write down in our own code?** Then it is a
   **type**: a union, a brand or a required field, checked by `bun run typecheck`. Write no test
   for it. "Every variant is handled" is also a type: map over the union with an exhaustive
   `Record` or `match`, so the compiler fails on a missing one; a hand-written list of variants
   is not exhaustive and is replaced. Values from outside (the store
   file, the wire, CLI arguments, a T3 reply) cannot be typed away: their decoder's refusal is a
   **unit** test (step 3).
2. **Is the claim about what happens because two or more submissions, or two actors, come in some
   order?** (Ordering, a stale read, a retry, a duplicate, a crash between steps, a race.) Then it
   is a **model check** in `core/model/checks/`: one claim, one guard, one mutant that removes the
   guard, a row in `registry.tsv`, and generated traces. The engine side is proven by the
   **bridge**, never by a hand-built scenario. Submissions that only set up the starting state do
   not make a claim a sequence claim. The test: would the asserted result change if the earlier
   submissions came in another order, twice, or interleaved with another actor's? If yes, it is
   step 2. Ordering inside one submission is not a sequence.
3. **Is it about one submission, one function, one adapter, one decoder, one wording or one page
   control?** Then it is a **unit test**, in a file beside the code it tests. It may set up state
   with any number of submissions, but it asserts on the result of one only; a test asserting on
   several results is split, one claim per test. A plain constant needs no test.
4. **Is it only that a whole page screen or a `work` command group runs at all, end to end?** Then
   it is an **end-to-end** test in `test/`: one per page screen and one per command group, as a
   smoke test. A test that runs the CLI or the page but asserts one particular text, refusal or
   control is a unit test of that function, and calls the function, not the binary. `test/` holds only end-to-end tests and the guide checks; a unit test there is moved
   beside its code.

Two more layers are fixed, not chosen:

- **Bridge:** the tests in `core/derived/project/replay/` that take the model's own witnesses
  (traces in `core/derived/project/replay/traces/` or the registered check fixtures) and check
  that the real code gives the same answers and accepts the same moves, together with their own
  mutant rows that prove the comparison catches a drift (for example
  `core/derived/project/replay/derivation-conformance.test.ts`). A test that builds its own
  sequence of submissions is not a bridge.
- **Structure checks:** tests that read the source, not run it: the name gates, principle probes
  and architecture checks. They live in `src/domain/principles.test.ts`,
  `src/domain/architecture.test.ts`, `src/domain/architecture-probes.test.ts`,
  `core/architecture.test.ts` and `test/agent-guide.test.ts`. A source-shape check found in any
  other file is moved into one of these; a test that mixes a source-shape check with behaviour is
  split. Keep them.

Rules:

- Name a test after the claim it proves, never after a round, a brief or a bug. A bridge test is
  named by its model check and witness kind (success, fault, mutant).
- Do not prove a claim again in a second layer. If a model check owns a sequence, delete the
  hand-built replay of it.
- Before deleting a test, write down each claim it proves and the test or check that now owns it.
  A claim with no other owner gets a model check or a unit test first, in the same round.

## Commands

- `bun run typecheck`: the engine and page typechecks.
- `bun run test`: the full suite, including the name gates, principle probes and this guide's
  test.
- `bin/suite`: one full suite run at a time machine-wide, cached by the worktree's tree and the Bun
  version. A cached pass is reused, a cached fail is rerun, and `--fresh` forces a run.
- `bin/suite --changed [<base>]`: the tests that transitively import the files changed since the
  merge-base with `main` (or `<base>`), plus the gate tests when a gate input changed. It takes no
  lock, so workers run it instead of the full suite.
- `bun run spec:check`, `bun run spec:tlc` and `sh core/model/run-checks.sh`: the models, their
  checks and mutants; a check over its expected seconds fails the run.
- `bun run spec:conformance`: the model witnesses replayed against the journal.
- `work guidance list` and `work guidance show <kind>/<name>`: read the shared guidance store.
  Onboarding runs once per folder; a later project opens straight to `Started` on the latest
  versions. An accepted change appends the next store version and a sync before a submission
  read follows the latest.

## Keep this guide current

Any change to a flow, a line move or state, a path named here, or a principle updates this file,
or `docs/principles.md`, in the same commit. `test/agent-guide.test.ts` checks that:
- `AGENTS.md` links here;
- every backticked repo path in this file exists;
- every line state and move appears in the Lines table.
