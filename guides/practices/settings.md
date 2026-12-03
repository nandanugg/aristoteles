# Settings

## The settings value

A settings value uses `_tag: Settings` and states two project-wide numbers: `retryLimit` and
`hostWait`.

`retryLimit` is how many times a review may send a task back before the next break raises
`Tries`. `hostWait` is how many whole minutes (one or more) the host waits for a launched pane's words before it stops waiting.
The retry limit is a whole count, zero or more; zero retries means the first break raises.

A staff's model and launch command are not settings: they stay in the staffing plan and change
by a staffing proposal (guides/practices/staffing.md).

## Running work keeps its values

The retry limit is pinned per attempt when the attempt begins (and when a parent collects its
parts). An attempt in progress keeps the limit it began under: an accepted settings change does
not move it, and its review still raises at that older limit. The next attempt that begins after
the acceptance reads the accepted settings and pins the new limit. The host wait is not stored on
a session: `work session launch` reads the accepted value once when its wait begins, so a later
acceptance does not move a wait already under way.

## When to change them

Change the retry limit when reviews show a task reworked beyond what its work needs, and change
the host wait when a pane takes longer than the owner is willing to wait. Give the person the
evidence for the change and let them decide.
