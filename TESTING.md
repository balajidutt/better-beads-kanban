# Testing Documentation

This document describes the testing infrastructure for the Better Beads Kanban VS Code extension.

## Table of Contents

- [Extension Test Suite](#extension-test-suite)
- [Writing a Test](#writing-a-test)
- [Integration Tests](#integration-tests)
- [Workflow Tooling](#workflow-tooling)
- [Visual Testing](#visual-testing)
- [The Extension Development Host](#the-extension-development-host)
- [Release QA Checklist](#release-qa-checklist)
- [Continuous Improvement](#continuous-improvement)

## Extension Test Suite

### Independent shared-core checks

After `npm ci --ignore-scripts`, run:

```bash
npm run test:shared:boundaries
npm run test:shared
npm run test:shared:integration
```

`test:shared` compiles `src/shared`, `src/test/shared/*.test.ts` and the existing
treeBuilder suite into a disposable directory, then runs plain Node/Mocha. It does
not launch VS Code or install DOM mocks. `test:shared:boundaries` checks resolved
imports and the browser-safe model/tree graph with TypeScript and esbuild.

The real-bd command is mandatory: missing bd fails rather than skips. Set `BD_BIN`
to an absolute executable path if needed. It reuses
`scripts/lib/bd-scratch-workspace.js`, which creates a temporary database, pins
maintainer routing, verifies containment and cleans up. All fixture writes target
that scratch workspace. Reads exercise the shared public Node entry with sandbox
and read-only flags with Dolt auto-commit off. Fixtures cover parent/child and blocking edges, a closed parent
with an active child, labels, comments and full text fields.

bd 1.2.2 plain `show --json` omits comment bodies and reverse-edge `dependents` on
the tested builds. Fixture setup verifies the seeded comment through `bd comments`;
the measured reader still issues only list/show. For the plain call, integration
asserts empty mapped arrays and reports that limitation. A second reader with
`includeRelated` asserts that the same `show` with `--include-comments
--include-dependents` returns the comment, the parent's children and the blocker's
blocks. Golden unit tests cover supplied comments/dependents.

CI runs these checks in a dedicated Ubuntu job, once each on bd 1.2.2 and 1.3.4.
`.github/actions/setup-bd` installs the official release and checks it against a
pinned checksum. To test another version, pin its `linux_amd64` archive checksum
there and add the version to the `bd` matrix of both jobs in
`.github/workflows/test.yml`. The extension OS/Node matrix runs independently. See
[`docs/shared-core.md`](docs/shared-core.md) for the provisional architecture and
Checkpoint A packaging decision.

### Recorded bd output

`src/test/fixtures/bd-<version>/` holds real bd output for each supported
version: list, ready, show (plain, full and `--brief-deps`), stats, comments, the
1.3 close-policy and `--if-status` refusals, `BEADS_MAX_ROWS` overflow and
events-journal lines. `src/test/shared/fixtures.test.ts` runs them through the
shared mappers under `npm run test:shared`, so CI exercises real shapes without
bd. Commands a version lacks are recorded as failures with their exit code and
stderr.

Full recording deletes and recreates the selected version's fixture directory,
including every existing capture. Point `BD_BIN` at that binary:

```bash
BD_BIN=/absolute/path/to/bd node scripts/record-bd-fixtures.js
```

To capture only the explicit off/on journal configuration GET responses in an
existing version directory:

```bash
BD_BIN=/absolute/path/to/bd node scripts/record-bd-fixtures.js --events-journal-config-only
```

Targeted mode requires the binary's version, commit and build to match the existing
`version.json`. It sets `events-journal` to false and then true, capturing
`config get events-journal --json` after each setting. Both commands must succeed
and return objects with `key` equal to `"events-journal"` and a separate `value`
equal to the requested boolean or its lowercase string form. A top-level
`events-journal` property is not accepted as a substitute. Optional `location`
metadata and other extra response fields are preserved and scrubbed.
Both captures are validated before either output file is written. Only
`events-journal-config-off.json` and `events-journal-config-on.json` are written;
all other fixture bytes remain untouched. A capture failure or invalid key/value
writes neither fixture.

Full mode includes both GET responses and retains the SET-true response in
`events-journal-config.json`. Unsupported GET commands use the ordinary failure
record (exit code, stdout and stderr), not a successful disabled value. Journaling
is enabled before the event tail/prune captures.

Under the current OpenCode permission profile, historical recording is an
operator-run step. After the recorder is ready, build hands the operator the
approved command; agents do not run or reformulate it. Return the complete console
output and exit status. Successful targeted output identifies the executable,
version/commit/build, command arguments and exit statuses, followed by a two-fixture
summary. Verify that the authored diff contains only the two intended fixture files
and that their payloads and provenance match before using them in tests. Any
re-recording is operator-owned. Fake recorder tests exercise process/workspace
injection and temporary output; they are not evidence of real CLI recording.

The recorder seeds a scratch workspace through
`scripts/lib/bd-scratch-workspace.js`, runs bd in UTC, scrubs the
workspace path, project id and owner identity, and rebases timestamps onto a
fixed date with their gaps intact. Never run a newer bd against this
repository's own `.beads`: its first open migrates the store and locks out
older clients.

### Independent terminal checks

The private `terminal/` package has its own Node 22+ ESM dependencies, lockfile,
lint, typecheck, tests and build. It is excluded from root TypeScript compilation
and VSIX packaging. Run from the repository root:

```bash
npm --prefix terminal ci --ignore-scripts
npm --prefix terminal run typecheck
npm --prefix terminal run lint
npm --prefix terminal test
npm --prefix terminal run build
```

In disposable Linux, run the built-artifact PTY checks with Python 3, plus real-bd
integration and benchmarks:

```bash
npm --prefix terminal run test:pty
npm --prefix terminal run test:integration
npm --prefix terminal run benchmark
```

The PTY harness uses Python's standard library and temporary fake CLI fixtures.
Real integration reuses the scratch-workspace containment helper; missing bd
fails. Fixture writes are separate from audited runtime commands. The dedicated
terminal CI job runs these checks once each on bd 1.2.2 and 1.3.4;
the root extension matrix remains unchanged. The root shared-boundary command
also checks terminal application imports. Never install native PTY development
tools on macOS for this project.

See [`terminal/README.md`](terminal/README.md) for recorded results, launch
instructions, measured limits and the separate Checkpoint B manual checklist.
Automated PTY/input tests do not establish real clipboard or human acceptance.

### Shared-core manual smoke checklist

Run in an Extension Development Host against a disposable populated workspace:

- Open the board and compare issue counts, statuses and labels with bd list.
- Open details; verify description, design, acceptance criteria, notes and comments.
- Verify both directions of parent/child and blocks/blocked-by relationships.
- Switch table, kanban, tree and graph views; confirm a closed parent does not hide
  its active child under the established tree filtering behavior.
- Change a fixture with bd and verify refresh/watch behavior.
- Exercise pagination and repository selection; verify subsequent reads use the
  selected root and current bd executable setting.
- Change tree filters and expansion, switch views and reopen the board; verify
  expansion persistence and loaded-ancestor context.
- Verify read-only configuration and the existing write workflow in the scratch
  workspace; verify errors remain visible for a missing bd executable.

These are manual checks, not assertions that a smoke run has been performed.

`npm test` runs the VS Code extension tests via `@vscode/test-cli`, which downloads a
real VS Code build and runs the suites under `out/test/suite/`.

`npm run verify` runs `tsc --noEmit`, then `eslint`, then the suite. Run
`npm run compile` separately for the production extension-host bundle. The test
prestep emits TypeScript and builds the webview; it does not exercise the shipped
esbuild extension-host bundle. Current lint/typechecking does not cover the
substantial vanilla-JavaScript UI. Report each evidence boundary rather than a
single undifferentiated “verified” result.

### Why `--user-data-dir` points outside the project

`.vscode-test.mjs` passes `--user-data-dir` at a hashed directory under the system temp
dir. That line is load-bearing: without it `npm test` cannot run from any git worktree.

VS Code opens its IPC socket inside the user-data dir, and macOS caps Unix domain socket
paths at 103 characters. Left alone, `@vscode/test-electron` puts that dir at
`<project>/.vscode-test/user-data`, so the socket path grows with the project path —
historical measurements were 86 characters from main and 129 from a worktree under
`.claude/worktrees/`. Past
the cap it fails with `listen EINVAL: invalid argument` before a single test runs,
preceded by `WARNING: IPC handle ... is longer than 103 chars`.

Passing `--user-data-dir` on the `npx vscode-test` command line does not work; the CLI
does not forward it to Electron. It has to be in `launchArgs`.

The hash keys the directory to the checkout, so two worktrees running tests at the same
time do not fight over one socket. `scripts/visual-test-harness.js` uses the same scheme
with a `vsch-` prefix instead of `vsct-`, so a harness session and a suite run from one
checkout do not share a socket either. Both come from `scripts/lib/vscode-test-paths.js`.

### Where the VS Code download lives

The downloaded VS Code build (~300 MB per version) is cached in the **main checkout's**
`.vscode-test/`, found through `git rev-parse --git-common-dir`. Linked worktrees reuse
that copy instead of downloading their own; the log shows
`Found existing install in <main>/.vscode-test/...`. A checkout that is not a normal git
clone, or that sits inside another repository, falls back to its own `.vscode-test/`.
Deleting `.vscode-test/` in the main checkout removes the cache for every worktree, and the
next `npm test` downloads it again. The per-checkout `.vscode-test/extensions` directory is
unaffected.

`@vscode/test-electron` does not lock the cache while it downloads and unpacks. After a new
VS Code stable release, run `npm test` once in the main checkout before starting suites in
several worktrees at once; two first-time downloads of the same version into the shared
directory can overwrite each other mid-run.

### The bd fixture

`src/test/suite/daemonAdapter.test.ts` exercises `DaemonBeadsAdapter` against a real
`bd` CLI, so it needs a real database. It uses `BD_BIN` when set and `bd` from PATH
otherwise, so another bd version can be tested without putting it on PATH. Do not put
a newer bd on PATH while working in this repository: any bd run here, by the test host,
hooks or you, would migrate the shared backlog, after which bd 1.2.2 refuses it. The
suite builds a throwaway database under the OS temporary directory, outside the
repository's shared backlog:

- `bd init --non-interactive --quiet --skip-agents --skip-hooks --prefix bktest`
  creates an embedded Dolt database.
  No external dolt server is required.
- A handful of issues are seeded directly through the CLI, spread across
  `open` / `in_progress` / `blocked` / `closed`, so the board assertions have data
  to check rather than short-circuiting on an empty board.
- The fixture is removed in `suiteTeardown`.

The fixture owns its temporary HOME/XDG/Git configuration, removes inherited
Git/Beads/Dolt routing, and checks CLI-reported context containment before seeding.
Subsequent commands explicitly target the fixture; routing is pinned to maintainer.
Subprocess time/output limits and environment restoration apply on teardown. Do
not replace this with repository-local initialization or direct database access.

If `bd` is not on `PATH` this extension-host suite skips rather than failing. The
extension matrix does not install bd, so that keeps it green. Use the `skipIfNoBd`
guard for any new extension-host test that shells out to `bd`. The independent
shared integration job does install bd and fails on missing prerequisites; it never
uses `skipIfNoBd`.

### A note on performance testing

This document previously described a SQLite-based performance harness
(`scripts/generate-test-db.js`, `scripts/benchmark-loading.js`). Both were removed:
bd 1.x dropped the SQLite backend entirely in favour of Dolt, so neither script
could produce a database the extension can read. Any future performance work needs
to build its fixtures through the `bd` CLI, as the test suite above now does.

## Writing a Test

**The suite uses Mocha's `tdd` interface: `suite()` and `test()`, with node's built-in
`assert`.** This is set by `ui: 'tdd'` in `.vscode-test.mjs` and `src/test/suite/index.ts`.

Do not use `describe()` / `it()` in these TDD suites. Node `assert` is the established
assertion convention; existing tests also import Sinon for mocks. Assertion and
mocking libraries do not determine how Mocha registers a suite. Inspect supported
runner options before selecting a subset; do not routinely edit the committed
test runner to filter tests.

Taken from `src/test/suite/messages.test.ts`:

```typescript
import * as assert from 'assert';
import { migrateUIState } from '../../types';

suite('migrateUIState', () => {
    test('Returns null/undefined/primitive inputs unchanged', () => {
        assert.strictEqual(migrateUIState(null), null);
        assert.strictEqual(migrateUIState(undefined), undefined);
        assert.strictEqual(migrateUIState(42), 42);
    });
});
```

Two mandatory rules from [AGENTS.md](AGENTS.md#security-and-correctness):

- **Assert the specific constraint named in the test title.** `assert.ok(x || !x)`
  always passes and has shipped here before.
- **When testing "rejects X", confirm the rejection is for the right reason.** A Zod
  schema rejecting your input because you misspelled a required field name is not
  evidence that it rejects X.

Two more rules apply to every suite, including the tooling tests:

- **Copy fake CLI output from a real one.** A fake bd response takes its shape from
  a recording under `src/test/fixtures/bd-<version>/` or from the code that parses
  the real output, and the test names which. A shape written by hand passes against
  code that shares its mistake.
- **Never let an assertion print the environment.** A failed comparison assertion
  (`equal`, `strictEqual`, `deepStrictEqual` and the rest) on `process.env`, or on a
  copy of it, prints every variable, credentials included. Use
  `assert.ok(isDeepStrictEqual(actual, expected), 'fixed message')` with
  `isDeepStrictEqual` from `node:util`, or compare only the keys the test needs.

## Integration Tests

Standalone scripts that validate adapter behaviour and data consistency against a
real `bd`, outside the VS Code host:

| Script | Purpose | Command |
| -------- | --------- | --------- |
| `test-adapter-integration.js` | Test DaemonBeadsAdapter field mapping | `npm run test:adapter` |
| `test-bd-cli.js` | Test bd CLI integration | `npm run test:bd-cli` |
| `test-message-validation.js` | Test Zod validation schemas | `npm run test:validation` |
| `test-field-mapping.js` | Test field mapping between adapters | `npm run test:field-mapping` |
| `test-round-trip.js` | Test data round-trip consistency | `npm run test:round-trip` |
| `test-all.js` | Run all integration tests | `npm run test:all` |

`test-bd-cli.js`, `test-adapter-integration.js` and `test-round-trip.js` each create a
throwaway bd workspace under the OS temp directory (`scripts/lib/bd-scratch-workspace.js`)
and run every command against it with `bd -C`. They never touch this repo's backlog, and
there is nothing to clean up afterwards. The helper refuses to run at all if `bd context`
does not resolve inside that temp directory. Set `BD_BIN` to run them against another
bd version. A date-only `--due` or `--defer` is compared by calendar day
(`scripts/lib/bd-dates.js`), because bd 1.2.2 stores midnight UTC and bd 1.3 stores
local midnight.

The workspace is removed on exit, including on Ctrl-C. A `kill -9` does leave one behind:
these scripts are a straight line of synchronous `spawnSync` calls, so Node never reaches
the event loop to run a handler. The next run sweeps any `bbk-test-*` directory whose
owning process is gone, so a leak costs one stale directory rather than accumulating, and
running two of these scripts at once is safe.

Report the actual current run's counts, skips and failures; a historical count is
not a test result for a new checkout.

`npm run test:all` writes a `test-summary.md` at the repo root. That file is a local
artifact and is gitignored — do not commit it.

### Running Tests

```bash
npm run verify
npm run compile
npm test
npm run test:adapter
npm run test:all
npm run test:coverage
```

## Workflow Tooling

Use Node 22+ and Python 3.10+. Install the root dependencies with
`npm ci --ignore-scripts`; the OpenCode plugin code needs no `.opencode/` install.
The tooling suites are separate from the extension's Mocha suite:

```bash
npm run lint
npm test
npm run compile
npm run test:tooling
npm run test:tooling:python
./node_modules/.bin/vsce ls --no-dependencies
```

Compile after the application tests so package inspection sees the production
extension-host bundle. The locked VSCE binary is a development dependency; do not
substitute an implicit `npx` download. `tests/tooling/packaging.test.mjs` checks its
pin/integrity and the actual file listing, including workflow exclusions and
required extension assets/license. A filename count alone is not package proof.

Node tests use the real plugin modules, which import only Node built-ins, with a fake
OpenCode client, fake CLI queries, owned temporary worktrees, and fake release
commands. They cover reminder revision/delivery correlation, bounded subprocesses,
shared-main priming, release readiness/metadata/ancestry snapshots, output collision
refusal and account restoration. Python tests use disposable Git remotes and fake
GitHub responses to check workflow/ref/SHA/run-attempt evidence, helper receipts,
main selection, SSH alias constraints and absence of legacy Beads-state reads.
Fixture identities/hooks/credentials are synthetic; neither suite writes the real
backlog or publishes to GitHub. Read fixture implementations before extending them.

The tooling CI lane uses Node 22 on Ubuntu and macOS. That configured matrix is not
an observed cross-platform pass. The application matrix still includes Node 20;
the VSCE transitive development graph requires Node 22, so Node 20 application
results are not full-toolchain compatibility evidence. Native Windows orchestration
and interactive devcontainers are not qualified by these checks.

Mocked tests do not establish live OpenCode event delivery, provider routing,
installed-hook behavior, real Claude startup or release publication. Qualification
of those operations is manual and separately approved. Use actual sessions for the
baseline; the historical optional live-agent pilot is not a delivery prerequisite.
Keep one-off session plans, approval labels and local evidence artifacts out of
committed documentation.

## Visual Testing

Nothing in `npm test` renders the webview. Two interactive harnesses do:

| Harness | What it runs | Command |
| -------- | --------- | --------- |
| `scripts/visual-test-server.js` | Board and mock data in stock Chrome | `npm run test:visual-server` |
| `scripts/visual-test-harness.js` | The real extension inside VS Code | `node scripts/visual-test-harness.js [workspace] [--port=NNNN]` |

Reach for the standalone server first: it starts in seconds, serves on `localhost:3333`
with CDP on 9222, and Chrome DevTools MCP can drive it. Reach for the VS Code harness
when the host itself is the variable — theme variables, Electron rendering, the real
`bd` data path. For mutation tests, pass an approved isolated workspace, not this
repo's backlog or another real project's issues. Read the harness's fixture and
cleanup behavior before startup. `--theme=dark|light|hc-dark|hc-light` on the standalone
server simulates VS Code's four theme kinds. `--dataset=showcase` on the standalone server
swaps the two adversarial title fixtures for ordinary screenshot content, and
`--dataset=structure` loads issues with large, unknown and incomplete relationship lists. Browser
mock evidence is not proof of actual Extension Host behavior.

### The standalone server duplicates the dialog markup

`generateHtml()` in `scripts/visual-test-server.js` carries its own copy of the edit
dialog rather than importing it from `src/webview.ts`. **Any markup change to that
dialog has to be made in both places**, or the harness keeps validating a DOM that no
longer ships. They have drifted before, silently: the server's copy had lost the
`maxlength` on `#editTitle`, `#editAssignee` and `#editExtRef`, and the `min` / `step`
on `#editEst`, so no input-constraint behaviour could be tested there.

Every control in the dialog carries an `id`, which makes the two copies cheap to
compare — extract the `<dialog id="detailDialog">…</dialog>` block from each and diff
the per-`id` attribute sets. Worth doing after any change to that markup.

### Driving a harness over CDP directly

Chrome DevTools MCP does not work against VS Code's Electron webviews at all —
Puppeteer's `Target.getDevToolsTarget` is unsupported there. It can also wedge against
the standalone server: once the Chrome it attached to exits, every call returns "The
selected page has been closed", `list_pages` included, and only restarting the MCP
server clears that.

Both cases have the same fallback. Node 22 exposes a global `WebSocket` and
`.node-version` pins 22, so raw CDP needs no dependency — though `engines.node` still
allows 20, where that global does not exist:

```js
const targets = await (await fetch('http://localhost:9222/json/list')).json();
const page = targets.find(t => t.type === 'page' && t.url.includes('localhost:3333'));
const ws = new WebSocket(page.webSocketDebuggerUrl);
// then Runtime.enable, and Runtime.evaluate with returnByValue: true
```

Four things that are easy to lose an hour to:

- **A VS Code webview's content sits in a nested iframe.** The target advertised as the
  webview is only the shell. Walk `Page.getFrameTree`, call `Page.createIsolatedWorld`
  on the child frame, and pass the returned `executionContextId` to `Runtime.evaluate`.
  Without it you get the shell's DOM and conclude the board is empty.
- **`Page.captureScreenshot` refuses on anything but a top-level target.** Screenshot
  the workbench page, not the webview frame.
- **Only one VS Code instance may run at a time.** `npm test` aborts with "currently
  only supported if no other instance of Code is running" while the harness is up. Stop
  the harness before running the suite, and give it `--port` so it does not collide with
  the standalone server on 9222.
- **Use `Input.dispatch*`, not `element.click()`.** Anything that depends on input
  modality — `:focus-visible` above all — answers differently for a scripted click than
  for a dispatched one. A synthetic click will tell you a focus ring does not exist when
  a real user sees it on every keyboard-driven open.

## The Extension Development Host

F5 builds both bundles before it launches. The **Run Extension** configuration's
pre-launch task, `watch`, runs `npm run watch` (`out/extension.js`) and
`npm run watch:webview` (`out/webview/*.js`) side by side and leaves them running, so
an edit to either side is picked up by reloading the development host. **Extension
Tests** runs `npm run pretest` instead, which compiles the tests and builds the webview
once.

Workspace resolution, the file watchers and the webview are only reachable by
pressing F5 and driving the development host by hand — no automated suite
activates the extension. Three traps, each of which has already cost a debugging
session.

**You cannot open the F5 host's own workspace folder in the development host.**
Testing this repo against this repo does not work, so use another approved isolated
folder: a disposable Beads workspace for mutation tests, or a scratch directory
without a database for repository-discovery failure cases. Read-only inspection of
a real backlog requires its own scope; it is not permission to seed or clean it.

**`File > Open Folder` restarts the extension host, and so does `Add Folder to
Workspace` in a single-folder window.** The output channel is the tell — each host
start opens a fresh `Beads Kanban` channel holding a single `[BeadsAdapter] Environment
Versions` banner, so after a restart the earlier lines are gone. VS Code documents the
same restart whenever the first workspace folder changes. To test how the extension
reacts to folders changing, start from a window that already has several folders, leave
the first one alone, and check that the earlier lines are still there. If the host
restarted, you tested activation instead, and activation resolves correctly on its own.

**Board tabs belong to a folder's window state, and a new host restores them.**
`File > Open Folder` reloads the window with the other folder's tabs, so the board
closes with the folder it came from. Reopening the first folder brings the board
back: the panel serializer (`registerWebviewPanelSerializer` in `src/extension.ts`)
attaches it to the new host and re-renders it, and the log shows
`=== Restoring Beads Kanban Board ===` rather than `=== Opening Beads Kanban Board ===`.
If the folder no longer resolves to a Beads repository, the restored tab closes and the
log shows `Closing restored board: no Beads repository to attach it to`. **Developer:
Reload Window** takes the same restore path. If a host restart leaves board tabs and no
live board, the new host closes them about 1.5 seconds after activation, logs
`Replacing stale board: N board tab(s) with no live panel`, and opens a fresh board
when the folder resolves to a Beads repository.

### Ctrl/Cmd+N tracked-focus acceptance

The shortcut uses `activeWebviewPanelId == beadsKanban.board &&
beadsKanban.boardFocus && !editorFocus && !terminalFocus && !panelFocus &&
!sideBarFocus && !auxiliaryBarFocus`. Verify actual context values and the matched
command on the current runtime; minimum-version source inspection is not runtime
acceptance. The internal `beadsKanban.newIssue` command is hidden from the Command
Palette. Do not replay VS Code's New File command to compensate for focus lag.

**Operator runs the F5 check against a scratch bd init workspace; results are
supplied evidence.** Use physical keyboard input against the latest post-gates
candidate manifest (HEAD and changed-file hashes), recording OS, VS Code version
and keyboard layout.

The operator alone creates and prepares a fresh scratch directory outside the
implementation worktree, shared main checkout and real Git/Beads checkouts. Use
supported `bd init` behavior with a unique non-`bbk` prefix, skipping agent/hook
setup. Before seeding or UI writes, verify scratch-local maintainer routing and
CLI context containment, then create one scratch issue for dirty-edit checks.
Never parse storage or test against a real backlog.

F5 must load the implementation worktree's development source against only that
scratch workspace. The existing launch configuration does not select the scratch
folder and may restore a prior window. The operator ensures the actual development
host opens only the fresh scratch, not unrelated real Beads folders. Supply the
configured bd version/executable, scratch absolute path/prefix, effective root and
context, and matching scratch issue identity in that actual host, without secrets.
CLI-only containment does not establish the host environment or fully private
isolation. A containment mismatch or unexpected routing/store effect stops
acceptance and blocks review/commit; possible real-backlog effects require
escalation, not agent repair. A new scratch target needs fresh containment facts.

1. Enable **Developer: Toggle Keyboard Shortcuts Troubleshooting**. Capture its
   timestamped chord/matched-command decisions alongside the Beads Output channel's
   `[Shortcut <ISO timestamp>]` diagnostics. These contain wanted/publication
   revisions, in-flight/success/error/current status and opaque panel eligibility,
   not issue content. Do not dump focus payloads or issue data into evidence.
2. Classify each settled attempt retrospectively: a current-generation
   `panel=N eligible=true ... sync=reported` (or the appropriate invalidation for
   non-board focus), then the latest wanted value's successful publication or
   `status=current` confirmation must precede the chord decision, with no newer
   pending revision, unknown/error state or required resync, and the focus target
   unchanged through the chord. A success for an older revision with a newer
   pending value is not convergence. Inspect Context Keys supports predicate
   inspection but changes focus; refocus and collect fresh chronological evidence
   before testing. No fixed sleep or latency threshold proves settlement.
3. At settled board-content focus, Ctrl+N / macOS Cmd+N opens exactly one existing
   create dialog, with normal title focus and no untitled editor. Repeat the chord:
   no duplicate/reset. Dirty create and dirty edit drafts survive; Escape and host
   discard confirmation behave normally. INPUT, TEXTAREA, contenteditable, open
   modal, read-only and pre-permission-initialization states consume without action,
   reset or toast. Exercise search typing as well as detail fields.
4. At settled Explorer, terminal, split text editor and unrelated focus, preserve
   native defaults. With two boards, only the focused eligible board acts; a late
   blur from the other board must not change that target. Confirm R/F/Escape remain
   unchanged.
5. Check Reload Window, Restart Extension Host, close/background, window blur and
   reactivation separately. Confirm first false publication, fresh resynchronization
   and no persistent stale true, wrong-board action, queued create or draft loss.
   A dead/hung host cannot guarantee shutdown false delivery; the next functioning
   activation's unconditional false is recovery, not proof shutdown delivery worked.
6. Record rapid board entry/exit chords separately from settled checks. Focus
   tracking is asynchronous: immediate entry can open an untitled editor before
   true arrives, and immediate exit can briefly consume before false arrives.
   Workbench exclusions narrow exits, not eliminate all gaps. Do not claim zero-gap
   routing. Persistent nonconvergence, a publication error during acceptance,
   wrong-board action or draft loss fails acceptance.
7. Supply pass/fail/inconclusive results through an operator message or primary
   question answer. Close only the operator-owned F5 host/watches before test
   reruns; do not stop unrelated Code/AoE processes. Scratch lifetime and optional
   deletion belong solely to the operator. Deletion is not a review or closure
   condition; no runner, PID receipt or agent-private HOME/XDG harness is required.

Actual-host supplied evidence is required; mocks do not replace it. No unrelated
theme/workspace-retarget sweep or fresh pre-fix manual run is required. Agents do
not create, start, seed, manage or delete the manual workspace, change launch/profile
or global settings/keybindings, or repair temporary-directory access.

Focused helper/contract tests can be selected with the installed runner's supported
`npm test -- --grep "New Issue shortcut|Read-only mode and the detail dialog"`
after checking `./node_modules/.bin/vscode-test --help`. They test actual browser
builders against actual host schemas and fake-input guard/report/listener behavior;
source wiring assertions are supplementary. They open no boards and call no bd.
Neither these tests nor a standalone Chrome mock establishes actual keyboard routing,
Electron panel restoration or real bd integration. Full lint/tests and production
compile remain separate required gates.

## Release QA Checklist

The automated suites do not touch the webview. Each feature's own tests, including
any Extension Host checks it needs, run when that feature lands and are recorded in
its review evidence. A release needs at most a smoke test on top: the release plan
records up front whether one was done, is waived or is not required (see
[RELEASING.md](RELEASING.md#the-release-plan)), and the decision is never a gate
discovered at closeout. Draw smoke tests from this checklist; a release does not
require walking all of it. `scripts/seed-test-data.sh` gives you a representative
database only within an explicitly approved isolated fixture scope.

1. **Board load and filtering**
   - Board loads with the seeded dataset; column distribution looks right
     (Ready / In Progress / Blocked / Closed).
   - Search, Priority, Type and Status filters each narrow the board.
   - Status defaults to "Active" on a first load, so closed issues are hidden.
   - "Clear Filters" returns to that first-load default, not to all-checked.

2. **CRUD and status changes**
   - Create an issue through the dialog; edit an existing one through the same dialog.
   - In create mode, the relationship and comment sections stay disabled until the
     issue exists.
   - Update title, description, priority, type, assignee, estimate and dates.
   - Drag a card between columns and confirm the status actually changed in `bd show`.

3. **Table view**
   - Toggle between views; the same issues appear in each.
   - Sorting: single column by click, multi-column with Shift+click, default Updated desc.
   - Filtering by search, priority, type, status, assignee, labels.
   - Row click opens the detail dialog; clicking an ID copies it.
   - "Load More" pages in correctly.

4. **Tree view**
   - Hierarchy matches `bd list`'s tree output.
   - Filtering keeps matching issues visible with their ancestor chain dimmed as context.
   - Expansion state survives closing and reopening the panel.
   - Sibling sort (Updated / Priority / Title / Created) applies at every level.

5. **Graph view**
   - Renders dependency edges; nodes open the detail dialog.

6. **Relationships and labels**
   - Add and remove labels.
   - Add and remove parent-child and blocks dependencies.
   - `blocked_by` / `blocks` / `children` render correctly afterwards.
   - Unlink with the keyboard alone; focus moves to the next Unlink button, and unsaved
     edits in the dialog are kept.

7. **Comments and markdown**
   - Add a comment containing markdown and a link; confirm it renders and is sanitized.
   - Oversized markdown is rejected with feedback rather than hanging the webview.

8. **Context actions**
   - "Add to Chat" and "Copy Context" both work end to end.
   - Large payloads are rejected with a clear message.

9. **Read-only mode**
   - Set `beadsKanban.readOnly` and confirm every mutation is blocked with feedback.

10. **CLI availability and lifecycle**
    - Verify the configured executable and CLI readiness/error paths.
    - Exercise refresh, workspace changes and disposal separately from host restart.
    - Do not substitute daemon-management commands for the CLI adapter's current probe.

11. **Error handling**
    - Open a folder with no `.beads` directory and confirm the error is actionable.
    - Point `beadsKanban.bdPath` at a nonexistent binary and confirm the failure is
      readable and does not leak internal paths.

## Continuous Improvement

### Future Optimizations

Virtual scrolling for very large columns is tracked as `bbk-jsi`: reduce DOM nodes so a
column can hold 1,000+ items without degrading. Incremental loading caps how many cards
are *loaded*, not how many end up in the DOM once they are.

### Testing Best Practices

1. **Test with realistic data**
   - Seed fixtures through the `bd` CLI so they match what the extension actually reads
   - Include dependencies, labels, and comments, not just bare issues

2. **Watch the pending count, not just the failure count**
   - A suite that skips is not a suite that passes
   - `daemonAdapter.test.ts` skips wholesale when `bd` is missing, which is easy to
     mistake for green

3. **Exercise both the schema and the CLI paths**
   - `messages.test.ts` / `security.test.ts` cover Zod validation in isolation
   - `daemonAdapter.test.ts` covers the round trip through the real `bd` binary
