import { describe, expect, test, beforeEach } from "bun:test";
import { StatusCache } from "./cache.ts";
import type { PrStatus } from "./types.ts";
import type { PluginPeer, WorkspaceContext } from "@jmfederico/pi-web/plugin-api";

const COLD: PrStatus = { git: false, staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: false, ci: { state: "none", total: 0, passed: 0, running: 0, failed: 0, checks: [] }, cold: true };

function makeContext(overrides: Partial<WorkspaceContext> = {}): WorkspaceContext {
  const base = {
    machine: { id: "machine-1", kind: "local", name: "Local" },
    workspace: { id: "ws-1", projectId: "proj-1", path: "/ws", label: "Test", isMain: false },
    state: { selectedWorkspace: { id: "ws-1", projectId: "proj-1", path: "/ws", label: "Test", isMain: false } },
    files: {
      readFile: async (path: string) => ({ path, content: "", binary: false, encoding: "utf-8", size: 0, modifiedAt: "", truncated: false }),
      listFiles: async (path: string) => ({ path, entries: [], scannedAt: "", truncated: false }),
      writeFile: async () => ({ path: "", existed: true }),
      deleteFile: async () => ({ existed: true }),
      moveFile: async () => ({ ok: true }),
    },
    host: { requestRender: () => {} },
    ...overrides,
  };
  return base as unknown as WorkspaceContext;
}

function makePeer(statusResponse: PrStatus = COLD, forceResponse?: PrStatus): PluginPeer {
  return {
    request: async (op: string) => {
      if (op === "refresh") return forceResponse ?? statusResponse;
      return statusResponse;
    },
  } as unknown as PluginPeer;
}

let cache: StatusCache;

beforeEach(() => {
  cache = new StatusCache();
});

describe("StatusCache (peer-backed)", () => {
  test("ensuresLoaded creates an entry and fetches status via peer", async () => {
    const status: PrStatus = { git: true, branch: "main", pr: { number: 1, url: "https://x/pull/1", title: "Test", state: "OPEN", isDraft: false }, ci: { state: "none", total: 0, passed: 0, running: 0, failed: 0, checks: [] }, staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true };
    const ctx = makeContext({ peer: makePeer(status) });
    cache.ensureLoaded(ctx);
    await new Promise((r) => setTimeout(r, 20));
    const after = cache.get(ctx);
    expect(after?.status?.branch).toBe("main");
  });

  test("forceRefresh uses the refresh operation and updates status", async () => {
    const oldStatus: PrStatus = { git: true, branch: "main", pr: { number: 1, url: "https://x/pull/1", title: "Test", state: "OPEN", isDraft: false }, ci: { state: "none", total: 0, passed: 0, running: 0, failed: 0, checks: [] }, staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true };
    const newStatus: PrStatus = { git: true, branch: "feature", pr: { number: 3, url: "https://x/pull/3", title: "New", state: "OPEN", isDraft: false }, ci: { state: "none", total: 0, passed: 0, running: 0, failed: 0, checks: [] }, staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true };
    const ctx = makeContext({ peer: makePeer(oldStatus, newStatus) });
    cache.ensureLoaded(ctx);
    await new Promise((r) => setTimeout(r, 20));
    expect(cache.get(ctx)?.status?.branch).toBe("main");
    await cache.forceRefresh(ctx);
    expect(cache.get(ctx)?.status?.branch).toBe("feature");
  });

  test("without peer, status stays undefined", async () => {
    const ctx = makeContext(); // No peer at all
    const entry = cache.ensureLoaded(ctx);
    await new Promise((r) => setTimeout(r, 20));
    expect(cache.get(ctx)?.status).toBeUndefined();
    expect(entry.status).toBeUndefined();
  });

  test("caches settings from workspace file", async () => {
    const ctx = makeContext({
      peer: makePeer(COLD),
      files: {
        readFile: async (path: string) => {
          if (path === ".pi-web/github-pr.json") return { path, content: '{"refreshSeconds": 60}', binary: false, encoding: "utf-8", size: 20, modifiedAt: "", truncated: false };
          throw new Error("Not found");
        },
        listFiles: async (path: string) => ({ path, entries: [], scannedAt: "", truncated: false }),
        writeFile: async () => ({ path: "", existed: true }),
        deleteFile: async () => ({ existed: true }),
        moveFile: async () => ({ ok: true }),
      } as unknown as WorkspaceContext["files"],
    });
    cache.ensureLoaded(ctx);
    await new Promise((r) => setTimeout(r, 20));
    const entry = cache.get(ctx);
    expect(entry?.settings?.refreshSeconds).toBe(60);
  });

  test("non-selected workspace does not populate", async () => {
    const ctx = makeContext({
      state: { selectedWorkspace: { id: "other-ws", projectId: "proj-1", path: "/other", label: "Other", isMain: false } },
      peer: makePeer({ ...COLD, git: true, branch: "x" }),
    });
    const entry = cache.ensureLoaded(ctx);
    expect(entry.status).toBeUndefined();
    expect(cache.get(ctx)).toBeUndefined();
  });

  test("statusByKey retrieves status for palette actions", async () => {
    const status: PrStatus = { git: true, branch: "dev", pr: { number: 5, url: "https://x/pull/5", title: "T", state: "OPEN", isDraft: false }, ci: { state: "none", total: 0, passed: 0, running: 0, failed: 0, checks: [] }, staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true };
    const ctx = makeContext({ peer: makePeer(status) });
    cache.ensureLoaded(ctx);
    await new Promise((r) => setTimeout(r, 20));
    expect(cache.statusByKey("machine-1", "proj-1", "ws-1")?.pr?.number).toBe(5);
  });
});
