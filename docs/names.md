# Ruled names

The engine and browser use only the names in this table. A new state, move, tag, or record field
needs a ruling here before it ships; the name gates compare this table with the engine and browser
types.

- **Kind** tells what sort of name it is: a **State** is a phase label read with its owner (for
  example `TaskPhase.Reviewing`); a **Move** is one act on a line; a **Tag** is a tagged value or a
  refusal/evidence tag; a **Field** is a checked record or event field.
- **Where** the names appear: the checked Effect schemas and line tables in `src/domain/project/`,
  the folds and queries in `core/state/` and `core/derived/project/`, and the CLI and browser
  projections in `adapters/`.
- **Meaning** is the everyday meaning of the word. Names are sacred: reuse an existing word for an
  existing idea, and never bring back a removed name.

A `null` projection is a journal with no project event; otherwise the projection is the
`Project` record. Project, Task, and Proposal each own questions about that subject using the
same Question key and record type. Staffing drafts and accepted versions carry the same checked
staffing map shapes by value.

A derived host review queue entry carries `previous` and `next` as its adjacent queue
positions (the items' own `queuedIn` event numbers). `next` is the same everyday word as the
`next` move.

| Kind | Ruled names |
| --- | --- |
| State | `Accepted`, `Activating`, `Answered`, `Applied`, `Done`, `Drafting`, `Dropped`, `Ended`, `Live`, `Onboarding` |
| State | `Open`, `Paused`, `Raised`, `ReadyToReview`, `Removed`, `Requested`, `Reviewing`, `RollingBack`, `Sent`, `Split`, `Started`, `Starting` |
| State | `WaitingForOwner`, `Working` |
| Move | `accept`, `addBudget`, `answer`, `apply`, `applyFix`, `assess`, `assign`, `back`, `cancel`, `check`, `drop` |
| Move | `joinParts`, `next`, `open`, `raise`, `recheck`, `redistribute`, `release`, `remove`, `report`, `restart`, `review` |
| Move | `sendBack`, `split`, `submit`, `takeAsIs`, `tooBig`, `track`, `tryAgain` |
| Move | `close`, `stop`, `stopped`, `relay` |
| Tag | `Accepted`, `Active`, `Activating`, `Added`, `Answered`, `Anyone`, `Artifact`, `Assessed`, `Assigned`, `Assignee`, `Attempt` |
| Tag | `Act`, `Answer`, `Applied`, `AddBudget`, `Back`, `Drop`, `Gone`, `Major`, `Minor`, `Remove`, `SendBack`, `Start`, `TakeAsIs`, `TryAgain`, `Accept` |
| Tag | `Attempted`, `Available`, `Break`, `Breaks`, `Brief`, `BrokenPromise`, `Budget`, `CollectedResults`, `Command`, `CommandOutput`, `Company`, `Completion`, `Contract`, `ContractWrong`, `Deleted` |
| Tag | `Delegation`, `Direction`, `Done`, `Drafting`, `Dropped`, `Edited`, `Ended`, `Engine`, `Estimated`, `Everywhere`, `File` |
| Tag | `Fix`, `Finished`, `Guidance`, `Holds`, `Host`, `Human`, `Independent`, `InvalidEvidence`, `InvalidInput`, `Limited`, `Live` |
| Tag | `Leaf`, `Local`, `MadeUp`, `Many`, `ManyChoices`, `Markdown`, `Marked`, `Matrix`, `Metered`, `Misses`, `MovingArtifact`, `NoCapacity` |
| Tag | `NoEstimate`, `NoResult`, `NoRule`, `None`, `NotReported`, `NotStarted`, `Onboarding`, `One`, `OneChoice`, `Open`, `Owner`, `Quiet` |
| Tag | `Named`, `Parallel`, `Parent`, `Part`, `Partition`, `Partly`, `Passage`, `Paused`, `Pipeline`, `Present`, `Previous`, `Project`, `Prompt` |
| Tag | `Proposal`, `Proposer`, `Question`, `Quote`, `Raised`, `ReadyToReview`, `Recipient`, `Refusal`, `Relaunch`, `Removed`, `Result` |
| Tag | `Reported`, `Repository`, `Resume`, `Retained`, `RetiredSession`, `Reuse`, `Recheck`, `Review`, `ReviewStopped`, `Reviewed`, `Reviewer`, `Reviewing`, `Revision`, `Rollback`, `RollingBack` |
| Tag | `Role`, `Rule`, `Run`, `Sender`, `Sent`, `Serial`, `Session`, `SessionEnded`, `Settings`, `ShortAnswer`, `Snapshot`, `Split`, `Staff`, `Staffing` |
| Tag | `StaffingMinimum`, `Stale`, `Standard`, `Started`, `Starting`, `Stopped`, `Subagent`, `System`, `Task`, `TooBig` |
| Tag | `Tries`, `Succeeded`, `Unassessed`, `Unavailable`, `Unlimited`, `Unmarked`, `Usage`, `Used`, `Version`, `Waiting`, `WaitingForOwner`, `Where` |
| Tag | `Read`, `Watched`, `Write`, `Work`, `Working`, `WrongActor`, `WrongMove`, `WrongTask` |
| Tag | `Interference`, `Requested` |
| Tag | `Ready`, `Replaced`, `Predecessor`, `ReviewQueue`, `Capacity`, `NoSession`, `Unsettled` |
| Tag | `Running`, `Failed` |
| Tag | `Awaiting`, `Introduction`, `Report`, `Choose`, `Assign`, `Assess`, `DraftFix`, `Stop` |
| Tag | `Pane`, `Thread`, `Environment`, `Runner`, `Web` |
| Tag | `Unstaffed`, `Staffed`, `Inside`, `Outside` |
| Tag | `Activation` |
| Tag | `Claude`, `Codex`, `T3` |
| Field | `_tag`, `accepted`, `acceptedIn`, `access`, `account`, `actor`, `acts`, `address`, `after`, `answer`, `approvedIn`, `artifact`, `artifacts`, `askedIn`, `assessment`, `assignment`, `budget`, `cause` |
| Field | `at`, `attempt`, `automaticRetry`, `basis`, `before`, `breaks`, `brief`, `by`, `cells`, `change`, `changed` |
| Field | `changedIn`, `check`, `checks`, `code`, `columns`, `command`, `commit`, `concurrency`, `contents`, `contract`, `direction`, `duties` |
| Field | `environment`, `estimate`, `evidence`, `examples`, `exit`, `expects`, `expectsBack`, `feedback`, `file`, `files` |
| Field | `findings`, `first`, `fix`, `folder`, `found`, `from`, `handsOver`, `hash`, `holds`, `host`, `hostWait`, `icon`, `id`, `image`, `in`, `input` |
| Field | `handle`, `instance`, `introduction`, `key`, `kind`, `knownBreaks`, `labels`, `last`, `lastAttempt`, `launch`, `lead`, `line`, `lines`, `max` |
| Field | `members`, `minutes`, `missed`, `model`, `move`, `name`, `needs`, `notes`, `number`, `observed`, `openedIn`, `options`, `order` |
| Field | `operations`, `outcomes`, `owner`, `parent`, `partition`, `parts`, `path`, `phase`, `picked`, `pid`, `pipeline`, `plan`, `points`, `previous`, `next`, `promises` |
| Field | `previousContents`, `proposal`, `proposals`, `proposer`, `question`, `questions`, `queuedIn`, `read` |
| Field | `reason`, `relations`, `relayedBy`, `ref`, `repaired`, `reportedIn`, `repository`, `responsibility`, `result`, `retained`, `retryCount`, `retryLimit`, `review`, `reviewFit`, `reviewer`, `reviewerResponsibility` |
| Field | `risk`, `role`, `roles`, `rows`, `rules`, `run`, `scope`, `session`, `sessions`, `share`, `since`, `source` |
| Field | `staff`, `staffedIn`, `stage`, `stages`, `standards`, `startedIn`, `state`, `status`, `stderr`, `stdout`, `step` |
| Field | `subagents`, `subject`, `subscription`, `subscriptions`, `summary`, `task`, `tasks`, `text`, `thread`, `to`, `tokens`, `usage`, `usageWindow` |
| Field | `wait`, `value`, `verification`, `version`, `where`, `why`, `words`, `work`, `count` |
| Field | `criterion`, `doneIn`, `results` |
| Field | `removed`, `returnedAfterMajor` |
| Field | `readAt`, `resetsAt`, `used`, `windows` |

`Host`, `Pipeline`, and `Work` remain tags for line parties and raised causes; a `Role` carries no
`_tag`, since its place under `Roles.host`, `Roles.pipeline`, or `Roles.work` names it.

## Types

These name a checked sum, not a line state, move, tag or record field, so the name gate reads the
table above only.

| Type | Ruled names |
| --- | --- |
| Guidance item | `Version` = `{ kind, name, number }`, a reference to one accepted guidance version |
| Relation | `Relation` = `{ name, from, to, kind, summary, handsOver, expectsBack }`: an arrow between two unique stage names of one direction, never a stage to itself; `kind` is `Delegation | Completion`, and relations impose no completion count (the sender chooses a task's reviewer) |
| Roles | `Roles` = `{ host, pipeline, work, removed }`: one Host role, one Pipeline role, active Work roles map, and removed Work roles map; `roleOf` resolves active work, then removed work, then Host or Pipeline, while `rolesOf` lists active roles only; a `Role` = `{ key, name, icon }` has no `_tag`, and its responsibility is read from the Role guidance item |
| Role change | `RoleChange` = `Added { name, icon, ...Responsibility } | Edited { role, icon, ...Responsibility } | Removed { role, why }`: the change carried by a `Role` proposal (`{ _tag: 'Role', change }`); `Responsibility` = `{ summary, introduction, duties }` is the untagged shared field set |
| Proposal value | `ProposalValue` = `Direction | Staffing | Role | Settings | Contract` (`ProjectProposal` without `Contract`) |
| Part order | `PartOrder` = `Independent | Serial { after, needs } | Parallel` |
| Return reason | `ReturnReason` = `Break | Reuse | BrokenPromise | Recheck` |
| Work feedback | `Feedback<Result>` = `Review { ...result, breaks } | BrokenPromise { promises }`; `ReturnReason` reuses it with `Break` |
| Review findings | `ReviewFindings = reviewFindingsOf(PromptRule, Quote)`; `TaskReviewFindings = reviewFindingsOf(PromptCriterion, Evidence)` |
| Change size | `Risk` = `Minor | Major { why }`: the fresh proposal reviewer's judgement; Minor is accepted on its review, Major waits for the owner with its reason |
| Task evidence | `Evidence` = `{ source, observed: Quote | CommandOutput }`; `source` = `None | Part { task, doneIn } | Artifact { name }`; command outcomes observe `CommandOutput` with source `None | Artifact` |
| Item state | `ItemState` = `None | Revision { ref } | Snapshot { evidence }`; recorded with a Done result |
| Grouped review | `ReviewGroup` = a non-empty `ReviewMember` list, one entry per task; `ReviewMember` = `{ task, findings }` |
| Label | `Label` = `{ name, value: ContextValue }`: one named context value; Direction.labels declares the names, Task.labels and Standard Where labels hold values with unique names within the direction's declared labels, and PartDraft labels inherit the parent's labels with same-name overrides |
| Task artifact | `Task.artifact` = `None | Named { name, instance }`; `name` is a declared Direction artifact and `instance` is one ContextValue; a part states its artifact explicitly, never inherits it |
| Run | `Task.run` = `None | Run { basis, budget, concurrency }`; `basis` = `None | Previous { task }`; `budget` is at least one Limited dimension and `concurrency` is at least 1; a part's run is always None |
| Returned result | `Sent.previous` = `PreviousResult` = `None | Present { result }` |
| Operation | `Operation` = `{ kind, handle, status, previous }`; `OperationStatus` = `NotStarted | Running | Succeeded | Failed { evidence }`; `previous` = `None | Present { handle }` |
| Token count | `TokenCount` = a non-negative integer count of measured tokens |
| Limit | `Limit<T>` = `Unlimited | Limited { max }`: one shape for every dimension that is absent or capped |
| Run budget | `Budget` = `{ tokens, minutes }`; `BudgetMinutes` = a non-negative integer (`countFrom(0)`, at least 1 where it is a limit); `Availability` = tagged `Available | Used` for the budget meter and `Task.automaticRetry`; `ConcurrencyLimit` = positive integer (`countFrom(1)`); `ActiveRunCount` = non-negative integer (`countFrom(0)`) count of current Working work items under a run root; each budget dimension is `Limit<TokenCount>` or `Limit<BudgetMinutes>` with `max >= 1` on a limit, and at least one dimension is `Limited` |
| Session usage | `Usage` = `NotReported | Reported { tokens }` |
| Provider | `Provider` = `'Claude' | 'Codex' | 'T3'`: the provider a staff member's quota is read from, or the T3 Code runner for a thread |
| Provider quota | `Quota` = `Unavailable | Reported { readAt, windows: { usageWindow, used, resetsAt }[] }`: one live read per provider; `Unavailable` means the provider's usage cannot be read, `Reported` has at least one window with `used` a share 0..1 of the window ending at `resetsAt` |
| Staff checks | `Staff.checks: NonEmptyArray(StaffCheck)` holds passed trial/opening facts and is unioned with Session `check` events of that staff's sessions; `StaffCheck` = `Started | Answered | Watched | Stopped | Metered` |
| Staff brief | `Staff.brief: None | Present { text: Brief }`: the staff member's custom instruction, printed into every session brief of that staff (session start and child launches); staffing drafts carry it, and the page shows it under "Custom instruction" or `None` |
| Runner | `Runner` = `Pane { id } | Thread { thread, environment }`: where a session runs, named by its address tag; `runnerId` returns the checked `Address.Runner` |
| Address | `AddressKind` = `Pane | Thread | Environment | Runner | Repository | Web`: one checked address per transport; `Web` is an http/https URL (`Address.Web`), used for a role's `icon` |
| Live session | `LiveSession` = the `Live` session record with its `Runner` address |
| Wait reason | `WaitReason` = `Ready | Replaced | Predecessor { task } | Contract { parent } | ReviewQueue | Capacity { staff } | Paused { staff } | NoSession { staff } | Budget | Unsettled { task, attempt }`; admission answers are its `Ready`, `Predecessor`, `Contract` and `Replaced` tags |
| Staff liveness | `StaffLiveness` = `Waiting { pid } | Active { at } | Quiet { since } | Gone { since }`: one live or paused staff session's derived liveness from its local record and latest runner observation; `pid` is a positive `ProcessId`, `wait` holds its idle wait process, `Active.at` is the last activity, and `Quiet.since` / `Gone.since` is that last activity when silence began |
| Owner-wait badge | `WaitKind` = `System | Guidance | Question | Proposal | Activation` |
| Project name | `ProjectName` = lowercase letters, digits and dashes, beginning with a letter, at most 64 characters (`billing-v2` yes; `Billing V2` and `2nd-try` no) |
| Brief | `Brief` = the staff instruction text; carried as `brief` on Task, TaskDraft, PartDraft, Stage, Direction, Standard, Rule and Artifact, as `handsOver` and `expectsBack` on Relation, and on the Raised task correction (`work send-back`) and relayed `Back` move together with `summary` |
| Summary | `Summary` = `{ lead, points }`: owner-facing text in Pyramid order, one `lead` sentence then a non-empty list of supporting `points`; carried on Direction, Standard, Responsibility, Relation, Task (and TaskDraft/PartDraft), and on the Raised task correction (`work send-back`) and relayed `Back` move together with `brief` |
| Page connection | `PageConnection` = `Live { at } | Stale { since }`: the browser's last successful page read; never journaled |
| Relayed move | `ActMove` = `Answer | SendBack | Back | TakeAsIs | TryAgain | Drop | Accept | Settings | AddBudget | Remove | Start | Split | Usage { session, tokens } | Activation { step: Resume | Relaunch | Rollback }` |
