# Plan: migrate status/merge to a paired server plugin (no terminals)

Goal: replace the terminal-based probe (watch.sh watcher + scratch files) and the
terminal-based merge/close with a PI WEB **server plugin (apiVersion 5)** that runs
`git`/`gh` through the host-owned `execFile` capability. Result: zero terminal
sessions created by this plugin, zero scratch files in the workspace.

## Why today it opens terminals

Browser plugins can only execute on a machine via `WorkspacePanelTerminal.runCommand`,
and pi-web keeps every command-run terminal forever (jmfederico/pi-web#225). The
current mitigation is a single long-lived watcher per workspace plus `dismiss()` on
success, but the watcher terminal and its history entry remain.

The paired server entry gets `ServerPluginActivationContextV5.execFile`: argv-based,
host-bounded timeouts/output, cancellation via AbortSignal, `cwd` per workspace, and
works on federated machines through the host-resolved peer scope.

## Architecture

```
Browser (existing plugin, dist/index.js)
  labels / panel / actions
      │  context.peer.request("status" | "refresh" | "merge" | "close", input)
      ▼
Server plugin (NEW: dist/server.js, apiVersion 5)
  peer handlers:
    status  → return cached PrStatus for the scope (TTL; adaptive refresh)
    refresh → force one probe cycle, return fresh PrStatus
    merge   → run guard data + `gh pr merge` via execFile, follow-ups
    close   → run `gh pr close` via execFile
  internal:
    execFile("git", [...])  branch/head/upstream/dirty/ahead-behind
    execFile("gh", ["pr","view","--json",...])
    in-memory per-workspace cache + probe loop (replaces watch.sh)
```

Settings stay **browser-side**: `.pi-web/github-pr.json` is read/written through the
existing `WorkspaceFiles` API (no terminal, no server involvement needed). The panel
sends the effective `refreshSeconds` / adaptive policy to the server on the `status`
call input.

## What is reused vs removed

Reused (with light refactors):
- `probe.ts` parsing of `gh pr view --json` output and rollup → `checks.ts` (`parsePrJson`, `summarizeChecks`, `classifyGh`). Extract the pure parsing into a shared module importable by both entries (`src/shared/`).
- `guards.ts` (merge guardrails) stays browser-side; server just executes.
- `settings.ts`, `labels.ts`, most of `panel.ts` UI.
- `StatusCache` shape (async entry + `host.requestRender()`), but the transport
  changes from scratch-file reads to `peer.request`.

Removed:
- `watch.ts` (WATCH_SCRIPT, trigger/stop/interval/watcher.json files)
- scratch dir `.pi-web/github-pr/` entirely (probe.txt, pr.json, gh.err, ...)
- `runWorkspaceCommand`, `ensureWatcher`, `requestCycle(AndWait)`, `TerminalLike`
- `statusWorker.ts` stays (parsing still benefits from off-main-thread work), fed
  from peer responses instead of files.

## Phases (tests first, per project policy)

### Phase 0 — verification spike (no product code)

Prove the assumptions before building:

1. Minimal server plugin skeleton with `apiVersion: 5`, one peer operation
   `ping` returning `{ pong: true }`; wire `serverModule` in `package.json`
   (`piWeb.plugins[0]`, add `"machineSpecific": true`), build with
   `bun build --target node`, restart session daemon in a scratch install, confirm
   the browser receives `context.peer` / `backend`.
2. `execFile` probe spike: run `git rev-parse --abbrev-ref HEAD`,
   `git status --porcelain`, `git rev-list --left-right --count @{u}...HEAD`,
   `gh pr view --json ...` with `cwd: workspace.path`. Verify:
   - `gh` auth works from the daemon environment (HOME/keyring reachable; note
     execFile merges plugin env over host defaults — check `GH_TOKEN`/`PATH`).
   - argv-only constraint: `git rev-list --left-right --count` with `@{u}...HEAD`
     as a single argv element (no shell quoting needed — verify no brace expansion
     issue without a shell).
   - Non-repo workspace and missing `gh` produce clean, classifiable errors
     (map to today's `git:false` / `gh:"missing"|"unauthenticated"` states).
   - Timeout behavior for a slow `gh` call (host cap) and cancellation.
3. Record findings in `decisions.md`.

Exit criteria: spike answers all bullets; if `gh` auth fails from execFile, fall
back plan is documented (explicit `env` with `HOME`, or `gh auth setup-git` docs).

### Phase 1 — shared core

- Create `src/shared/` with the pure parsing functions moved from `probe.ts`
  (`parsePrJson`, rollup extraction, CI classification), `checks.ts`, and a new
  `probeExec.ts`: functions that take an `ExecLike` interface
  (`(file, args, cwd, signal) => { exitCode, stdout, stderr }`) and produce `PrStatus`.
  One implementation, two runtimes (server executes for real; browser tests inject a fake).
- Move the relevant tests (`probe.test.ts`, `checks.test.ts`) to cover the shared
  module. `bun test` green before any runtime wiring.

### Phase 2 — server plugin (`src/server.ts`, new)

Write tests first with a fake execFile:

- `status` (cached, TTL from `refreshSeconds` in request input; adaptive: shorten
  interval while CI is running — port `schedule.ts` logic server-side).
- `refresh` (bypass cache, one cycle).
- `merge` (input: PR number, method, deleteBranch, plus post-merge actions
  `checkoutTarget` / `deleteBranchAfterMerge` as ordered execFile steps; returns
  `{ ok, exitCode, stdout, stderr, failedStep? }` — inline outcome, no terminal).
- `close`.
- Error classification: not-a-git-worktree, gh missing, gh unauthenticated,
  network error → structured `gh` status fields, never raw stack traces.

Then implement `src/server.ts`:
- `PiWebServerPlugin` v5 activation; `peer.request` dispatch; per-workspace cache
  keyed by `scope.project.id + scope.workspace.id`; `lifetimeSignal` cleanup.
- Probe cycle: parallel execFile calls (git facts first; `gh pr view` only when a
  branch exists and repo is a worktree), 20s per-call timeout like today.
- No files written anywhere; state is in-memory (lost on restart = cold cache,
  same UX as today's cold start).

### Phase 3 — browser transport rewrite (`src/cache.ts` → peer-backed)

Write tests first with a fake `PluginPeer`:

- `StatusCache.refresh(context)` → `peer.request("status", { refreshSeconds, adaptive })`,
  response parsed in the worker (`statusWorker.ts` accepts the peer JSON payload),
  `apply()` + `requestRender()` unchanged.
- Manual refresh action → `peer.request("refresh", ...)` (replaces
  `requestCycleAndWait`; no marker polling needed).
- Poll driver: the selected workspace re-requests `status` on `refreshSeconds`
  (simple `setTimeout` loop per entry, like today's cache TTL but against the
  server cache — server answers cached values instantly, cheap).
- Degrade path: `context.peer === undefined` (old host / no server entry active) →
  status `{ cold: true, gh: "error", ghMessage: "Server plugin inactive — restart the session daemon" }`,
  panel shows the restart hint. No terminal fallback.

Rewire `labels.ts` (unchanged API — it only reads the cache), `actions.ts` (refresh
action goes through cache), `panel.ts`:

- Merge/close handlers call `peer.request("merge"/"close", ...)`; outcome rendered
  inline (message + gh stdout/stderr excerpt) — remove the "Open terminal" button
  and `terminalId` plumbing.
- Post-merge checkout/delete now executed by the server steps; guard confirmations
  stay browser-side (`guards.ts` untouched).
- Settings editor unchanged (still `WorkspaceFiles` writes); next `status` request
  carries the new interval.

### Phase 4 — cleanup, packaging, docs

- Delete `watch.ts`, `watch.test.ts`, `watch.integration.test.ts`, scratch-path
  constants (`types.ts`), terminal helpers, and terminal-specific tests
  (`cache.e2e.test.ts`, `workerClient.test.ts` adapt; `perf.test.ts` fake terminal
  context → fake peer).
- `package.json`: add `"serverModule": "dist/server.js"`, `"machineSpecific": true`;
  extend build script: browser bundle `--target browser`, server bundle
  `--target node`; keep `scripts/validate-package.ts` in `check`.
- Version bump: minor (transport change, user-visible: needs daemon restart to
  activate). Update `README.md` (requirements: paired server entry + daemon
  restart), `CHANGELOG.md`, plugin settings migration note if any.
- Run full `bun run check` (typecheck + tests + build + validate-package).

### Phase 5 — e2e verification

- Local install via `~/.pi-web/plugins` symlink, restart session daemon, verify:
  - PR ball/labels render from peer data;
  - manual Refresh works with no terminal appearing anywhere in history;
  - merge on a dirty worktree refused; merge on green CI succeeds without terminal;
  - `gh` missing / unauthenticated degrade states;
  - non-git workspace shows the cold/empty state.

## Risks / open questions

| Risk | Mitigation |
| --- | --- |
| `gh` auth not visible to execFile env | Phase 0 spike; explicit `env: { HOME }` fallback |
| Server entry not active until daemon restart (users on old daemon) | Feature-detect `peer`, clear in-panel guidance |
| Browser/server revision mismatch blocks the paired UI | Develop behind the same version bump; docs note restart order (daemon first, then reload browser) |
| execFile output caps truncate big `statusCheckRollup` | Verify cap in spike; `gh pr view --json` field subset already limits size |
| Loss of visible terminal output for merge (some users like logs) | Inline outcome shows full stdout/stderr in the panel |
| In-memory cache lost on daemon restart | Acceptable: cold entry re-probes on first render (matches current cold UX) |

## Out of scope

- GitHub REST fallback without `gh` (auth model differs; keep `gh` requirement).
- Push-based duplex channel (`openChannel`) — polling peer requests are enough;
  can be a later optimization.
- Changing settings storage location.