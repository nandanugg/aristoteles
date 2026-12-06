# Split work

The sender judges what fits the assignee's staff and model. For a root task, the owner is the
sender. For a part, the staff serving the parent's role is the sender.

To send a root with parts, use `work send --on=<read> --file=split.yaml` from the owner's
terminal. Include `partition` in the normal brief, along with the coordination `role`. For a
sent, raised, or already split task, use
`work split [<token>] <task-key> --on=<read> --file=split.yaml` with the partition as the
file's top-level record.

A partition has `why`, `reviewFit`, and one or more `parts`. Split the work by meaning and
deliverable, and say what fits in one cross-part review. Each part provides `task`, `name`,
`goal`, `role`, `order`, `why` it fits, and `facts` — the item values the part works on. The
direction declares every fact name a part uses. No part stores a stage range. `order` is
`{ _tag: Independent }`, `{ _tag: Serial, after: [earlier part keys], needs: Finished | Result }`,
or `{ _tag: Parallel }`.

A Serial `Finished` part starts when every named part is Done or Dropped; a Serial `Result`
part starts only when every named part is Done, so a Dropped one blocks. A `Parallel` part
starts only under the parent's accepted contract
(work guide contract); if a shared checkout interferes, raise Interference to the
sender.

An assignee can report `{ reason: TooBig, why }` on a Sent task before beginning; when the
brief reports an earlier started attempt, the raise also carries `found` with its observation
evidence (work guide live-work). While Working, report TooBig, WrongTask, or
Interference with the attempt and evidence
(work guide raised). For TooBig or WrongTask, the sender can split the raised brief or
send a correction for the same part with
`work send-back <task-key> --on=<read> --file=brief.yaml` and `{ goal, why }`.

`work join-parts` merges adjacent parts into fewer parts. `work redistribute` changes the
parts while keeping the part count. Both use a full partition file. A step in the direction
with no work is a Direction fix or ordinary work with its usual evidence; the engine has no
stage omission move.

A parent can collect when its current direct parts are Done or Dropped. It reviews the exact
current Done results in partition order. When every part is Dropped, the sender can drop the
parent or replace the parts after clarifying scope. Use the same parent key and fresh keys
for the new parts.

When you split with an accepted direction, use its ordered stages as guidance for the whole
result. The sender splits the work by meaning and deliverable, gives each part its own role,
goal, and place in the order, and states what fits in the parent's cross-part review.

## Runs and carried items

A run is a root task whose facts include `basis`: the task key of the previous run. The
direction declares `basis` as a fact and names a change-set stage; the app's own command does
the diffing outside Aristoteles. Submit that stage's result as the partition of the run.

The change set names every item once:

- a **changed** item gets a fresh `task` key and its current `facts`; the engine opens one part
  for it;
- an **unchanged** item keeps the basis run's item key and the same facts; the engine records
  that key in the parent's `previous` and carries its Done result with **no task and no tokens**.

The basis run must be a current Done root run with item results. A missing or replaced basis,
a duplicate item, a fresh task for an unchanged item, and a carried key whose basis result is
not Done are all refused. A run needs at least one changed part.

The parent review judges the whole run: the generated changed parts and the carried Done
results together. A carried item already passed its own review, so the parent cannot return it;
cite a break in the changed work or raise the run itself.

```yaml
# schema: PartitionDraft
why: Only the schema changed since the basis run.
reviewFit: The parent reviews the changed schema beside the carried report.
parts:
  - task: task:schema-refresh
    name: Refresh the schema
    goal: Publish the new schema.
    role: role:writer
    order: { _tag: Independent }
    why: The schema item changed.
    facts:
      - name: Field
        value: schema
      - name: Version
        value: "2"
  - task: task:report
    name: Write the report
    goal: Publish the report.
    role: role:writer
    order: { _tag: Independent }
    why: The report item is unchanged and keeps its basis key.
    facts:
      - name: Field
        value: report
```

## A complete partition file

```yaml
# schema: PartitionDraft
why: The result has two independent deliverables.
reviewFit: The parent reviews both parts together.
parts:
  - task: task:schema
    name: Write the schema
    goal: Publish the schema.
    role: role:writer
    order: { _tag: Independent }
    why: The schema is one deliverable.
    facts:
      - name: Field
        value: schema
  - task: task:report
    name: Write the report
    goal: Publish the report.
    role: role:writer
    order: { _tag: Serial, after: [task:schema], needs: Result }
    why: The report uses the schema.
    facts:
      - name: Field
        value: report
```
