# Releasing

## Publishing a release

Releases are GitHub releases with the npm package tarball and the agent skill attached, until the
`@cqframework/cql-mcp` npm package is published. Release candidates are marked as pre-releases and
use the `0.1.0-rc.N` form (with a dot). The examples use `<v>` for the version, for example
`0.1.0-rc.3`.

### 1. Prepare the release branch

Branch from an up-to-date `main`:

```sh
git switch main && git pull
git switch -c feature/release-<v>
npm version <v> --no-git-tag-version
```

`npm version` updates `package.json` and `package-lock.json`. Then edit:

- `CHANGELOG.md`: rename `## [Unreleased]` to `## [<v>] - YYYY-MM-DD` (the release date), add an
  empty `## [Unreleased]` above it, and add a compare link at the bottom:
  `[<v>]: https://github.com/cqframework/cql-mcp/compare/v<previous>...v<v>`.
- `README.md`: the example version in [The launch command](../README.md#the-launch-command).
- If the release changes the default language server version: `DEFAULT_CQL_LS_VERSION` in
  `src/jvm/jarInstaller.ts` and the `CQL_LS_VERSION` row in the README's environment variables
  table. Then grep for the old version: the README's test-content example, the
  `defaults to LS x.y.z` unit test and the "currently" sentence in ADR-0001 mention it too. CI reads
  the version from `jarInstaller.ts`, so the workflows need no change.

Check it:

```sh
git submodule update --init  # test/content; without it the content integration test skips
npm ci
npm run typecheck
npm test                     # unit + integration; set CQL_LS_JAR_PATH or let it download
npm run test:integration -- --forbid-pending   # as CI runs it: fails if anything skipped
npm run smoke                # needs CQL_LS_JAR_PATH
```

### 2. Merge

Open a pull request into `main` titled `Release <v>`. CI must be green, including the integration
test job. Merge it with a merge commit, so the tag points at the commit that is on `main`.

### 3. Tag

Tag the merge commit and push the tag:

```sh
git switch main && git pull
git tag -a v<v> -m "cql-mcp <v>" <merge commit>
git push origin v<v>
```

The tag starts `.github/workflows/e2e.yml`, which on tags includes the scenario that downloads from
the real Maven Central. Wait for it to pass before publishing.

### 4. Build the release assets from the tag

Build in a clean checkout of the tag, so no local changes end up in the package:

```sh
git worktree add /tmp/cql-mcp-v<v> v<v>
cd /tmp/cql-mcp-v<v>
npm ci
npm pack                     # prepack compiles; writes cqframework-cql-mcp-<v>.tgz
(cd skills && zip -r ../cql-mcp-skill.zip cql-mcp)
shasum -a 256 cqframework-cql-mcp-<v>.tgz
```

Check that `tar -tzf cqframework-cql-mcp-<v>.tgz` lists only `package/dist/src`, `scripts/smoke.sh`,
`README.md`, `CHANGELOG.md`, `LICENSE` and `package.json`, and that `cql-mcp-skill.zip` unpacks to
`cql-mcp/SKILL.md`.

### 5. Create the GitHub release

Write the release notes, following the previous release: a one-line summary, **What's new** (from
the CHANGELOG entry), how to upgrade from the previous version, **Requirements** (Node.js, JDK and
the default language server version), **Install** with the launch command for this version's
tarball URL and the per-client sections, and **Agent skill**. Then:

```sh
gh release create v<v> --repo cqframework/cql-mcp --verify-tag --prerelease \
  --title "cql-mcp <v>" --notes-file notes.md \
  cqframework-cql-mcp-<v>.tgz cql-mcp-skill.zip
```

Leave out `--prerelease` for a final release.

### 6. Verify the published release

Start the server from the release URL with an empty npm cache:

```sh
npm_config_cache="$(mktemp -d)" npx -y \
  --package=https://github.com/cqframework/cql-mcp/releases/download/v<v>/cqframework-cql-mcp-<v>.tgz \
  cql-mcp
```

It should start and wait for input on stdin. Then work through the checklist below, and remove the
worktree (`git worktree remove /tmp/cql-mcp-v<v>`).

### Once the npm package exists

Publish the same tarball: `npm publish cqframework-cql-mcp-<v>.tgz --tag next` for a release
candidate, or without `--tag` for a final release.

## Release checklist

Layers 1–3 of the test strategy (unit, network integration and the restricted-network E2E in
`.github/workflows/e2e.yml`) must be green first. This checklist covers only what they can't
simulate faithfully. Tick each item against the release candidate before publishing.

- [ ] **Claude Code.** Run `claude mcp add cql-mcp -- npx -y @cqframework/cql-mcp@<rc>`, or for a
  GitHub-hosted release candidate,
  `claude mcp add cql-mcp -- npx -y --package=<release tarball URL> cql-mcp`. From a real CQL
  project, `/mcp` shows the server connected, and a debug session works: start, breakpoint,
  continue, variables, stop.
- [ ] **Claude Desktop.** Add the same server to `claude_desktop_config.json` with cwd `/`. Check that
  setting `CQL_MCP_WORKSPACE` works, and that the error is clear when it isn't set.
- [ ] **The cql-mcp skill.** With `skills/cql-mcp/` installed in Claude Code (copied to
  `~/.claude/skills/`), a prompt such as "debug why patient X fails population Y" loads the skill
  and follows its flow: validate, run, debug with breakpoints on expression lines, and
  `cql_debug_stop` at the end. Check that the release has `cql-mcp-skill.zip` attached and that
  the zip unpacks to `cql-mcp/SKILL.md`.
- [ ] **Windows 11 with Defender on.** Do a first-run download, then start a second instance while the
  first is running.
- [ ] **A machine that already has vscode-cql at the same LS version.** `cql_get_status` shows
  `jarSource: vscode-extension` and nothing is downloaded.
- [ ] **A real restricted network, if anyone has one (optional, not a release blocker).** Publish the
  release candidate under the `next` npm dist-tag and ask a volunteer, for example the
  vscode-cql#94 reporter, to try it.
