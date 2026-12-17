# Contributing

## Development

Use Git 2.32 or later for the pre-commit hook. Install the pinned Node.js and Bun versions with
[mise](https://mise.jdx.dev).

```bash
mise install --locked node bun
```

Install dependencies and the Vite+ pre-commit hook, then run the CLI locally.

```bash
bun install
bun run dev --help
```

Before submitting a change, run the same checks as CI.

```bash
bun run check --continue-on-error
bun run test
bun run build
```

`bun run check` checks formatting, lint rules, and types. Use `bun run check:fix` to format files
and apply safe lint fixes. The pre-commit hook applies these fixes to staged files.

The full suite needs Git, Node.js 24 or later, npm, `zip` and `unzip` on your PATH. Use
`bun run test` to run tests in a disposable copy. Pass filters after the command, for example
`bun run test test/e2e/mcp-add-prompt.test.ts`. Direct `bun test` stops before loading tests.

The runner creates a temporary checkout, home and scratch directory on every platform. Keep test
writes inside those directories. The runner removes them when the suite finishes.

Run `bun run dev skills list -i` to work on the interactive lists.

`bun install` applies the patch in `patches/` to `@decimalturn/toml-patch`. `bun run build` writes
the npm CLI to `dist/` and bundles its dependencies, so the published package has no runtime
dependencies. For user documentation, see the [README](README.md), [Skills](docs/skills.md), and
[MCP Servers](docs/mcp.md) guides.

## Releases

### Changesets

Use Changepress to add a changeset for user-visible changes.

```bash
bun run changeset
```

Run `bun run changepress ci` to validate changesets and preview the release.

Pushes to `main` reuse successful PR checks and standalone binaries when the tested Git tree matches
exactly. Reuse requires a branch in this repository and all six binary artifacts, retained for seven
days. Missing, expired, or invalid artifacts trigger fresh checks and native builds. Manually
dispatch the Release workflow to bypass reuse and run fresh checks.

Pending changesets produce a version pull request. Merge it to publish the npm package, create a
`v<version>` GitHub release, and attach archives plus SHA-256 checksums. Release jobs use the same
commit and version for the npm package and executables.

### Standalone Binaries

The archives contain `arc`, with `agents` and `agentsrc` hard links, for Linux, macOS and Windows on
x64 and ARM64. Build one platform locally with:

```bash
bun run compile linux-x64
```

Compilation uses Bun's experimental AoT and runtime trimming. Build on the target OS and CPU;
cross-compilation is rejected. WebAssembly stays enabled for Ink’s Yoga layout engine. CI builds
each of the six targets on a native runner, extracts its archive, and runs the end-to-end suite
against that executable. Publishing uses those tested archives.

Artifacts go to the ignored `release/` directory. The GitHub backend in mise detects platform
archives by their names, such as `agentsrc-v0.1.0-linux-x64.tar.gz`.

### One-Time Repository Setup

1. In GitHub Actions settings, allow Actions to create pull requests.
2. Configure the npm package's trusted publisher for GitHub Actions:
   - Organization or user: `gerardbalaoro`
   - Repository: `agentsrc`
   - Workflow: `release.yml`
3. If the npm package does not exist, bootstrap its first publication from an authenticated npm
   account, then configure its trusted publisher before merging the first release PR.

The workflow uses npm OIDC and provenance. No long-lived npm token is stored in the repository. See
[npm trusted publishing](https://docs.npmjs.com/trusted-publishers) and the
[Changesets action](https://github.com/changesets/action) for account prerequisites.

A failed asset upload can be retried with `gh release upload v<version> release/* --clobber` after
rebuilding that exact tagged version. Do not rebuild release assets from a different commit.
