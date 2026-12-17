---
"agentsrc": patch
---

## Sync

### Skill update checks across repositories

Arc now scopes GitHub update-check metadata budgets per repository, falls back to a blobless Git
tree listing when the GitHub API is rate-limited, and clears the update-check spinner before
printing warnings.
