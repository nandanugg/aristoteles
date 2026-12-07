# Handoff from an existing app harness

Use instruction documents as evidence for guidance. Map broad responsibilities to roles and
each independent validator condition to a rule. Read the validator's tests and invocation
before choosing the rule scope. Include the local command, arguments, and expected output for
the exact condition. The task runs those commands in ReadyToReview
(work guide task).

In the assessment report, name each duplicate check or conflicting retry loop the app harness
must hand off, with the file and invocation the owner needs to change. Retain separately owned
publishing and other integrations and identify where they run.

Name every artifact the harness reads or writes, and whether the project may read or write it.
A harness that spans several repositories declares one artifact for each repository path; a
harness that drives a live runtime declares the runtime artifact it reads and the one it writes.
Review commands only observe the artifact (work guide live-work). A harness check that
writes to the reviewed output is not a review command; name it as a change the owner must make.
