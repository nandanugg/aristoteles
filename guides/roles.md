# Roles

Use one real unit of work and its review to test the responsibility. Inspect the pinned task
brief, the deliverable and artifact it names, and the checks in its direction.

- Identify the concrete work and output the role owns. Put the method and independent checks
  in the direction.
- Check that the brief, its artifact references, and the evidence are sufficient to do and review
  the work.
- Compare the judgment required with the staff model, available sessions, and subagents
  (count, model, and the roles those children work; work guide staffing). If the task is
  overscoped, identify how its work should be split by meaning and deliverable (work guide
  split).
- Look for causes in the direction or task scope when review repeatedly returns work. The
  pipeline reports its evidence and proposed guidance changes. After activation a fresh review
  judges a responsibility proposal Minor or Major; the owner decides a Major one through the host's relayed act.

A responsibility says what kind of work the role does.
Say what the role does as a verb and its object, as widely as the work allows.
Leave every how to the directions.
Name the output the role owns and is answerable for.
Its `summary` is for the owner: write it in Pyramid order with one `lead` sentence and a
non-empty list of `points`, and never open it by repeating the role's own name. A role keeps
its `summary`, `introduction` and `duties`; its `introduction` and `duties` are the staff
instruction. A `brief` is the staff instruction on a task, stage, direction, standard, rule or
artifact.

Every role also carries its `icon`: an http or https URL the host finds. The owner sees that
icon on the role, or a plain placeholder when the URL is unreachable. Role and Responsibility
proposals both require `icon`; the host changes a role's icon through the normal role or
responsibility proposal flow.

A sharper responsibility belongs to a responsibility proposal. A staffing change belongs to
the staffing proposal. The owner decides between them after reviewing the evidence.

Every role is served by AI staff; staffing admits no person. A task names a `stage`; its
worker role is that stage's `role`, and the sender chooses its `reviewer` role (any role,
including its own for self-review). Both are served by AI staff. The owner reviews guidance
proposals, not Task results. There is no identity, login, or invite for anyone else, ever.

## A role that is not there yet

The assessment comes first. When its evidence shows work that no existing role owns, propose a
new Work role. The proposal value is a Role: its name, its `icon`, and the same summary,
introduction, and duties a responsibility proposal carries. The proposal key names the new role
key, so `proposal:builder` adds `role:builder`. R1–R3 review the value like a responsibility.

Accepting the Role adds one role to the project. A role addition is always Major: the fresh
review records its findings and the owner decides through the host, which relays `Accept`,
`SendBack`, or `Remove` with their words. The pipeline shows the waiting proposal as its
change diff only. Accepting the Role never changes another role; an accepted Responsibility proposal edits
a role. A work role is removed by a Role removal proposal: a `Removed` value with the role key
and why. Removal is always Major, applies folder-wide through that role's shared guidance item,
and keeps the role record for any work still finishing. Host and Pipeline cannot be removed.
Work at a removed role may finish or be moved, and its staff keep serving it until that work
ends; no new task, part or review may be sent to it, and a new Direction cannot name it. A
removed role may be added back later by a new Role proposal. The new role is uncovered until a
staffing proposal assigns it to staff. No task may be sent to a stage whose role has no staff.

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
    icon: https://example.com/icons/builder.svg
    summary:
      lead: Turns an accepted direction into its declared deliverable.
      points:
        - Builds the assigned artifact against the direction.
        - Reports the files and evidence its result rests on.
    introduction: Read the brief and the accepted direction.
    duties: [Build the assigned deliverable against its artifacts.]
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
    icon: https://example.com/icons/builder.svg
    summary:
      lead: Turns an accepted direction into its declared deliverable.
      points:
        - Builds the assigned artifact against the direction.
        - Reports the files and evidence its result rests on.
    introduction: Read the brief and the accepted direction.
    duties: [Build the assigned deliverable against its artifacts.]
```

## A complete role removal proposal

The value names the active work role and why it is removed. Host and Pipeline cannot be removed.

```yaml
# schema: ProposalSubmission
line: Proposal
key: proposal:remove-builder
move: open
input:
  subject: { _tag: Onboarding }
  previous: { _tag: None }
  value:
    _tag: Removed
    role: role:builder
    why: The work no longer needs this role.
```
