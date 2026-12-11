# Decisions — fix/peer-json-boundary

Decision log for this unit. This file carries the `path-protection-records@1`
rows the checkpoint gate reads when a protected path (`**/*.test.*`) changes.

## Decision log

| ID | Decision | Alternatives considered | Rationale |
|---|---|---|---|
| D-01 | Fix the pi-web `invalid-result` failure by making every server-peer result strictly JSON-clean: no property may hold `undefined` (spawn results offer a key only when defined; status builds `pr`/`gh`/`ghMessage` keys conditionally; checks offer `url`/`workflow` conditionally). | Serialize with a JSON-cleaner helper that strips undefined leaves at the peer boundary (rejected: hides type-level truth and pays a walk on every request); report upstream to pi-web to ignore undefined properties (rejected: the strict boundary is documented host behavior and the Git plugin already conforms — the bug is ours). | Reproduced against the live daemon: `POST /api/paired-plugin-backends/github-pr-status/…/status` answers `invalid-result` because the result contains `pr: undefined` for workspaces without an open PR; the browser cache then swallows the rejection and the plugin shows no status. |

## Path protection records

`src/server/peerJsonBoundary.test.ts` is a new protected path (`**/*.test.*`),
authored red-first before the fix.

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | src/server/peerJsonBoundary.test.ts | P1 | 2026-12-11 | execute-phase | New test file covering the server-peer JSON strictness contract: every peer result (status with/without PR, merge, close, post-merge outcomes, and the real server entry) must contain no undefined properties, reproducing the pi-web cloneBoundedJson invalid-result failure of v0.2.0. Written red-first before the fix; no existing test is modified.
```
