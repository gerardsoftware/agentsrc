# CI

## Verify a Checkout

```bash
arc sync --frozen-lockfile
```

When `CI` is set, `arc sync` and its alias `arc install` already use frozen mode. The check fails if
the manifest, lockfiles, installed skills, or agent settings disagree. It leaves files unchanged.

If the job starts with only the manifest and lockfiles, install the missing files first. To catch
missing files that should be committed, run the check before any installation step.

## Install on a Fresh Runner

```bash
arc sync --no-frozen-lockfile --yes
```

This allows Arc to download dependencies, write agent settings, and update lockfiles. Use `--yes`
only when you trust the configured sources. Review any changes to tracked files before publishing
them.

For a single feature, use `arc skills install` or `arc mcp install` with the same flags. Omit the
source argument. Providing a source adds it to the manifest and conflicts with `--frozen-lockfile`.

## Skip Sync

Use `arc sync --no-ci` in a shared script or Git hook. When `CI` is set, the command exits
successfully before reading the manifest. Other sync commands in the job still run.

To skip every `arc sync` or `arc install` invocation in a job, set `AGENTS_SYNC=0`.
