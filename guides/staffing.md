# Staffing

Staff weight is a judgment about whether a model can do the work the role owns against the
artifacts it reads and writes. Use one real unit of work and its review as the evidence
(work guide roles).

Compare the judgment the work needs with the staff's model, sessions, and subagents.
Their count, model, and the roles they work shape the allowance.
Back a usage estimate with named evidence, or write No estimate.
The page shows the live staffing in the staff sidebar and a staffing proposal's change diff; changes go through a staffing proposal, which a fresh review judges Minor or Major.

## Recorded usage

`work usage --model` prints each subscription's window and the recorded total for each model
under it, with the estimate or `No estimate`. A session's Paused or Ended observation carries
the measured total, or `NotReported` when it has no report; a model's total is the
sum of its sessions' reports. The estimate is the measured share of the subscription's usage
window from the sessions that reported a total; the subscription's own estimate is the
fallback when no real usage exists. `work usage --model` is read-only. A manual total is
`work usage <session> --tokens=N` from the owner's terminal, for a paused or ended session; it
corrects that session's own observation and never ends or stops the session.

## The staffing value

A staffing value uses `_tag: Staffing`, the single subscriptions list, and all staff
assignments. Reference the subscription records from their assignments, and assign each role
exactly once.

The host staff is written in the opening file (work guide onboarding). Every assignment is
AI staff: a key, name, its list of assigned roles as role keys such as `role:host`,
`brief`, `subagents`, `model`, `launch`, `why`, and a `subscription` key string such as
`subscription:local`. `brief` is either `{ _tag: None }` or `{ _tag: Present, text }`: the
custom instruction printed into every session brief of that staff member, at session start and
in child launches; it is `None` when absent. The onboarding Staff step shows it under
**Custom instruction** or **None**. `subagents` is either `{ _tag: None }` or
`{ _tag: Present, count, model, roles }`: `count` is at least 1, and `subagents.roles` is a
subset of the staff's own `roles`. A role in `subagents.roles` is worked by child sessions
running `subagents.model`; every other role is worked by the staff itself. Capacity reads
`subagents.count`. A staff member is one person with one session and one model, and staffing
stays per role: one staff member per role, so two workers are two roles, not one role with two
staff. Before briefing its subagents, a staff session reads
`.aristoteles/characteristics/<own-model>-to-<subagent-model>/` when the models differ (work
guide live-work). The subscription record has a key, account, plan, usage window, a session
limit or Unlimited, and an estimate or `NoEstimate`; the page and CLI show it as
`<plan> · <account>`.
Staffing admits no person; the project owner is a party, not a staff member. When a work role
is removed, its staff keep serving that role until its current work ends; a staffing plan keeps
the removed role assigned to the same staff until then.

A stage names its role; a task names a stage for its worker role, and the sender chooses its
`reviewer` role (any role, including its own for self-review). Both are roles served by AI
staff. The owner reviews guidance proposals (directions, roles, staffing, contracts and fixes),
never a Task result. Adding or removing a staff member or changing a model is a Major change:
its fresh review records the findings and the change waits for the owner, who decides through the
host's relayed `Accept`, `SendBack`, or `Remove` with their words. Settings is the owner's own
relayed `Settings` act.

State in `why` what the model must judge for its roles, and name the evidence for a usage
estimate. An estimate without evidence is `NoEstimate`.

A root task's `run` carries its `basis`, `budget` (`tokens`, `minutes`), and `concurrency`; they
do not live in the direction's labels or in the staff record. The staffing choice decides
whether the assigned staff has the sessions, subagents, and model to honor them.

## Staff checks

The five staff checks are `Started`, `Answered`, `Watched`, `Stopped`, and `Metered`.
`Started` is a session start, `Answered` is a real message round trip with the session,
`Watched` is a session screen or thread that can be read, `Stopped` is a confirmed stop, and
`Metered` is a measured usage total observed for the session.

Staff are tested before they enter. When a staffing draft adds a staff member or changes its
`launch`, `model`, or `subagents`, the engine runs a trial start, probes the five checks, ends
the trial, and stores the passed `checks` on that staff record in the draft value. A draft whose
new or changed staff member passes none of the checks is refused, naming the failed checks.
Staff members whose `launch`, `model`, and `subagents` are unchanged keep their stored checks
without a new trial. Staff records in the staffing input omit `checks`; the engine fills them in
the draft.

The host is the first staff member and is checked by its own bound session. Opening must run
from a tmux pane or a T3 Code thread; the opening observes that address and stores host checks
`[Started, Watched]` in the opening record. `Answered`, `Stopped`, and `Metered` arrive later
from the host session's `check` events. There is no unchecked host record.

A staff member's status is its stored `checks` unioned with the `check` events of its sessions.
The onboarding Staff step shows green **Ready** only when all five checks pass, and yellow
**n of 5 checks** otherwise. Every accepted or drafted staff member has at least one check, so there is no red or
`0 of 5` state.

## When the fit is wrong

If review repeatedly returns work because the model cannot make the required judgment,
propose a staffing change with a stronger model for the role that did the work. A staffing
change belongs to the staffing proposal; a sharper responsibility belongs to a responsibility
proposal (work guide roles). Give the person the evidence for both and let them
decide.

When a staffing change is accepted and replaces a model, end the previous-model session before
the owner accepts the Major change through the host, and give a reason in the draft.

## Ready launch templates

A staff's `launch` template runs with `sh -c` in a new tmux pane. `{session}` is a session
UUID; `{model}` and `{prompt}` are shell-quoted. When the template has no `{prompt}`, the
launch appends it as the last argument. Aristoteles does not guess the CLI. A project whose
host is a T3 Code thread starts its staff as T3 Code threads instead: T3 Code chooses the
model, and the template is not run. These templates are ready to copy into the opening file or
a staffing proposal:

```yaml
# schema: LaunchTemplate
# Claude Code
launch: "claude --model {model} --session-id {session} {prompt}"
```

```yaml
# schema: LaunchTemplate
# Codex
launch: "codex --model {model} {prompt}"
```

```yaml
# schema: LaunchTemplate
# opencode
launch: "opencode run --model {model} --session {session} {prompt}"
```

Keep the model name in the form that CLI expects. A model is not a settings value: change it
through a staffing proposal (see above). If a launched pane exits at once, `work session launch`
names the template; check the executable and its flags against the CLI's own `--help`.

## A complete staffing proposal

This is a complete `proposal.yaml` for `work onboard submit`. Replace the model, launch
template, and account with the project's values. The `staff` list is the whole plan, and every
role is assigned exactly once.

```yaml
# schema: ProposalSubmission
line: Proposal
key: proposal:staffing
move: open
input:
  subject: { _tag: Onboarding }
  previous: { _tag: None }
  value:
    _tag: Staffing
    staff:
      - _tag: Staff
        key: staff:host
        name: Host staff
        roles: [role:host, role:pipeline, role:builder, role:reviewer]
        brief: { _tag: None }
        subagents:
          _tag: Present
          count: 2
          model: claude-haiku-4-5
          roles: [role:host, role:pipeline]
        model: claude-sonnet-4
        launch: "claude --model {model} --session-id {session} {prompt}"
        why: The host runs the project and its reviews.
        subscription: subscription:local
    subscriptions:
      - key: subscription:local
        account: local
        plan: Team
        usageWindow: 300
        sessions: { _tag: Unlimited }
        estimate: { _tag: NoEstimate }
```
