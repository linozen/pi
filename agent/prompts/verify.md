---
description: Run applicable project checks and report verified vs unverified state
argument-hint: "[scope]"
---
Verify ${@:-the current change} using the project's existing test/build commands:

1. Run the smallest relevant local checks first, then broader integration checks if applicable.
2. Do not edit source or tests just to silence failures, and do not mutate remote hosts without approval.
3. Report exact commands, pass/fail outcomes, and anything left unverified.
