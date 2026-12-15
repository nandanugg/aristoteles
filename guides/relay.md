# Relay the owner's acts

The bound host relays the owner's instruction as an **Act**. The Act records the owner's
words and one exact move; the move applies at once, in the same append as the Act. Every
owner decision after onboarding goes through the host this way: the owner tells the host in
conversation, and the host relays the checked move with their words. The Project page is
read-only after onboarding and offers no owner controls; the owner tells the host. Onboarding
also keeps the page's **Accept and activate** button, and the host may relay `Start` instead.

```sh
work act relay "$ARISTOTELES_TOKEN" --on=<read> --file=act.yaml
```

A move is one of the ruled line moves with its checked input: an answer, a proposal
decision, a task correction, take as is, try again, a drop, a settings change, an added
budget, a start during onboarding, or a split. A move that is not legal in the current
phase is refused at relay; there is no asked or declined act and no later yes.

## Owner decisions and their acts

- **Answer** — the owner's answer to an open question addressed to the owner.
- **Accept** — the owner accepts the exact proposal waiting for the owner (a Major change,
  an onboarding draft, or a guidance, staffing, responsibility or role proposal).
- **SendBack** — the owner sends a proposal waiting for the owner back to its draft with their
  words as the reason.
- **Remove** — the owner removes a proposal waiting for the owner, recording their reason.
- **Start** — during onboarding, the owner's "accept and activate": it accepts every waiting
  onboarding draft and moves the project into activation in the same transaction, with their
  words recorded. Outside onboarding it is refused.
- **Settings** — after activation, the owner's settings change; it opens and accepts the
  Settings draft in the same append.
- **Back** — the owner corrects a raised task's owner summary, staff brief and reason.
- **TakeAsIs** — the owner keeps a raised result as it stands with their reason.
- **TryAgain** — the owner asks the pipeline for one more retry.
- **Drop** — the owner drops a task with their reason and the checked finding when one is
  needed.
- **AddBudget** — the owner extends a run's budget with the same `Budget` value the task's
  `addBudget` move takes.
- **Split** — the owner splits a task by meaning and deliverable.

An in-conversation request to change a draft waiting for the owner is their send back, not a
new proposal: relay `SendBack` with their words, revise the same proposal, and resubmit it as
the next version. Never open a second proposal to replace the one they asked to change.

Do not relay a session end, a reviewing send back, an acceptance of a Contract proposal, or
a task review. A stale relay is refused: the move changed after the read the host used.
Relay again from the current read when the move is still what the owner asks for.

## The act file

An act file names its key, the owner's words, and the move. The move is one of these
checked shapes:

```yaml
# schema: RelayedActDraft
key: act:try-again
words: The owner asks for one more local attempt.
move:
  _tag: TryAgain
  task: task:example
```

### Answer

```yaml
# schema: RelayedActDraft
key: act:answer-one
words: The owner chose the local catalog.
move:
  _tag: Answer
  owner: { _tag: Project }
  key: question:catalog
  answer: { _tag: OneChoice, picked: 0 }
```

The `owner` is the question's owner line: `{ _tag: Project }`, `{ _tag: Proposal, key }`, or
`{ _tag: Task, key }`. `key` is the question key. The answer uses the same checked form as
`work answer`.

### SendBack

```yaml
# schema: RelayedActDraft
key: act:send-back
words: The owner wants the safer method.
move:
  _tag: SendBack
  proposal: proposal:direction
  why: The owner wants the safer method.
```

### Remove

```yaml
# schema: RelayedActDraft
key: act:remove
words: The owner does not want this proposal.
move:
  _tag: Remove
  proposal: proposal:direction
  why: The owner does not want this proposal.
```

### Start (onboarding activation)

```yaml
# schema: RelayedActDraft
key: act:start
words: The owner accepts the onboarding and wants work to start.
move:
  _tag: Start
```

### Accept

```yaml
# schema: RelayedActDraft
key: act:accept
words: The owner accepts the staffing proposal.
move:
  _tag: Accept
  proposal: proposal:staffing
```

### Back (a raised task correction)

```yaml
# schema: RelayedActDraft
key: act:back
words: The owner corrected the brief and summary.
move:
  _tag: Back
  task: task:example
  summary:
    lead: Billing requests keep their order under load.
    points:
      - Concurrent writes no longer reorder queued requests.
      - A serial check proves the fixed queue.
  brief: Preserve billing order under load.
  why: The owner corrected the brief.
```

`Back` carries `summary`, `brief` and `why`, and replaces both the owner-facing Pyramid
`summary` and the staff `brief`. The owner reads the summary; staff read the brief.

### TakeAsIs

```yaml
# schema: RelayedActDraft
key: act:take-as-is
words: The owner accepts the result as it stands.
move:
  _tag: TakeAsIs
  task: task:example
  why: The owner accepts the result as it stands.
```

### Settings

```yaml
# schema: RelayedActDraft
key: act:settings
words: The owner wants two retries and a five-minute host wait.
move:
  _tag: Settings
  retryLimit: 2
  hostWait: 5
  why: Reviews often need a second try.
```

A relayed settings change applies at once as the owner's acceptance, after activation; no
review and no separate yes. A value equal to the current settings is refused with `Change at
least one setting.`

### Drop

```yaml
# schema: RelayedActDraft
key: act:drop
words: The owner drops this task.
move:
  _tag: Drop
  task: task:example
  why: The owner drops this task.
  found:
    _tag: NotStarted
    evidence:
      - source: { _tag: Artifact, name: billing-service }
        observed: { _tag: Quote, file: src/billing/queue.ts, lines: { first: 1, last: 1 }, text: The queue change was not written. }
```

A relayed drop of a started attempt carries the same `found` observation as a direct drop:
`Finished`, `NotStarted`, or `Partly`, each with observation evidence that names the artifact it
observed. Dropping a working task asks its staff to stop first; the staff confirms with the
finding.

### AddBudget

```yaml
# schema: RelayedActDraft
key: act:add-budget
words: The owner adds more room to the run.
move:
  _tag: AddBudget
  task: task:example
  value:
    tokens: { _tag: Limited, max: 50000 }
    minutes: { _tag: Unlimited }
```

### Split

```yaml
# schema: RelayedActDraft
key: act:split
words: The owner wants the ticket split into the API and its check.
move:
  _tag: Split
  task: task:parent
  partition:
    why: The result has two independent deliverables.
    reviewFit: The parent reviews both parts together.
    parts:
      - task: task:api
        name: Build the API
        summary:
          lead: The API serves the new contract with its documented routes.
          points:
            - Only the changed endpoint behavior ships.
        brief: Ship the API change.
        stage: Build
        reviewer: role:reviewer
        order: { _tag: Independent }
        why: The API is one deliverable.
        labels: []
        artifact: { _tag: Named, name: api, instance: api }
      - task: task:check
        name: Verify the API
        summary:
          lead: A check proves the shipped API meets its contract.
          points:
            - It runs after the API change is reported.
        brief: Prove the API change.
        stage: Check
        reviewer: role:reviewer
        order: { _tag: Serial, after: [task:api], needs: Result }
        why: The check uses the API.
        labels: []
        artifact: { _tag: Named, name: api, instance: api-check }
```

## After relay

Every move applies in the same append as the Act. The applied event number is recorded on
the act's `Applied` phase; `work wait` shows the act, its spoken words, its move, and the
event that applied it. A relayed Settings act opens and accepts the Settings draft in the
same batch; a relayed Start accepts every waiting onboarding draft and advances onboarding
activation in the same batch. There is no asked act to accept, decline, or withdraw.

The owner's choices are made in conversation with the host. During onboarding the owner may
also use the page's **Accept and activate** button; it performs the same acceptance and
activation without a relayed act. After onboarding the page is read-only: it shows the
live workflow, the guidance pipeline with a waiting proposal's change diff, the staff sidebar
and the folder projects page, and tells the host what to decide.

## Refusals

- `WrongActor` — only the host relays: the bound host after activation, or the host's live
  session during onboarding.
- `WrongMove` — the move is not legal in the current phase.
- `Stale` — the read is behind the journal or the move changed after the read; wait again.
- `InvalidInput` — the act file or move shape is not checked; read the shapes above.
- `InvalidEvidence` — a move that needs evidence did not provide a checked observation.
- `Unavailable` — the move cannot be applied now, for example a task that is not raised, or
  a relayed Start outside onboarding.
