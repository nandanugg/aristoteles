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

- **Approval.** A proposal (Direction, Staffing, Role, Settings, Contract or Fix) is drafted and
  submitted. Onboarding drafts wait for the owner behind one acceptance: the page's one control,
  **Accept and activate**, or a host-relayed `Start {}` recording the owner's words, accepts
  every waiting onboarding draft and activates in one transaction, with artifacts and
  instruction files approved implicitly. After activation a fresh reviewer reports facts and a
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
- **A person confirming.** This is a proposal waiting for the owner (a Major change, or an
  onboarding draft behind activation): the owner reviews guidance, never Task results. A task
  names its stage for its worker role and stores the reviewer role the sender chooses (any
  role, including its own for self-review); relations impose no completion count, and the
  reviewer is always a Role. There is one person, the owner, and no other identity. The page
  takes no owner decision after onboarding, only theme and sound; owner steps go through the
  host's relayed acts (`Answer`, `Drop`, `AddBudget`, `TakeAsIs`, `Remove`, `Start`, `Accept`,
  `SendBack`, `Back`, `TryAgain`, `Settings`, `Split`) and apply at once.
- **Waiting.** A part's wait is a `WaitReason` (`src/domain/project/task-tree.ts`). The owner's own
  waits are listed in `core/derived/project/owner-waits.ts`; the page shows them read-only with
  "tell the host" wording.
- **A failure.** The staff member `raise`s with a reason. The pipeline assesses the raise. The
  sender or owner then fixes it: `back`, `split`, `applyFix`, `tryAgain`, `addBudget`, `takeAsIs`
  or `drop`.
- **Work.** The host opens a task, which is either Sent or Split. Staff take it (Working), report a
  result (ReadyToReview), and the engine records command outcomes. A fresh reviewer judges it
  (Done, or `back` with feedback). Split parents collect their parts' results.
- **Runs and budget.** A root task with run facts carries a budget (tokens and minutes, each a
  `limitOf`), a concurrency limit and a basis (`src/domain/project/budget.ts`). A spent run raises
  `Budget`. Raising the limit is the owner's `addBudget`. A Working task is first asked to stop.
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

## Where things live

- `src/domain/project/`: the checked Effect schemas, the line tables (`events.ts`, `lines.ts`) and
  the shared pure functions (`budget.ts`, `guidance.ts`, `artifacts.ts`, `task-tree.ts`, `version.ts`,
  `proposal.ts`).
- `core/schema/project.ts`: the one schema entry point that the engine and the page import.
- `core/actions/`: submissions, which check authority and read position, then commit.
- `core/state/`: the fold (`project.ts`, `task.ts`), history (`history.ts`) and the required
  following moves (`required-following.ts`).
- `core/derived/project/`: the derived questions: `next-step.ts`, `waits.ts`, `owner-waits.ts`,
  `usage.ts` and `review.ts`. Model conformance replays are in `core/derived/project/replay/`.
- `core/model/`: the Quint models (`lines.qnt`, `people.qnt`, `activation.qnt`), the checks
  (`core/model/checks/` and `core/model/checks/registry.tsv`) and the runners (`spec.sh`, `tlc.sh`,
  `run-checks.sh`). See `core/model/README.md`.
- `src/store/`: the SQLite journal, locks, the shared guidance store (`guidance.ts`,
  `.aristoteles/guidance.db`, `GUIDANCE_FORMAT`) and the journal format (`schema.ts`).
  `src/domain/project/version.ts` is the reference-only `Version`; the shared guidance
  snapshot lives beside the projection, never in the journal as copies, and roles/staffing are
  read through it.
- `adapters/cli/`: the `work` commands. `adapters/web/`: the HTTP server and the Project page
  (`adapters/web/app/`). `adapters/live/`: the runner seam (`runner.ts`, `t3-contract.ts`), tmux
  sessions and T3 Code threads, launches, markers and usage reading.
  `adapters/words/`: the shown wording.
- `guides/`: the end-user topics and their registry (`registry.ts`). `skills/aristoteles/`: the
  end-user skill.
- `docs/names.md`: the ruled vocabulary. `docs/principles.md`: the rules above.
  `DESIGN.md`: an implementation overview.
- `test/`: integration, page, CLI and guide tests. Unit tests sit beside their code.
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
  exist for every step the owner owes; a move the host cannot relay is a dead end.
- **Deleting code.** First list its features as replaced or not yet ported, and never drop an
  unported one. Delete replaced code together with its checks, mutants, fixtures and replays.
- **Guides.** If you change what an end user does, update the topic in `guides/` and keep the
  registry checks passing.
- **Privacy.** Never write the names of private projects that use Aristoteles in a tracked file.
  The maintainer runs a private-name check before every push.
- **Pushing.** Agents never push. Commit one concern per commit; the maintainer pushes.

## Test layers

Each claim is proven once, in the cheapest layer that can prove it. Do not prove it again in
another layer.

| Layer | Proves | Where |
| --- | --- | --- |
| Types | An illegal state cannot be written down: unions, brands, required shapes. | the schemas; `bun run typecheck` |
| Model | An illegal sequence cannot happen: ordering, two actors, stale reads, retries. One claim, one guard, one mutant. | `core/model/checks/` |
| Bridge | The engine does what the model says: the model's own traces replayed through real moves. | `core/derived/project/replay/derivation-conformance.test.ts` and the trace replays |
| Unit | One local mechanism works: a function, an adapter, a wording, a page control. | beside the code |
| End to end | A screen or command runs through once, as a smoke test. One per flow. | `test/` |

- Make a state illegal in the types before testing for it. A test that only checks that a bad value
  is refused, where a type could make that value unwritable, is the wrong layer.
- A sequence claim gets a model check, and the bridge replays its traces. Do not hand-build a
  scenario replay of a sequence the model owns.
- Do not name a test after a round or a bug. Name it after the claim it proves.
- Before deleting a test, map its claim to the layer that now proves it. A claim with no other
  owner gets a model check or a unit test first.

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
