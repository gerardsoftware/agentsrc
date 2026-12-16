---
"agentsrc": patch
---

Arc now checks GitHub skills for updates with one shared file listing per repository and ref. For
project skills, sync can download individual files when line endings make a change hard to identify.
Arc falls back to Git when it cannot verify the result.
