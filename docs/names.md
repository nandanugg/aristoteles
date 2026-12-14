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
| State | `Accepted`, `Activating`, `Active`, `Answered`, `Applied`, `Asked`, `Declined`, `Done`, `Drafting`, `Dropped`, `Ended`, `Live`, `Onboarding` |
| State | `Open`, `Paused`, `Raised`, `ReadyToReview`, `Removed`, `Requested`, `Reviewing`, `RollingBack`, `Sent`, `Split`, `Started`, `Starting` |
| State | `WaitingForOwner`, `Working` |
| Move | `accept`, `addBudget`, `answer`, `apply`, `applyFix`, `assess`, `assign`, `back`, `cancel`, `drop` |
| Move | `joinParts`, `next`, `open`, `raise`, `recheck`, `redistribute`, `release`, `remove`, `report`, `restart`, `review` |
| Move | `sendBack`, `split`, `start`, `submit`, `takeAsIs`, `tooBig`, `track`, `tryAgain` |
| Move | `close`, `stop`, `stopped`, `relay`, `withdraw`, `decline` |
| Tag | `Accepted`, `Activating`, `Active`, `Answered`, `Anyone`, `Artifact`, `Assessed`, `Assigned`, `Assignee`, `Attempt` |
| Tag | `Act`, `Answer`, `Applied`, `Asked`, `Back`, `Declined`, `Direct`, `Drop`, `Risky`, `SendBack`, `Start`, `TakeAsIs`, `TryAgain`, `Accept` |
| Tag | `Attempted`, `Available`, `Break`, `Breaks`, `Brief`, `BrokenPromise`, `Budget`, `CollectedResults`, `Command`, `CommandOutput`, `Company`, `Completion`, `Contract`, `ContractWrong`, `Deleted` |
| Tag | `Delegation`, `Direction`, `Done`, `Drafting`, `Dropped`, `Ended`, `Engine`, `Estimated`, `Everywhere`, `File` |
| Tag | `Fix`, `Finished`, `Guidance`, `Holds`, `Host`, `Human`, `Independent`, `InvalidEvidence`, `InvalidInput`, `Limited`, `Live` |
| Tag | `Leaf`, `Local`, `MadeUp`, `Many`, `ManyChoices`, `Markdown`, `Marked`, `Matrix`, `Misses`, `MovingArtifact`, `NoCapacity` |
| Tag | `NoEstimate`, `NoResult`, `NoRule`, `None`, `NotReported`, `NotStarted`, `Onboarding`, `One`, `OneChoice`, `Open`, `Owner` |
| Tag | `Parallel`, `Parent`, `Part`, `Partition`, `Partly`, `Passage`, `Paused`, `Pick`, `Pipeline`, `Present`, `Project`, `Prompt` |
| Tag | `Proposal`, `Proposer`, `Question`, `Quote`, `Raised`, `ReadyToReview`, `Recipient`, `Refusal`, `Refused`, `Removed`, `Result` |
| Tag | `Reported`, `Repository`, `Responsibility`, `Retained`, `RetiredSession`, `Reuse`, `Recheck`, `Review`, `ReviewStopped`, `Reviewed`, `Reviewer`, `Reviewing`, `Revision`, `RollingBack` |
| Tag | `Role`, `Rule`, `Sender`, `Sent`, `Serial`, `Session`, `SessionEnded`, `Settings`, `ShortAnswer`, `Snapshot`, `Split`, `Staff`, `Staffing` |
| Tag | `StaffingMinimum`, `Stale`, `Standard`, `Started`, `Starting`, `Subagent`, `System`, `Task`, `TooBig` |
| Tag | `Tries`, `Succeeded`, `Unassessed`, `Unavailable`, `Unlimited`, `Unmarked`, `Used`, `Version`, `Waiting`, `WaitingForOwner`, `Where` |
| Tag | `Read`, `Write`, `Work`, `Working`, `WrongActor`, `WrongMove`, `WrongTask` |
| Tag | `Interference`, `Requested` |
| Tag | `Ready`, `Replaced`, `Predecessor`, `ReviewQueue`, `Capacity`, `NoSession`, `Unsettled` |
| Tag | `Running`, `Failed` |
| Tag | `Awaiting`, `Introduction`, `Report`, `Choose`, `Assign`, `Assess`, `DraftFix`, `Stop` |
| Tag | `Pane`, `Thread`, `Environment`, `Runner`, `Web` |
| Tag | `Ask`, `Judged`, `Unstaffed`, `Staffed`, `Inside`, `Outside` |
| Tag | `Relay`, `Activation` |
| Field | `_tag`, `accepted`, `acceptedIn`, `access`, `account`, `actor`, `acts`, `address`, `after`, `answer`, `approvedIn`, `artifacts`, `askedIn`, `assessment`, `assignment`, `cause` |
| Field | `at`, `attempt`, `automaticRetry`, `basis`, `before`, `breaks`, `brief`, `by`, `cells`, `changed` |
| Field | `changedIn`, `code`, `columns`, `command`, `commit`, `contents`, `contract`, `direction`, `duties` |
| Field | `environment`, `estimate`, `evidence`, `examples`, `exit`, `expects`, `expectsBack`, `facts`, `feedback`, `file`, `files` |
| Field | `findings`, `first`, `fix`, `folder`, `found`, `from`, `handsOver`, `hash`, `holds`, `hostWait`, `icon`, `id`, `image`, `in`, `input` |
| Field | `handle`, `introduction`, `key`, `kind`, `knownBreaks`, `last`, `lastAttempt`, `launch`, `lead`, `line`, `lines`, `max` |
| Field | `members`, `minutes`, `missed`, `model`, `move`, `name`, `needs`, `number`, `observed`, `openedIn`, `options`, `order` |
| Field | `operations`, `outcomes`, `owner`, `parent`, `partition`, `parts`, `path`, `phase`, `picked`, `picks`, `plan`, `points`, `previous`, `next`, `promises` |
| Field | `previousContents`, `proposal`, `proposals`, `proposer`, `provider`, `question`, `questions`, `queuedIn`, `read` |
| Field | `reason`, `relations`, `relayedBy`, `ref`, `repaired`, `reportedIn`, `repository`, `responsibility`, `result`, `retained`, `retryCount`, `retryLimit`, `review`, `reviewFit`, `reviewerResponsibility` |
| Field | `risk`, `role`, `roles`, `rows`, `rules`, `scope`, `session`, `sessions`, `share`, `source` |
| Field | `staff`, `staffedIn`, `staffing`, `stage`, `stages`, `standards`, `startedIn`, `state`, `status`, `stderr`, `stdout` |
| Field | `subagents`, `subject`, `subscription`, `subscriptions`, `summary`, `task`, `tasks`, `text`, `thread`, `to`, `tokens`, `usage`, `usageWindow` |
| Field | `value`, `verification`, `version`, `where`, `why`, `words`, `work`, `count` |
| Field | `criterion`, `doneIn`, `results` |
| Field | `removed`, `unaffected` |

## Types

These name a checked sum, not a line state, move, tag or record field, so the name gate reads the
table above only.

| Type | Ruled names |
| --- | --- |
| Guidance item | `Version` = `{ kind, name, number }`, a reference to one accepted guidance version; a `Pick` names the versions an onboarding project follows |
| Relation | `Relation` = `{ name, from, to, kind, summary, handsOver, expectsBack }`: an arrow between two unique stage names of one direction, never a stage to itself; `kind` is `Delegation | Completion`, every stage has exactly one outgoing Completion, and a Completion names the stage whose role reviews work in its `from` stage |
| Part order | `PartOrder` = `Independent | Serial { after, needs } | Parallel` |
| Return reason | `ReturnReason` = `Break | Reuse | BrokenPromise | Recheck` |
| Work feedback | `Feedback<Result>` = `Review { ...result, breaks } | BrokenPromise { promises }`; `ReturnReason` reuses it with `Break` |
| Review facts | `ReviewFacts = reviewFactsOf(PromptRule, Quote)`; `TaskReviewFacts = reviewFactsOf(PromptCriterion, Evidence)` |
| Task evidence | `Evidence` = `Quote { source } | CommandOutput { source }`; `source` = `None | Part { task, doneIn } | Artifact { name }` |
| Item state | `ItemState` = `None | Revision { ref } | Snapshot { evidence }`; recorded with a Done result |
| Grouped review | `ReviewGroup` = a non-empty `ReviewMember` list, one entry per task; `ReviewMember` = `{ task, facts }` |
| Returned result | `Sent.previous` = `PreviousResult` = `None | Present { result }` |
| Operation | `Operation` = `{ kind, handle, status, previous }`; `OperationStatus` = `NotStarted | Running | Succeeded | Failed { evidence }`; `previous` = `None | Present { handle }` |
| Token count | `TokenCount` = a non-negative integer count of measured tokens |
| Limit | `Limit<T>` = `Unlimited | Limited { max }`: one shape for every dimension that is absent or capped |
| Run budget | `Budget` = `{ tokens, minutes }`; `BudgetMinutes` = a non-negative integer (`countFrom(0)`, at least 1 where it is a limit); `BudgetState` = tagged `Available | Used`; `ConcurrencyLimit` = positive integer (`countFrom(1)`); each budget dimension is `Limit<TokenCount>` or `Limit<BudgetMinutes>` with `max >= 1` on a limit, and at least one dimension is `Limited` |
| Session usage | `Usage` = `NotReported | Reported { tokens }` |
| Runner | `Runner` = `Pane { id } | Thread { thread, environment }`: where a session runs, named by its address tag; `runnerId` returns the checked `Address.Runner` |
| Address | `AddressKind` = `Pane | Thread | Environment | Runner | Repository | Web`: one checked address per transport; `Web` is an http/https URL (`Address.Web`), used for a role's `icon` |
| Live session | `LiveSession` = the `Live` session record with its `Runner` address |
| Wait reason | `WaitReason` = `Ready | Replaced | Predecessor { task } | Contract { parent } | ReviewQueue | Capacity { staff } | Paused { staff } | NoSession { staff } | Budget | Unsettled { task, attempt }`; admission answers are its `Ready`, `Predecessor`, `Contract` and `Replaced` tags |
| Owner-wait badge | `WaitKind` = `System | Guidance | Relay | Question | Proposal | Activation` |
| Project name | `ProjectName` = lowercase letters, digits and dashes, beginning with a letter, at most 64 characters (`billing-v2` yes; `Billing V2` and `2nd-try` no) |
| Brief | `Brief` = the staff instruction text; carried as `brief` on Task, TaskDraft, PartDraft, Stage, Direction, Standard, Rule and Artifact, as `handsOver` and `expectsBack` on Relation, and on the Raised task correction (`work send-back`) and relayed `Back` move together with `summary` |
| Summary | `Summary` = `{ lead, points }`: owner-facing text in Pyramid order, one `lead` sentence then a non-empty list of supporting `points`; carried on Direction, Standard, Responsibility, Relation, Task (and TaskDraft/PartDraft), and on the Raised task correction (`work send-back`) and relayed `Back` move together with `brief` |
