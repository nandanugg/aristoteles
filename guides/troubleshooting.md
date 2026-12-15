# Troubleshooting

## First, read the contract

Run `work guide` and then the topic for the command that refused. If the topic does not answer
the question, tell the owner exactly what is missing. Do not read Aristoteles' source or another
project's files to guess an input shape.

## Common refusals

- **`Stale`** — the journal moved past your `--on` read. Run `work wait` and use the new read
  position. Do not retry with the old number.
- **`WrongMove`** — the task or proposal is not in a phase where that move applies. Read the brief
  or proposal again; the phase and the owed party change what is legal.
- **`WrongActor`** — you are not the party that owes the move. The owner decides in
  conversation with the host, which relays their words as their Act; during onboarding the page's
  Accept and activate button is also theirs. Staff moves need the assigned staff session; sender
  moves need the sender; a fresh review needs its own credential.
- **`InvalidInput`** — the YAML or flag does not match the checked shape. Open the topic named
  by the command guide and copy the complete example. Check `_tag` values, required fields, and
  that every file path names an existing file.
- **`InvalidEvidence`** — a finding or result is missing the observation it rests on. A started
  attempt needs `found: Finished | NotStarted | Partly` with evidence; a review needs one
  outcome per criterion and evidence for every finding. Evidence is `{ source, observed }`: the
  observed value is a `Quote` or `CommandOutput`, and `source` names the artifact it observed
  with `{ _tag: Artifact, name }` (or `{ _tag: None }` for the review's own observation).
- **`RetiredSession`** — the session or review has ended or been replaced. Run `work wait` with
  the current credential; a new assignment needs a new launch, not a retry.
- **`NoCapacity`** — the staff has no free subagent slot for this launch or review. Wait for a
  child to finish, end a session, or ask the owner to change staffing.
- **`StaffingMinimum`** — the staffing plan is missing a required role or assignment. Check
  `work guide staffing` and the current accepted planning.
- **`Unavailable`** — the command is valid but the subject cannot do it now, for example a
  task that is not raised or a question that is already answered.
- **`InvalidInput · The file is not a format 81 project journal`** — the database file belongs
  to another format or another application. Use a fresh file or the current project's journal.
  Do not edit the database by hand.

## Operations, budgets, and settings

- **A `work track` operation is `Failed`** — read its evidence and the artifact it names. Retry as
  a new operation whose `previous` names the failed handle; never reuse the failed handle.
- **An operation is still `Running`** and the attempt died — the next attempt's `found` must
  state what happened to it: `Finished`, `NotStarted`, or `Partly` with the observation.
- **The run raises with cause `Budget`** — the run spent its `run` budget (`tokens`, `minutes`).
  The owner tells the host, which relays `AddBudget` with the added `value: { tokens, minutes }`
  (work guide relay); the page shows the wait read-only and says to tell the host. A staff
  session or non-owner gets `WrongActor`.
- **A task keeps coming back** — check `retryLimit` in the accepted Settings: it is the number
  of send-backs before the next break raises `Tries`. A running attempt keeps the limit it began
  under, so an accepted change applies to the next attempt.
- **A launched pane takes too long** — check `hostWait` in the accepted Settings: it is the
  whole minutes the host waits for the pane's words. `work session launch` reads it once when
  its wait begins.

## Waiting and reading

- `work wait` prints the changes since your read and the next step. A continuation line names
  the exact read to use next.
- `work status` prints the projection and its read basis.
- `work session observe <session>` says whether a session ended, is starting, is live, or is
  paused.
- `work doctor` names a missing host tool (Bun, Git, tmux), the resolved `t3` binary and
  version with any missing pinned thread command, whether the page starts as a `systemd --user`
  service or a plain detached process, or a journal-format problem.

## Onboarding and activation

- The opening records the owner as `{ _tag: Human }`; there is no owner name to match against
  `git config user.name`.
- `REPLACE` values in the opening file are placeholders. `work onboard check` fails while one
  remains and names the field.
- The page must be on the same journal as the host and staff. If the page shows a different
  project, check `--project=<name>` and the working directory.
- A launched pane that exits immediately usually has a wrong launch template. The command
  prints the template; read `work guide staffing` for the ready templates.
- The pasted AI is the host. Run `work` in its own pane; it binds that pane and prints the host
  token. Activation binds the same session. The owner never runs a setup or session command;
  a launched staff agent runs its own `work session ack` and `collect`.

## Reviews and returns

- A review command only observes. If it would write to the reviewed artifact, leave it out and
  report the change as a finding.
- A group review needs one `{ task, facts }` member per task and one outcome per criterion.
- A return keeps the same attempt when its executor is live or paused; an ended executor gets a
  fresh attempt in `Sent`. The brief shows the feedback and previous result.
- A crash or restart after a return leaves the returned attempt unsettled: the next attempt
  reports what it found before fresh work. The brief opens with "observe what attempt N left."

## Splits, contracts, and raises

- A `Serial` part with `needs: Result` waits for Done, not Dropped. A `Finished` part accepts
  either.
- A dependent parallel part waits for an accepted contract. If the partition changes, the old
  contract no longer admits it; propose a new one.
- A raised task is assessed as `Staff`, `Guidance`, or `MovingArtifact`. The fix path depends on
  that answer; read `work guide raised`.
- A fix proposal that is not accepted leaves the raised task waiting. `work wait` names the
  pending fix.

## When a guide is missing or wrong

If `work guide <topic>` says a file is missing, or the example does not match what the command
accepts, stop and tell the owner what is missing. The guides are the contract; a drift is a bug
to report, not something to work around by reading source.
