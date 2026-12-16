# Skills

Use `arc skills` to install skills for a project. Add `-g` to share them across projects or
`--local` to keep them private to your checkout. Use `-a <agent>` to limit the target agents.

## Add Skills

If the project has no manifest, run `arc init` or import existing skills below. Browse a source,
select a skill, then check its status.

```bash
arc skills add vercel-labs/agent-skills --list
arc skills add vercel-labs/agent-skills --skill web-design-guidelines
arc skills list
```

Arc saves the selection in `.agents/agents.toml` and installs it. For a source with multiple skills,
omit `--skill` to open a picker. In scripts, repeat `--skill` for each selection or use
`--skill '*'` for all.

Use `--rename` to install one skill under a different name. Add `--copy` to request copies in each
agent's directory.

```bash
arc skills add vercel-labs/agent-skills --skill web-design-guidelines --rename web-review --copy
```

Use `web-review` in subsequent commands. Arc still checks `web-design-guidelines` for updates.

## Local Skills

For a skill stored in `skills/style/SKILL.md`, run this from the project root.

```bash
arc skills add ./skills/style
```

Keep the leading `./`. Arc reads `skills/style` as a GitHub repository. In `.agents/agents.toml`,
the same directory is `../skills/style` because paths start at the manifest's directory.

Edit the original `SKILL.md`, then run `arc skills update style` to refresh installed copies. Commit
the source directory so teammates and CI can install it.

If the skill already lives in `.agents/skills/style`, run `arc skills add ./.agents/skills/style` to
manage it in place. After edits, run `arc sync`. Removing the skill keeps the source and removes the
links or copies Arc created.

## Import Existing Skills

A `skills-lock.json` file alone does not give Arc control of existing skills. Select the skills to
import when creating the manifest.

```bash
arc init --list
arc init --skill style
arc sync
```

Use `--skill codex:style` to resolve duplicate names or `--skill '*'` to import everything. With
`--yes`, Arc imports only explicit selections. Add `-g` to each command for global imports.

`arc init` leaves existing agent files and manifests unchanged. If the manifest already exists, use
`arc skills add <source>` or edit the manifest.

## Manage Skills

Run `arc skills update --dry-run` to preview upstream changes. A regular install restores pinned
versions. Run `arc skills update <name>` to update one skill or omit the name to update all.

Use `arc skills list -i` to browse, update, or remove skills. In scripts, pass names directly to
`arc skills update` or `arc skills remove`. Removing an inherited skill disables it in your
manifest.

### Conflicts and Local Edits

Arc can restore an installed copy during sync. To keep changes, edit the source and run
`arc skills update <name>`.

If an unmanaged skill has the same name, use `--rename` to keep both. To replace it, preview
`arc skills install --force --dry-run` first. Run `arc skills install --force` only after reviewing
all replacements.

## Configuration

The key under `[skills]` sets the installed name. After editing `.agents/agents.toml`, run
`arc skills install`.

```toml
[skills]
web-design-guidelines = "vercel-labs/agent-skills"
```

Use a table to set a different source name or override installation options.

```toml
[skills.web-review]
source = "vercel-labs/agent-skills"
skill = "web-design-guidelines"
agents = ["claude-code"]
copy = true
```

| Field    | Meaning                                                                                   |
| -------- | ----------------------------------------------------------------------------------------- |
| `source` | Required. Repository, Git URL, local path, or download URL.                               |
| `skill`  | Name in the source. Defaults to a name selected in the source string, then the table key. |
| `ref`    | Git branch, tag, or commit. Overrides a ref in the source string.                         |
| `path`   | Directory within the source to search. Overrides a path in the source string.             |
| `agents` | Agent selection for this entry.                                                           |
| `copy`   | Copy into agent skill directories instead of linking. Defaults to `false`.                |

Agents that read the shared skills directory can see installed skills even with `agents = []`. Run
`arc guide configuration` for agent selection and private settings.

## Sources

| Source                    | Example                                                            |
| ------------------------- | ------------------------------------------------------------------ |
| GitHub repository         | `vercel-labs/agent-skills`                                         |
| Named skill               | `vercel-labs/agent-skills@web-design-guidelines`                   |
| Repository subdirectory   | `owner/repo/skills`                                                |
| Git ref                   | `owner/repo#main`                                                  |
| Git ref and named skill   | `owner/repo#main@my-skill`                                         |
| Version tag               | `owner/repo@v1.2.3`                                                |
| GitLab repository         | `https://gitlab.com/group/repo`                                    |
| Git over SSH              | `git@github.com:owner/repo.git`                                    |
| Local directory           | `../team-skills`                                                   |
| Skill or archive download | `https://example.com/SKILL.md` or `https://example.com/skills.zip` |

After `@`, a version or full 40-character commit SHA selects a Git ref. Other suffixes select a
skill. Use the `ref` and `skill` fields to specify both explicitly.

Remote manifests cannot use local skill sources.

### Pin a Version

Set `ref` to a full commit SHA to keep installs on that commit until an explicit update. Branches
and tags continue to track the configured ref.

`arc skills update` compares commit-pinned skills with the repository's default branch. When files
change, Arc updates the skill, manifest, and lockfile. For inherited skills, it writes an override
in your manifest.

If a skill disappears from the default branch, a bulk update warns and keeps the pin. An update
naming that skill fails. Check a single pin with `arc skills update <name> --dry-run`.

## Files and Ownership

To make skills available immediately after checkout or in frozen CI, commit installed skills and
their links or copies alongside the manifest and lockfiles. Arc excludes private skills from Git.
