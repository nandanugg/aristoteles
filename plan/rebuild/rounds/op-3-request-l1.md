# L1 cross-file requests (B13 unsettled by default)

No file outside L1's ownership was edited. These are the exact hunks that would
complete the part of B13 that cannot be expressed inside the owned files.

## 1. A started `Dropped` needs a journaled observation to settle

**Why.** `Dropped` is final and has no moves out. The runtime now reads a started
`Dropped` as UNSETTLED (`unsettledAttempt`), and a Serial `Finished` successor waits
on it. That is the safe direction from Codex finding 6, but there is no way to record
an observation after the drop, so the wait never ends. The observed test that would
prove the release is blocked:

> `a drop after its observation is reported lets the Finished successor start`

The first attempt at this used an optional `Dropped.observed` field. The
architecture gate rejected it (`optional` findings on `LeafTask`, `ParentTask`,
`TaskPhase` and `TaskState`), so the field was removed rather than shipping an
illegal state.

**Minimal shape (required field, no new name: `observed` is already ruled).**

```diff
--- a/src/domain/project/task.ts
+++ b/src/domain/project/task.ts
@@
-  Schema.TaggedStruct('Dropped', { why: Rationale }),
+  Schema.TaggedStruct('Dropped', { why: Rationale, observed: PreviousResult }),
```

Then every constructor must supply it:

- `core/state/task.ts` (owned): `drop()` uses the dropped phase's result:

```diff
-  const drop = (why: typeof Rationale.Type) => {
-    const phase = { _tag: 'Dropped', why } as const
+  const drop = (why: typeof Rationale.Type) => {
+    const observed = before._tag === 'ReadyToReview' || before._tag === 'Reviewing'
+      ? before.result._tag === 'Attempt' ? { _tag: 'Present' as const, result: before.result } : { _tag: 'None' as const }
+      : before._tag === 'Raised' && before.retained._tag === 'Retained' && before.retained.result._tag === 'Attempt'
+        ? { _tag: 'Present' as const, result: before.retained.result } : { _tag: 'None' as const }
+    const phase = { _tag: 'Dropped', why, observed } as const
```

- `core/state/raised.ts` (not owned), the Raised drop:

```diff
--- a/core/state/raised.ts
+++ b/core/state/raised.ts
@@
-    const dropped = { _tag: 'Dropped', why: event.input.why } as const
+    const dropped = { _tag: 'Dropped', why: event.input.why,
+      observed: task.phase.retained._tag === 'Retained' && task.phase.retained.result._tag === 'Attempt'
+        ? { _tag: 'Present' as const, result: task.phase.retained.result }
+        : { _tag: 'None' as const } } as const
```

- `core/derived/project/replay/fix-owner-choice.test.ts:220` (not owned) compares the
  exact phase `{ _tag: 'Dropped', why }`; add `observed: { _tag: 'None' }` where the
  task was raised from work with no retained result.
- `src/store/schema.ts` format 41 -> 42 belongs to the integration bump.

`unsettledAttempt` already distinguishes a result whose attempt number is older than
`lastAttempt`, so a `Present` from the dropped attempt settles it; a `None` keeps the
successor waiting.

## 2. A leaf may not drop from a result phase

**Why.** `taskDropDisposition` returns `Unavailable` for every leaf
`ReadyToReview`/`Reviewing`, because `finishedParts` returns `undefined` for a leaf.
So a leaf cannot be dropped *after* its report; only `Working -> stopped -> close`
reaches `Dropped`, and that always has no result. Even with request 1, no leaf path
can produce a settled drop. The blocked test is the same one as above (it was written
with `Reviewing` and refused `WrongMove`).

**Minimal hunk** in `src/domain/project/task-tree.ts` (not owned):

```diff
@@ export const taskDropDisposition = (project: Project, task: Task, read = project.read): 'Immediate' | 'Request' | 'Unavailable' => {
   if (phase._tag !== 'Split' && phase._tag !== 'ReadyToReview' && phase._tag !== 'Reviewing') return 'Unavailable'
-  const parts = finishedParts(project, task)
-  if (!parts || parts.some((part) => part.changedIn > read)) return 'Unavailable'
+  if (task.work._tag === 'Parent') {
+    const parts = finishedParts(project, task)
+    if (!parts || parts.some((part) => part.changedIn > read)) return 'Unavailable'
+  }
   if (phase._tag !== 'Reviewing' || phase.assignment._tag === 'Waiting') return 'Immediate'
```

This leaves a parent's collection guard unchanged and makes a leaf's own result
phase droppable. It is a separate act from request 1: without it, a leaf can never
report and then drop; without request 1, dropping still leaves the successor waiting.

## 3. No request needed

`core/state/required-following.ts` and `core/derived/project/session-read.ts` needed
no change: the restart-to-Sent companion already runs on `Session.Ended`, and the
derivation reads the journaled `lastAttempt`/`previous` pair.
