---
description: Summarize current task state, files, checks, and next step
argument-hint: "[scope]"
---
Write a concise Markdown handoff for ${@:-the current task}:

- Goal and current state (done vs remaining).
- Relevant repo/branch/files (with exact paths and line numbers).
- Checks run and what was not verified.
- Exact next concrete action.

Return in chat only; leave out secrets and raw transcripts.
