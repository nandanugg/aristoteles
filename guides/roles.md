# Roles

Use one real unit of work and its review to test the responsibility. Inspect the pinned task
brief, the deliverable and target it names, and the checks in its direction.

- Identify the concrete work and output the role owns. Put the method and independent checks
  in the direction.
- Check that the brief, its target references, and the evidence are sufficient to do and review
  the work.
- Compare the judgment required with the staff model and available sessions and subagents
  (work guide staffing). If the task is overscoped, identify how its work should be
  split by meaning and deliverable (work guide split).
- Look for causes in the direction or task scope when review repeatedly returns work. The
  pipeline reports its evidence and proposed guidance changes. The owner edits and accepts the
  role responsibility through the proposal review flow.

A responsibility says what kind of work the role does.
Say what the role does as a verb and its object, as widely as the work allows.
Leave every how to the directions.
Name the output the role owns and is answerable for.

A sharper responsibility belongs to a responsibility proposal. A staffing change belongs to
the staffing proposal. The owner decides between them after reviewing the evidence.

A Work role may be served by a Human instead of an AI staff: the staffing assignment is
`_tag: Human` with a key, name and roles, and no model, launch, subagents or subscription.
That person takes the stage's **reviewer** role, not its work role. Host and Pipeline stay AI.
When the stage reaches the person it appears as **Waits for you**; their ordinary review facts
move it next or back (work guide live-work). The owner is the only human who can access the
project, so a Human-served role is served by the owner; there is no identity, login, or invite
for anyone else, ever.

## A role that is not there yet

The assessment comes first. When its evidence shows work that no existing role owns, propose a
new Work role. The proposal value is a Role: its name and the same summary, introduction, and
duties a responsibility proposal carries. The proposal key names the new role key, so
`proposal:builder` adds `role:builder`. R1–R3 review the value like a responsibility.

Accepting the Role adds one role to the project. It never changes or removes another role; an
accepted Responsibility proposal edits a role, and no proposal deletes one. The new role is
uncovered until a staffing proposal assigns it to staff. No task may be sent to an uncovered
role.

## A complete responsibility proposal

```yaml
# schema: ProposalSubmission
line: Proposal
key: proposal:builder-responsibility
move: open
input:
  subject: { _tag: Onboarding }
  previous: { _tag: None }
  value:
    _tag: Responsibility
    role: role:builder
    summary: Build the deliverable
    introduction: Read the brief and the accepted direction.
    duties: [Build the assigned deliverable against its targets.]
```

## A complete role proposal

The key names the new role: `proposal:builder` adds `role:builder`. The staffing proposal must
then assign it to staff.

```yaml
# schema: ProposalSubmission
line: Proposal
key: proposal:builder
move: open
input:
  subject: { _tag: Onboarding }
  previous: { _tag: None }
  value:
    _tag: Role
    name: Builder
    summary: Build the deliverable
    introduction: Read the brief and the accepted direction.
    duties: [Build the assigned deliverable against its targets.]
```
