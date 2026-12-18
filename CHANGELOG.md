# Changelog

All notable changes to `@cqframework/cql-mcp` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Until the npm package is published,
releases are distributed as tarballs attached to
[GitHub releases](https://github.com/cqframework/cql-mcp/releases).

## [Unreleased]

## [0.1.0-rc.3] - 2026-12-18

### Added

- An integration test that validates every library and runs every suite in the
  [cql-test-content](https://github.com/cqframework/cql-test-content) repository, added as the
  `test/content` submodule. It skips without the language server jar, Java or the submodule; clone
  with `--recurse-submodules` (or run `git submodule update --init`) to include it
  ([#6](https://github.com/cqframework/cql-mcp/issues/6)).

### Changed

- The default language server is now 5.2.0 (was 5.0.0). 5.0.0 remains the minimum supported
  version: it is the first release with the debug session socket-close fix.
- The nightly restricted-network E2E run skips the scenario that downloads from the real Maven
  Central, which rate-limits shared GitHub runners; release tags and manual runs still include it.
  That scenario is retried once when Central answers 429 or 503
  ([#8](https://github.com/cqframework/cql-mcp/issues/8)).
- CI runs the integration tests against the pinned language server jar (downloaded from Maven
  Central once per version and cached) and the `test/content` submodule, on Ubuntu, for every pull
  request and push to `main`; a skipped integration test fails the job
  ([#16](https://github.com/cqframework/cql-mcp/issues/16)).
- CI runs macOS on Node 22 only, and a new push to a pull request cancels its older run: GitHub's
  macOS runners often never picked up queued jobs, which were cancelled after 15 minutes.

### Fixed

- `cql_debug_start` rejects an object or array value in the object form of `parameters`, naming the
  parameter (`value must be a string, number, boolean or null at parameters.Offset`). It used to send
  `[object Object]` or `1,2` to the language server, so the launch failed without pointing at the
  parameter ([#15](https://github.com/cqframework/cql-mcp/issues/15)).
- `cql_test_diff` with `previous` and `latest` no longer reports an empty diff after a suite is
  re-run. Re-runs of a suite share a hash, so the pointers now record the run's timestamp, and
  `latest`/`previous` resolve to those exact runs. A full hash resolves to its newest run, and
  `pruneOldRuns` can delete old re-runs instead of protecting them all. Existing `{ hash }`
  pointers still work and resolve to the newest run with that hash. The diff result adds
  `runATimestamp` and `runBTimestamp`, since `runA` and `runB` (hashes) are equal for re-runs
  ([#5](https://github.com/cqframework/cql-mcp/issues/5)).
- `cql_validate` no longer reports stale diagnostics. It accepts only diagnostics the language
  server published after the content was synced, so broken CQL is no longer reported valid when
  the compile is slow, and a fix no longer returns the previous content's errors. A wait that
  times out now returns `timedOut: true` and `valid: null` with a note to retry, instead of
  `valid: true`. A null View ELM result is reported as an error, and validations run one at a time.
  The default `timeoutMs` is now 30000 (was 2000); calls still return as soon as diagnostics
  arrive ([#4](https://github.com/cqframework/cql-mcp/issues/4)).
- A resume (`cql_debug_continue`, `cql_debug_next`, `cql_debug_step_in`, `cql_debug_step_out`) no
  longer waits out `timeoutMs` and reports `timeout` when the debug session has already ended. The
  `terminated`/`exited` events a failed launch sends before its `launch` response are no longer
  missed, a socket close or `exited` now ends a waiting resume, and the first resume after a
  session that ended after `cql_debug_start` returned gives its terminated result (with `errors`)
  instead of "not active". When the
  launch itself fails, `cql_debug_start` returns `active: false` with that terminated result
  instead of `active: true` ([#3](https://github.com/cqframework/cql-mcp/issues/3)).
- Java detection no longer waits indefinitely on a slow or hung `java`: each `java -version` probe
  is limited to 30 seconds, and a candidate that times out is logged and skipped. The integration
  test that starts a real JVM allows 60 seconds, so a cold start on a busy CI runner no longer
  fails it ([#11](https://github.com/cqframework/cql-mcp/issues/11)).
- `cql_debug_start` with `parameters` no longer ends the debug session at launch. The launch
  request now carries them as the list the language server reads (`parameterName`,
  `parameterType`, `parameterValue`)
  ([#2](https://github.com/cqframework/cql-mcp/issues/2)).

## [0.1.0-rc.2] - 2026-11-12

### Added

- The server sends `instructions` in its `initialize` result: a short guide (at most 2,000
  characters) to tool selection and the validate, run, test-and-diff and debug workflows. Every
  MCP client that supports instructions receives it with nothing to install (ADR-0005).
- A Claude skill, `skills/cql-mcp/SKILL.md`, with scenario playbooks, debugging rules and a worked
  example. Each GitHub release attaches it as `cql-mcp-skill.zip`. It isn't in the npm package.
- A unit test fails when the instructions or the skill name a tool or an argument that the server
  doesn't register.
- README setup for Claude Code, Claude Desktop, VS Code (GitHub Copilot), OpenCode and ChatGPT.

### Changed

- The README's "Prompting agents" section is replaced by a short "Agent guidance" section that
  links to the skill. Its stale claims were corrected as part of the move.

## [0.1.0-rc.1] - 2026-11-11

First release candidate of `@cqframework/cql-mcp`, previously the unpublished `mcp-cql-debug`.
It is distributed from GitHub until the npm package is published.

### Added

- 19 MCP tools over stdio for CQL validation, ELM inspection, execution, test suite runs and
  diffs, and DAP debugging, backed by cql-language-server 5.0.0.
- The server answers `initialize` immediately and resolves Java and the language server jar on
  first use. `cql_get_status` reports progress under `runtime` (ADR-0001).
- The jar is resolved in order from `CQL_LS_JAR_PATH`, the `~/.cql-mcp/jars` cache, a matching
  vscode-cql jar, `CQL_LS_MAVEN_REPO`, a `settings.xml` mirror and Maven Central. Downloads honour
  `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` and are checked for integrity. Credentials are
  redacted from errors and logs.
- Every tool declares annotations. `cql_view_elm`, `cql_execute` and `cql_debug_get_variables`
  bound their output with `maxChars` (default 50,000) and mark truncated results (ADR-0004).
- CI on Ubuntu, macOS and Windows with Node 22 and 24, and a restricted-network E2E workflow.

### Changed

- Tool failures, including invalid arguments, are returned as `isError` results that the model
  can read, instead of JSON-RPC errors. Arguments are validated against zod schemas (ADR-0004).
- Environment variables are renamed to `CQL_MCP_WORKSPACE`, `CQL_MCP_LOG_FILE`,
  `CQL_MCP_LOG_LEVEL` and `CQL_MCP_JAR_DIR`.
- Paths are handled in the host's native form only (ADR-0003).

### Removed

- The `CQL_DEBUG_MCP_*` environment variables and the `~/.cql-debug-mcp/jars` cache.

### Fixed

- `cql_debug_set_breakpoints` no longer throws on malformed `lines`. `cql_debug_start` accepts
  `parameters` as an array of `{name, type, value}` or as an object.
- On Windows, `cql_validate` with a relative path now finds the library's diagnostics.
- `cql_get_status` no longer restarts a failed resolution on every call; retries back off from
  5 s to 60 s.
- A language server crash is reported in a readable sentence, with the exit code and restart
  behaviour.

[0.1.0-rc.3]: https://github.com/cqframework/cql-mcp/compare/v0.1.0-rc.2...v0.1.0-rc.3
[0.1.0-rc.2]: https://github.com/cqframework/cql-mcp/compare/v0.1.0-rc.1...v0.1.0-rc.2
[0.1.0-rc.1]: https://github.com/cqframework/cql-mcp/releases/tag/v0.1.0-rc.1
