# Handoff from an existing app harness

Use instruction documents as evidence for guidance. Map broad responsibilities to roles and
each independent validator condition to a rule. Read the validator's tests and invocation
before choosing the rule scope. Include the local command, arguments, and expected output for
the exact condition. The task runs those commands in ReadyToReview
(guides/practices/guidance.md).

In the assessment report, name each duplicate check or conflicting retry loop the app harness
must hand off, with the file and invocation the owner needs to change. Retain separately owned
publishing and other integrations and identify where they run.

Review commands only observe the target (guides/practices/live-work.md). A harness check that
writes to the reviewed output is not a review command; name it as a change the owner must make.
