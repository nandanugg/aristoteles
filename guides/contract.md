# Contracts between dependent parts

Dependent parts may start together only under the current accepted promises between them. The
staff serving the parent's role writes a `Contract` proposal whose subject names the parent
task and whose `promises` is a nonempty list of single-line promises.

Each promise states what one part provides another, never how.
Write each promise so the parent's review can check it.
Cover every dependency between the parallel parts.

A promise names the deliverable one part hands to another and the artifact it lands in. "The
catalog part supplies the checked schema to the report part" is checkable; "the catalog part
runs first" is not. In a multi-repo ticket (Shape C), each promise says which part provides
which artifact's result, and a part that writes an artifact writes only an approved `Write` artifact.

```yaml
# schema: ProposalSubmission
line: Proposal
key: proposal:contract-one
move: submit
input:
  subject: { _tag: Contract, parent: task:parent }
  value: { _tag: Contract, promises: ["The catalog part supplies the checked schema to the report part."], basis: { _tag: None } }
```

A contract proposal is reviewed like every proposal: a fresh review records the built-in rules
and the Minor/Major change-size judgement. A Minor contract is accepted by that review with no
owner gate; a Major one waits for the owner, who decides through the host's relayed `Accept`,
`SendBack`, or `Remove` with their words (work guide relay). A broken promise is a
parent-review finding whose text is exactly one promise, and the parent's return carries
every broken promise with its evidence. It raises the parent with `ContractWrong`, which you
fix with a new `Contract` proposal through the same path. A partition change needs a new
contract: the earlier accepted version no longer admits dependent starts. A task names a stage
for its worker role and the sender chooses its `reviewer` role (any role, including its own for
self-review), served by AI staff. The owner reviews guidance proposals, not Task results.

Wait prints `work onboard submit` when a dependent part waits for its promises. Submit the
contract as an ordinary proposal. A dependent parallel part starts only under the latest
accepted contract for its parent. Independent parts start together without one.

A contract version accepted while parts already started under the old one rechecks every part
pinned to the old version, as any guidance change does (work guide task). The
recheck is judged against the current accepted contract's promises: a new or reworded promise
is changed, and a promise the current contract no longer asks for is removed.
