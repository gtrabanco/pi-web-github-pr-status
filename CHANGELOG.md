# Changelog

## Unreleased

- **Instant shell-side git detection**: the server plugin now attaches a node `fs.watch` watcher to each workspace's `.git` directory (HEAD, index, refs — the files modified by commit, stage, pull, checkout, merge). A change immediately invalidates the workspace's cached status and re-probes in the background, so the browser panel shows fresh data on its next tick instead of waiting for the TTL to expire. Watcher errors (no `.git`, rename races) silently fall back to TTL polling. A pure `git push` still emits no local `.git` change — nothing local can detect it; the commit part of the push is now instant.

## 0.2.0 — 2026-12-02 (Minor — transport rewrite: server plugin v5)

- Replaced the terminal-based probe (long-lived watcher terminal + scratch files) with a **paired server plugin (apiVersion 5)** that executes `git`/`gh` through the host-owned `execFile` capability. Result: **zero terminal sessions created** by the plugin.
- Server-side peer operations: `status` (cached, TTL by refreshSeconds), `refresh` (force probe), `merge` (gh pr merge argv), `close` (gh pr close argv), `postMergeCheckout`, `postMergeDeleteBranch`.
- Server-side in-memory cache per workspace: deduplicates concurrent probes, serves cached values within the TTL window, adaptive refresh supported via browser input.
- Browser cache simplified: peer.request instead of scratch-file reads, no Web Worker needed (server returns already-parsed PrStatus).
- Settings remain browser-side (`.pi-web/github-pr.json`) via `WorkspaceFiles` — no server involvement.
- Removed: `watch.sh`, scratch dir `.pi-web/github-pr/`, `statusWorker.js`, `workerClient.js`, all terminal helper code, terminal history dismissal (`dismiss`).
- Merge/close/post-merge outcomes now render inline in the panel (no "Open terminal" button).
- **Requires session-daemon restart** to activate the paired server entry (browser-only plugins no longer suffice).

All notable changes to this project are documented here. The project follows [strict semantic versioning](./RELEASE-POLICY.md); the kind of the next release is registered in `package.json` (`nextRelease`) before `bun run release` is executed.

- Fixed page freezes caused by terminal churn: automatic probes spawned one workspace terminal each, and pi-web keeps every terminal forever ([jmfederico/pi-web#225]). The plugin now runs **one long-lived watcher terminal per workspace** that writes status files on a loop; every other refresh path (manual, invalidation, post-merge) only touches files.
- Watcher self-termination (`stop` file, interval 0, 12 h lifetime cap), stale-heartbeat detection and respawn with exponential backoff (capped at 15 min).
- Status parsing and serialization moved to a Web Worker (inline fallback) so large CI rollups never block the page's main thread.
- Settings file re-read at most every 30 s; `gh` calls inside the watcher are bounded by `timeout 20`.
- Fixed Pull Request panel freeze: the host passes a **brand-new context object** on every render, and the activity element was treating object identity as a disconnect/reconnect. That made `connect()` → `requestRender()` → fresh context → swap → `connect()` loop forever, freezing pi-web whenever the tab was opened (closing it stopped the loop). The context swap now keys on the **workspace identity** (machine + project + workspace) instead of the object reference, so same-workspace re-renders no longer re-trigger a render.
- Fixed CI publishing: a `package.json` script named `publish` is an npm **lifecycle hook**, so `npm publish` re-ran the whole release tooling recursively (`bun run scripts/release.ts --publish` → `bun publish`, which has no OIDC support) and failed *after* the package had already been uploaded with provenance. The script is renamed to `release` and the workflow publishes with `--ignore-scripts`.

## 0.1.7 — 2026-10-14 (Patch release)

- See commit history for details.

## 0.1.2 — 2026-09-09 (Patch release)

- See commit history for details.

## 0.1.1 — 2026-09-08 (Patch release)

- See commit history for details.

## 0.1.0 — initial development version

- GitHub PR workspace label: PR number link, CI ball (green/orange/red/none), dirty-worktree marker, push/pull arrows.
- Pull Request panel: PR card, CI check list, worktree summary, guarded one-click merge and confirmed close.
- Per-workspace settings in `.pi-web/github-pr.json` with an in-panel editor.
- Local-first release tooling (`bun run release`), TypeScript 7, bun as package manager.
