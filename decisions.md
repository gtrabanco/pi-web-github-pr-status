# Dismiss API Integration — Justification

path-protection-records@1
justification | src/perf.test.ts | P1 | 2026-12-01 | execute-phase | Add dismiss to fake terminal context so the test mock matches the real API (pi-web >= 1.202611.7) and the production code's handle.dismiss?.() call does not throw.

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