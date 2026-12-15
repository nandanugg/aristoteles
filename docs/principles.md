# Principles

Every change to Aristoteles is reviewed against these rules, and a breach is sent back. The build
gates enforce the mechanical rules; the rest is judgment. "The maintainer" is the person who rules
on new names, types and flows.

## Before you add any type, name, move or flow

The most common send-back is a new type or flow for something the system already covers. Before
adding anything, work through these steps in order:

1. **Search** what exists:
   - `docs/names.md`, which holds every ruled word;
   - the line tables in `src/domain/project/events.ts`;
   - the generic shapes: `Version<T>`, `Proposal`, `limitOf`, and `line`/`protocol`;
   - the derived questions in `core/derived/project/`: what is unsettled, who owes the next move,
     whether a part may start, and why it waits.

   Ask whether a current flow already does this:

   | Need | Existing flow |
   | --- | --- |
   | An approval | A proposal, its review, and for a Major change the owner's accept |
   | A version change | The direction difference check |
   | A person confirming | The owner reviews a Major guidance proposal waiting for the owner |
   | Waiting | A `WaitReason` |
   | A failure | `raise`, then a fix |
2. **Reuse** it as it is, if it fits.
3. Otherwise, **extend** an existing union with a variant, or **parameterize** an existing generic
   shape.
4. Only if none of that fits, **propose** a new type, name, move or flow, and **stop** for the
   maintainer's ruling before landing it. List it, and say why steps 1 to 3 did not fit.

Never add:
- a parallel type for an existing idea;
- a second copy of a fact;
- a `next` self-loop for a different act;
- a wrapper type that only holds another type;
- a new word for an existing idea.

A request that seems to ask for a new thing still goes through steps 1 to 4. If an existing flow
covers it, say so and use it.

## Types

1. **One type set.** The engine and the browser share the same strict Effect schemas. A proposal
   that breaks the spec must fail to type-check.
2. **No illegal states.**
   - Use tagged sums, never independent nullable fields or flags that can disagree.
   - Views derive from their source, with every role shown once.
   - A shown number is an estimate or "No estimate".
3. **Records hold immutable things by value:** versions, accepted proposals, evidence. Live things
   are owned by their owner or derived. They are never copied into another live record.
4. **Generic shapes over one-offs:** `line`, `Proposal`, `Version<T>`, review facts, `limitOf`.
   Reuse a shape before adding one.
5. **Facts decide the move;** there is no chosen verdict. One move is one act:
   - never one move name for two different acts;
   - never a `next` self-loop standing for something else.
6. **Shared shapes are higher-order functions** that the engine and the page both use.

## Names

7. **Names are sacred.**
   - Use common words with their everyday meaning.
   - Reuse an existing word for an existing idea: `submit`, `remove`, `release`, not `submitFix`,
     `withdrawFix`, `releaseFixReview`.
   - Never bring back a removed name.
8. **A name must not read as something else.** Counter-examples:
   - `Maker`: is it the task's creator?
   - `Receipt`: is it a payment?
   - `Address`: is it a pane or a repository?
   - `Parallel { after }`: is it a contradiction?

   A state is a condition, not an actor or an action. First ask whether a thing is a state at all.
9. **Every new state, move, tag or record field goes to the maintainer** in the names table of
   `docs/names.md`. Nothing new ships unruled.

## Relations and keys

10. **No ids.**
    - A `SomethingKey` exists only for a map, `Map<SomethingKey, Something>`.
    - The key may name an entry of that map from elsewhere in the same project; the fold resolves it
      and refuses a missing one.
    - A thing that is in no map has no key.
11. **A relation lives in one place.** Never store a link on both sides, such as `task.fix` with
    `proposal.subject`, or `child.parent` with `partition.parts[].task`. One side owns the link;
    the other side derives it.
12. **Relations between live records live in the journal,** for example which session runs which
    attempt. State is derived from events.

## Paths

13. **Short paths.**
    - No state or move that adds no information.
    - No circular path.
    - No tag that repeats what the event's `from` already says.
14. **No hidden transitions.**
    - Every state change of a line comes from that line's own event and an edge in its table.
    - Consequences are explicit moves in the same transaction.
15. **Executor lifetime.** A Paused session holds its work. Work moves only after the session is
    Ended and its process has stopped.
16. **Seen, not just asked.** Whatever advances an agent's read position first shows that agent the
    relevant changes.

## Process

17. **Model first, in small proof units.**
    - Check only the approved fault classes.
    - Aim for about 2 minutes per check, with a 10-minute cutoff.
18. **Only the latest is kept.**
    - Replaced code, checks, fixtures and tests are deleted in the same unit.
    - There is one store format. Older formats are refused, with no migration.
19. **Each unit must pass, before it is done:**
    - both typechecks;
    - the full suite;
    - all checks and mutants;
    - the witnesses;
    - the private-name check;
    - zero new architecture findings.

    Each unit makes one commit per concern. Agents never push; the maintainer pushes.
20. **Docs state the current implementation:** no history, no dates, no version numbers that rot.
