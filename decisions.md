# Path-Protection Records

path-protection-records@1
justification | src/shared/execProbe.test.ts | P1 | 2026-12-02 | execute-phase | New test file for the shared exec probe core (Phase 1 of server-plugin migration): verifies parsePrJson, buildStatus git/gh fact collection, error classification, and the guards-contract shape using a fake ExecLike. No existing test is modified.
justification | src/perf.test.ts | P1 | 2026-12-01 | execute-phase | Add dismiss to fake terminal context so the test mock matches the real API (pi-web >= 1.202611.7) and the production code's handle.dismiss?.() call does not throw.
justification | src/server/serverPeer.test.ts | P1 | 2026-12-11 | execute-phase | Extend serverPeer tests (red-first) for the .git watcher cache invalidation: a filesystem change inside .git must invalidate the per-workspace cache entry so the next status request re-probes instead of serving the stale TTL value, plus a resilience test proving watcher setup failure cannot break the request path. No existing test is modified or weakened.

## Decision
Add `dismiss: () => Promise.resolve()` to the fake terminal context in `src/perf.test.ts` to match the real `WorkspaceTerminalCommandRunHandle.dismiss?()` API introduced in pi-web `1.202611.7`.

## Why
- The production code in `src/cache.ts` now calls `handle.dismiss?.()` on successful commands.
- Without the mock providing `dismiss`, every test that runs `ensureWatcher` or `runWorkspaceCommand` would throw `TypeError: handle.dismiss is not a function`.
- This is a straightforward mock alignment — no behaviour change, just adding the missing method the real API exposes.

## Where
- `src/perf.test.ts` — the `fakeContext` function's `terminal.runCommand` return value.

## Learned
- The watcher's `completed` promise is deliberately kept pending (`NEVER`), so `dismiss` is never called for the watcher itself — only for `runWorkspaceCommand` calls (e.g., `requestCycle` probes).
- The mock `dismiss` returns `Promise.resolve()` synchronously, matching the real signature `dismiss?: () => Promise<void>`.