# Relay the owner's acts

The bound host relays the owner's instruction as an **Act**. The Act records the owner's words
and one exact target; the target's bucket decides whether it applies at once or waits for the
owner's yes.

```sh
work act relay "$ARISTOTELES_TOKEN" --on=<read> --file=act.yaml
work act accept <act-key> --on=<read>
work act decline <act-key> --on=<read> --why=<reason>
work act withdraw <act-key> --on=<read> --why=<reason>
```

## The three buckets

- **Direct** — applies at once as the owner's act: an answer to an owner question, a fix send
  back, a raised brief correction, take as is, try again, or start work.
- **Ask** — recorded as asked until the owner accepts or declines: `End`, `Drop`, and `Accept`
  (a task fix, staffing, a project-wide direction, a responsibility edit, or a new role).
- **Judged** — `Split` carries the host's risk judgement. The host says `Direct` or `Risky`
  with a reason; a risky split waits for the owner's yes.

Do not relay a session end, a reviewing send back, a contract, onboarding activation, or task
review. A stale ask stays asked; its yes is refused, and the host may withdraw it with a reason.

## The act file

An act file names its key, the owner's words, and the target. The target is one of these
checked shapes:

```yaml
# schema: RelayedActDraft
key: act:try-again
words: The owner asks for one more local attempt.
target:
  _tag: TryAgain
  task: task:example
```

### Answer

```yaml
# schema: RelayedActDraft
key: act:answer-one
words: The owner chose the local catalog.
target:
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
target:
  _tag: SendBack
  proposal: proposal:direction
  why: The owner wants the safer method.
```

### Back (a raised brief correction)

```yaml
# schema: RelayedActDraft
key: act:back
words: The owner corrected the goal.
target:
  _tag: Back
  task: task:example
  goal: Explain the result in one paragraph.
  why: The owner corrected the goal.
```

### TakeAsIs

```yaml
# schema: RelayedActDraft
key: act:take-as-is
words: The owner accepts the result as it stands.
target:
  _tag: TakeAsIs
  task: task:example
  why: The owner accepts the result as it stands.
```

### TryAgain

```yaml
# schema: RelayedActDraft
key: act:try-again
words: The owner asks for one more local attempt.
target:
  _tag: TryAgain
  task: task:example
```

### Start

```yaml
# schema: RelayedActDraft
key: act:start
words: The owner says start work.
target:
  _tag: Start
```

### End

```yaml
# schema: RelayedActDraft
key: act:end
words: The owner says end the project.
target:
  _tag: End
```

### Drop

```yaml
# schema: RelayedActDraft
key: act:drop
words: The owner drops this task.
target:
  _tag: Drop
  task: task:example
  why: The owner drops this task.
  found: { _tag: NotStarted, evidence: [{ _tag: Quote, file: notes.md, lines: { first: 1, last: 1 }, text: Nothing was written., source: { _tag: None }, target: { _tag: None } }] }
```

A relayed drop of a started attempt carries the same `found` observation as a direct drop:
`Finished`, `NotStarted`, or `Partly`, each with observation evidence.

### Accept

```yaml
# schema: RelayedActDraft
key: act:accept
words: The owner accepts the staffing proposal.
target:
  _tag: Accept
  proposal: proposal:staffing
```

### Split

```yaml
# schema: RelayedActDraft
key: act:split
words: The owner wants the work split into the schema and report parts.
target:
  _tag: Split
  task: task:parent
  partition:
    why: The result has two independent deliverables.
    reviewFit: The parent reviews both parts together.
    parts:
      - task: task:schema
        name: Write the schema
        goal: Publish the schema.
        role: role:writer
        order: { _tag: Independent }
        why: The schema is one deliverable.
      - task: task:report
        name: Write the report
        goal: Publish the report.
        role: role:writer
        order: { _tag: Serial, after: [task:schema], needs: Result }
        why: The report uses the schema.
  risk: { _tag: Risky, why: The split changes the result's boundary. }
```

## After relay

A direct target applies in the same append as the Act. An ask or a risky split prints the act
key; the owner can accept, decline, or ask the host to withdraw. `work wait` shows the act and
its state. An act that was applied records the event number that applied it; a declined act
keeps the owner's decline distinct from the host's withdrawal.

The owner may also act on the page. The page and CLI record the same checked act and read the
same journal.

## Refusals

- `WrongActor` — only the bound host relays; only the owner accepts or declines; only the
  relaying host withdraws its own ask.
- `WrongMove` — the target is not a legal move in the current phase.
- `Stale` — the read is behind the journal; wait again.
- `InvalidInput` — the act file or target shape is not checked; read the shapes above.
- `InvalidEvidence` — a target that needs evidence did not provide a checked observation.
- `Unavailable` — the target cannot be applied now, for example a task that is not raised.
