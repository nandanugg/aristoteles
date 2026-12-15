# Split work

The sender judges what fits the assignee's staff and model. For a root task, the owner is the
sender. For a part, the staff serving the parent task's stage role is the sender. The owner is
the only person who can access the project, and staffing is AI staff only.

To send a root with parts, use `work send --on=<read> --file=split.yaml` from the bound host
session. Include `partition` in the normal brief, along with the parent task's `stage`. For a
sent, raised, or already split task, use
`work split [<token>] <task-key> --on=<read> --file=split.yaml` with the partition as the
file's top-level record.

A partition has `why`, `reviewFit`, and one or more `parts`. Split the work by meaning and
deliverable, and say what fits in one cross-part review. Each part provides `task`, `name`,
`summary`, `brief`, `stage`, `reviewer`, `order`, `why` it fits, `labels`, and `artifact`. A
part's `labels` are the item values it works on: it inherits its parent's labels, and its own
labels override a same-name parent label. Its `artifact` is stated explicitly as
`{ _tag: None }` or `{ _tag: Named, name, instance }`, never inherited. `PartDraft` has no
`run` field: only a root task's `run` carries settings. The direction declares every label
name a part uses. `stage` is a stage name of the pinned accepted direction version: the
stage's role works the part, and the sender chooses the part's `reviewer` role (any role,
including the worker's own for self-review). The child task stores that reviewer choice; it is
not derived from a Completion relation. No part stores a stage range. `order` is `{ _tag: Independent }`,
`{ _tag: Serial, after: [earlier part keys], needs: Finished | Result }`, or
`{ _tag: Parallel }`.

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
`work send-back <task-key> --on=<read> --file=brief.yaml` and `{ summary, brief, why }`.
The correction replaces both the owner-facing Pyramid `summary` and the staff `brief`; the
owner reads the summary and staff read the brief.

```yaml
# schema: Correction
summary:
  lead: Billing requests keep their order under load.
  points:
    - Concurrent writes no longer reorder queued requests.
    - A serial check proves the fixed queue.
brief: Preserve billing order under load.
why: The brief named the wrong order.
```

`work join-parts` merges adjacent parts into fewer parts. `work redistribute` changes the
parts while keeping the part count. Both use a full partition file. A stage in the direction
with no brief is a Direction fix or ordinary work with its usual evidence; the engine has no
stage omission move.

A parent can collect when its current direct parts are Done or Dropped. It reviews the exact
current Done results in partition order. When every part is Dropped, the sender can drop the
parent or replace the parts after clarifying scope. Use the same parent key and fresh keys
for the new parts.

When you split with an accepted direction, use its ordered stages and relations as guidance for
the whole result. The sender splits the work by meaning and deliverable, gives each part its
own stage, summary and brief, and place in the order, and states what fits in the parent's
cross-part review. Write every `summary` in Pyramid order (`lead`, then supporting `points`)
and never open it by repeating the item's own name; `brief` is the staff instruction.

## Runs and carried items (Shape B: a recurring fan-out refresh)

A run is a root task whose `run` is `{ _tag: Run, basis, budget, concurrency }`. Its `basis` is
`{ _tag: Previous, task }` naming the earlier root run's task key, or `{ _tag: None }` for an
ordinary fan-out. The direction names a change-set stage; the app's own command does the
diffing outside Aristoteles. Submit that stage's result as the partition of the run. The run's
`budget` (`tokens`, `minutes`) and `concurrency` bound the generated parts; carried items spend
neither. A part task has `run: { _tag: None }`, and `PartDraft` has no `run` field.

The change set names every item once by its labels:

- a **changed** item gets a fresh `task` key and its item labels; the engine opens one part
  for it. Its labels still identify the same item, so they may equal the basis item's labels;
  what changed is its **state**, recorded with the Done result as
  `{ _tag: Revision, ref }` (a fixed revision, diffable) or `{ _tag: Snapshot, evidence }`
  (an item without a revision, observed as a Snapshot);
- an **unchanged** item keeps the basis run's item key and the same labels; the engine records
  that key in the parent's `previous` and carries its Done result from the basis run's Done
  collection with **no task and no tokens**.

A part's labels inherit its parent's labels, with the part's own values overriding a same-name
label. The basis run must be a current Done root run with item results. A missing or replaced
basis, a duplicate item, one item both carried and changed, and a carried key whose basis
result is not Done are all refused. An empty change set is allowed: it names every carried
item, opens no task, and the run collects them at once. `mode` is an ordinary label when a
direction uses it; it is not a run setting and has no engine meaning.

The parent review judges the whole run: the generated changed parts and the carried Done
results together. A carried item already passed its own review, so the parent cannot return it;
cite a break in the changed work or raise the run itself.

```yaml
# schema: TaskDraftWithPartition
key: task:catalog-run-2
name: Refresh the catalog
summary:
  lead: Changed catalog items are republished while unchanged ones stay as they were.
  points:
    - Only the changed items spend work.
    - The parent review reads the changed and carried results together.
brief: Refresh the changed catalog items and carry the unchanged ones.
stage: Refresh
reviewer: role:reviewer
direction:
  kind: Direction
  name: Refresh the catalog
  number: 1
labels:
  - name: mode
    value: incremental
  - name: Catalog
    value: catalog-v2
artifact: { _tag: Named, name: catalog, instance: catalog-v2 }
run:
  _tag: Run
  basis: { _tag: Previous, task: task:catalog-run-1 }
  budget: { tokens: { _tag: Limited, max: 40000 }, minutes: { _tag: Limited, max: 30 } }
  concurrency: 2
partition:
  why: Only two catalog items changed since the basis run.
  reviewFit: The parent reviews the changed items beside the carried Done results.
  parts:
    - task: task:catalog-item-3
      name: Refresh item 3
      summary:
        lead: The changed catalog entry shows its updated price.
        points:
          - Item 3 is the only entry that changed.
      brief: Publish item 3.
      stage: Refresh
      reviewer: role:reviewer
      order: { _tag: Independent }
      why: Item 3 changed.
      labels:
        - name: Item
          value: "3"
      artifact: { _tag: Named, name: catalog, instance: catalog-item-3 }
    - task: task:catalog-item-7
      name: Refresh item 7
      summary:
        lead: The changed catalog entry shows its new availability.
        points:
          - Item 7 is the only entry that changed.
      brief: Publish item 7.
      stage: Refresh
      reviewer: role:reviewer
      order: { _tag: Independent }
      why: Item 7 changed.
      labels:
        - name: Item
          value: "7"
      artifact: { _tag: Named, name: catalog, instance: catalog-item-7 }
```

## A complete partition file

```yaml
# schema: PartitionDraft
why: The result has two independent deliverables.
reviewFit: The parent reviews both parts together.
parts:
  - task: task:region
    name: Edit the region
    summary:
      lead: The pricing region reflects the new price list.
      points:
        - Only the named region changes.
    brief: Publish the region.
    stage: Edit
    reviewer: role:reviewer
    order: { _tag: Independent }
    why: The region is one deliverable.
    labels:
      - name: Region
        value: pricing
      - name: Site
        value: website
    artifact: { _tag: Named, name: Site, instance: website }
  - task: task:summary
    name: Write the summary
    summary:
      lead: Returning readers learn what changed in the revised pricing.
      points:
        - It cites the published region.
    brief: Publish the summary.
    stage: Edit
    reviewer: role:reviewer
    order: { _tag: Serial, after: [task:region], needs: Result }
    why: The summary uses the published region.
    labels:
      - name: Region
        value: pricing
    artifact: { _tag: Named, name: summary, instance: pricing-summary }
```
