# Staffing

Staff weight is a judgment about whether a model can do the work the role owns. Use one real
unit of work and its review as the evidence (guides/practices/roles.md).

Compare the judgment the work needs with the staff's model, sessions, and subagents.
Back a usage estimate with named evidence, or write No estimate.

## Recorded usage

`work usage --model` prints each subscription's window and the recorded total for each model
under it, with the estimate or `No estimate`. A session's Paused or Ended observation carries
the provider's measured total, or `NotReported` when it has no report; a model's total is the
sum of its sessions' reports. The estimate is the measured share of the subscription's usage
window from the sessions that reported a total; the subscription's own estimate is the
fallback when no real usage exists. `work usage --model` is read-only. A manual total is
`work usage <session> --tokens=N` from the owner's terminal, for a paused or ended session; it
corrects that session's own observation and never ends or stops the session.

## The staffing value

A staffing value uses `_tag: Staffing`, the single subscriptions list, and all staff
assignments. Reference the subscription records from their assignments, and assign each role
exactly once.

The host staff is written in the opening file (guides/onboarding/draft.md). Each assignment
has a key, name, its list of assigned roles as role keys such as `role:host`, `subagents`,
`model`, `launch`, `why`, and a `subscription` reference. The subscription record has a key,
provider, account, plan, usage window, a session limit or Unlimited, and an estimate or
`NoEstimate`.

State in `why` what the model must judge for its roles, and name the evidence for a usage
estimate. An estimate without evidence is `NoEstimate`.

## When the fit is wrong

If review repeatedly returns work because the model cannot make the required judgment,
propose a staffing change with a stronger model for the role that did the work. A staffing
change belongs to the staffing proposal; a sharper responsibility belongs to a responsibility
proposal (guides/practices/roles.md). Give the person the evidence for both and let them
decide.

When a staffing change is accepted and replaces a model, end the previous-model session before
the owner accepts, and give a reason in the draft.
