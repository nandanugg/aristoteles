# Relay the owner's acts

The bound host relays the owner's instruction as an **Act**. The Act records the owner's words
and one exact move; the move's bucket decides whether it applies at once or waits for the
owner's yes. A move is one of the ruled line moves with its checked input: an answer, a send
back, a task correction, a start, a drop, an accept, a settings change, or a split.

```sh
work act relay "$ARISTOTELES_TOKEN" --on=<read> --file=act.yaml
work act accept <act-key> --on=<read>
work act decline <act-key> --on=<read> --why=<reason>
work act withdraw <act-key> --on=<read> --why=<reason>
```

## The three buckets

- **Direct** — applies at once as the owner's act: an answer to an owner question, a send back
  of a proposal waiting for the owner, a raised task correction, take as is, try again, start
  work, or a settings change.
- **Ask** — recorded as asked until the owner accepts or declines: `Drop` and `Accept`
  (a task fix, staffing, a project-wide direction, a responsibility edit, or a new role).
- **Judged** — `Split` carries the host's risk judgement. The host says `Direct` or `Risky`
  with a reason; a risky split waits for the owner's yes.

Do not relay a session end, a reviewing send back, a contract, onboarding activation, or task
review. A stale ask stays asked; its yes is refused, and the host may withdraw it with a reason.

When the owner asks in conversation for a change to a draft waiting for her, that request is
her send back. Relay `SendBack` with her words, revise the same proposal, and resubmit it as the
next version. Never open a second proposal to replace the one she asked to change.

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

### TryAgain

```yaml
# schema: RelayedActDraft
key: act:try-again
words: The owner asks for one more local attempt.
move:
  _tag: TryAgain
  task: task:example
```

### Start

```yaml
# schema: RelayedActDraft
key: act:start
words: The owner says start work.
move:
  _tag: Start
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
observed.

### Accept

```yaml
# schema: RelayedActDraft
key: act:accept
words: The owner accepts the staffing proposal.
move:
  _tag: Accept
  proposal: proposal:staffing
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
  risk: { _tag: Risky, why: The split changes the result's boundary. }
```

## After relay

A direct move applies in the same append as the Act. An ask or a risky split prints the act
key; the owner can accept, decline, or ask the host to withdraw. `work wait` shows the act and
its state. An act that was applied records the event number that applied it; a declined act
keeps the owner's decline distinct from the host's withdrawal.

The owner may also act on the page. The page and CLI record the same checked act and read the
same journal.

## Refusals

- `WrongActor` — only the host relays: the bound host after activation, or the host's live
  session during onboarding. Only the owner accepts or declines; only the relaying host
  withdraws its own ask.
- `WrongMove` — the move is not legal in the current phase.
- `Stale` — the read is behind the journal; wait again.
- `InvalidInput` — the act file or move shape is not checked; read the shapes above.
- `InvalidEvidence` — a move that needs evidence did not provide a checked observation.
- `Unavailable` — the move cannot be applied now, for example a task that is not raised.
