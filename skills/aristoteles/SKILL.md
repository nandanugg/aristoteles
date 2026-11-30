---
name: aristoteles
description: Open and host an Aristoteles Project, coordinate draft reviews and staffing, and hand accepted work to the assigned staff.
---

# Host an Aristoteles Project

Run `work` from the project directory. If it is absent from PATH, run `bun <aristoteles>/bin/work.js`.
Keep the CLI, page, and local sessions on the same fresh journal. Set `ARISTOTELES_DB` before opening the project when you need an isolated run. `.work/assess` and `.work/drafts` are project folders, not journal data.

1. Use the assessment to draft the host, pipeline, work roles, and initial host staff. Fill every `REPLACE` value in `project.yaml`; `work onboard check --file=project.yaml` fails while one remains and does not write the journal. The owner opens the journal from their own terminal: an AI shell is not a TTY, so do not run the open, the launch, or the activation commands from it. Give the owner this block, with the same absolute project and journal paths that your shell uses:

   ```sh
   cd <the project directory>
   export ARISTOTELES_DB="<the project directory>/.work/journal.db"
   work onboard open --file=project.yaml
   work session launch <staff-key>
   ```

   The owner’s name must equal the project’s Git user name (`git config user.name`).
2. Run `work start --detach` with that same `cd` and `ARISTOTELES_DB`, or have the owner run it in the same pane; the AI shell and the owner pane must share the exact journal path. Share the printed local page address with the owner. The page is a project dashboard, not a terminal. The staff acknowledges in the launched pane with `work session ack <session>` and follows the wait command printed with its introduction.
3. Draft and submit the directions, staffing, and responsibility changes through the journal. Use `work status` or `work onboard status` to find the read basis and `work onboard show <proposal-key>` to inspect a draft. A staffing consultation is a Question about the staffing proposal at its current basis. Use `work question owner` and address the proposal as the question’s `owner` in YAML. Wait for the owner’s answer before submitting the draft.
4. A submitted proposal goes to a fresh child of the host’s staff. The child runs `work wait` with its credential, reads the exact draft, and submits review facts. The owner accepts or sends back the reviewed version on the page. A changed version goes through review again.
5. The owner reviews the instruction-file inventory and approves activation from the page. Activation starts a new host pane, not the original host session. In that pane, run `work session ack <session>` and then `work session collect <session>`; collect delivers the private credential and the introduction. Keep the credential private. The owner opens work with **Start work** once the host session is Live. If the original host session was replaced, follow the new pane and its credential.
6. Follow the wait command printed with the new session’s introduction. After your first act, use `work wait <token>` to read your role’s next step. For the first task, send a brief that names one role and pins the accepted direction. The assigned staff work from the pinned brief. The task runs command rules and a fresh child supplies the applicable prompt outcomes and findings.

The owner can run `work activation resume`, `relaunch`, or `rollback` from their terminal when activation needs recovery. `work doctor` names a missing host tool, `work session observe <session>` reports the session phase, and `work stop` stops this project’s detached page. Work stops at Raised until the owner and host decide how to proceed outside the task line. Read the checked reason and evidence in the brief or page.

An `aristoteles.yaml` file is optional. Create it when `work start` should link the model skills into a CLI-specific folder:

```yaml
models:
  local:
    skills: .claude/skills
```

The `launch` template in the opening staff is CLI-specific. It runs with `sh -c` in a new tmux pane; `{session}`, `{model}`, and `{prompt}` are substituted, and `{prompt}` is appended when the template omits it. See the assessment skill for the opening file and the README for Claude Code and Codex examples.

See the assessment skill for journal authoring and the work skill for task and review reports.
