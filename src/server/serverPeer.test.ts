import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPeerHandler, type PeerDeps } from "./serverPeer.ts";
import type { ServerPluginPeerRequestContextV5 } from "@jmfederico/pi-web/server-plugin-api";
import type { PrStatus } from "../types.ts";

// --- Watcher test workspace: a fake repo with a .git directory ---

const tmpRepo = mkdtempSync(join(tmpdir(), "gitwatch-"));
mkdirSync(join(tmpRepo, ".git"));
writeFileSync(join(tmpRepo, ".git", "HEAD"), "ref: refs/heads/feature\n");

// --- Fakes ---

interface FakeExecCall {
  file: string;
  args: readonly string[];
  cwd: string;
}

let mutableResults: Record<string, { exitCode: number | null; stdout: string; stderr: string }> = {};

function makeExecHandler(results: Record<string, { exitCode: number | null; stdout: string; stderr: string }>) {
  const calls: FakeExecCall[] = [];
  mutableResults = results;
  const execFile = async (req: { file: string; args?: readonly string[]; cwd?: string; signal: AbortSignal }) => {
    calls.push({ file: req.file, args: req.args ?? [], cwd: req.cwd ?? "" });
    const key = [req.file, ...(req.args ?? [])].join(" ");
    const result = mutableResults[key];
    if (result !== undefined) return result;
    return { exitCode: 0, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false };
  };
  return { execFile, calls };
}

function makeContext(operation: string, input: unknown, workspacePath = "/ws"): ServerPluginPeerRequestContextV5 {
  return {
    scope: {
      kind: "workspace",
      project: { id: "proj1", name: "P", path: "/proj" },
      workspace: { id: "ws1", projectId: "proj1", path: workspacePath, label: "W", isMain: false },
    },
    operation,
    input: input as never,
    signal: new AbortController().signal,
  };
}

function gitOkResults(): Record<string, { exitCode: number | null; stdout: string; stderr: string }> {
  return {
    "git rev-parse --is-inside-work-tree": { exitCode: 0, stdout: "true\n", stderr: "" },
    "git rev-parse --abbrev-ref HEAD": { exitCode: 0, stdout: "feature\n", stderr: "" },
    "git rev-parse HEAD": { exitCode: 0, stdout: "abc\n", stderr: "" },
    "git rev-parse --abbrev-ref --symbolic-full-name @{u}": { exitCode: 0, stdout: "origin/feature\n", stderr: "" },
    "git diff --cached --numstat": { exitCode: 0, stdout: "", stderr: "" },
    "git diff --numstat": { exitCode: 0, stdout: "", stderr: "" },
    "git ls-files --others --exclude-standard": { exitCode: 0, stdout: "", stderr: "" },
    "git rev-list --left-right --count @{u}...HEAD": { exitCode: 0, stdout: "0\t0\n", stderr: "" },
  };
}

const GH_KEY =
  "gh pr view --json number,url,title,state,isDraft,author,headRefName,baseRefName,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup";

describe("serverPeer", () => {
  test("status operation returns PrStatus for a git workspace", async () => {
    const { execFile } = makeExecHandler(gitOkResults());
    const deps: PeerDeps = { execFile };
    const handler = createPeerHandler(deps);
    const result = (await handler.request(makeContext("status", { refreshSeconds: 90 }))) as PrStatus;
    expect(result.git).toBe(true);
    expect(result.branch).toBe("feature");
    expect(result.cold).toBe(false);
  });

  test("status caches results and serves from cache on repeat", async () => {
    const { execFile, calls } = makeExecHandler(gitOkResults());
    const deps: PeerDeps = { execFile };
    const handler = createPeerHandler(deps);
    const ctx = makeContext("status", { refreshSeconds: 3600 });
    const first = (await handler.request(ctx)) as PrStatus;
    const second = (await handler.request(ctx)) as PrStatus;
    expect(first.branch).toBe(second.branch);
    // Second call should not re-execute git commands (cache hit).
    const gitCallsAfterFirst = calls.filter((c) => c.file === "git").length;
    await handler.request(ctx);
    const gitCallsAfterThird = calls.filter((c) => c.file === "git").length;
    expect(gitCallsAfterThird).toBe(gitCallsAfterFirst);
  });

  test("refresh operation bypasses cache", async () => {
    const { execFile, calls } = makeExecHandler(gitOkResults());
    const deps: PeerDeps = { execFile };
    const handler = createPeerHandler(deps);
    await handler.request(makeContext("status", { refreshSeconds: 3600 }));
    const before = calls.filter((c) => c.file === "git").length;
    await handler.request(makeContext("refresh", {}));
    const after = calls.filter((c) => c.file === "git").length;
    expect(after).toBeGreaterThan(before);
  });

  test("non-git workspace returns git:false status", async () => {
    const { execFile } = makeExecHandler({
      "git rev-parse --is-inside-work-tree": { exitCode: 128, stdout: "", stderr: "fatal: not a git repository" },
    });
    const deps: PeerDeps = { execFile };
    const handler = createPeerHandler(deps);
    const result = (await handler.request(makeContext("status", {}))) as PrStatus;
    expect(result.git).toBe(false);
  });

  test("merge operation executes gh pr merge", async () => {
    const { execFile, calls } = makeExecHandler({
      "gh pr merge 42 --merge": { exitCode: 0, stdout: "", stderr: "" },
    });
    const deps: PeerDeps = { execFile };
    const handler = createPeerHandler(deps);
    const result = (await handler.request(
      makeContext("merge", { prNumber: 42, method: "merge", deleteBranch: false }),
    )) as { ok: boolean; exitCode: number | null };
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(calls.some((c) => c.file === "gh" && c.args.includes("merge"))).toBe(true);
  });

  test("merge with deleteBranch adds --delete-branch", async () => {
    const { execFile, calls } = makeExecHandler({
      "gh pr merge 7 --squash --delete-branch": { exitCode: 0, stdout: "", stderr: "" },
    });
    const deps: PeerDeps = { execFile };
    const handler = createPeerHandler(deps);
    await handler.request(makeContext("merge", { prNumber: 7, method: "squash", deleteBranch: true }));
    const mergeCall = calls.find((c) => c.file === "gh" && c.args[0] === "pr");
    expect(mergeCall?.args).toContain("--delete-branch");
  });

  test("close operation executes gh pr close", async () => {
    const { execFile, calls } = makeExecHandler({
      "gh pr close 13": { exitCode: 0, stdout: "", stderr: "" },
    });
    const deps: PeerDeps = { execFile };
    const handler = createPeerHandler(deps);
    const result = (await handler.request(makeContext("close", { prNumber: 13 }))) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(calls.some((c) => c.file === "gh" && c.args[0] === "pr" && c.args[1] === "close")).toBe(true);
  });

  test("postMergeCheckout runs git checkout + pull", async () => {
    const { execFile, calls } = makeExecHandler({
      "git checkout main": { exitCode: 0, stdout: "", stderr: "" },
      "git pull origin main": { exitCode: 0, stdout: "", stderr: "" },
    });
    const deps: PeerDeps = { execFile };
    const handler = createPeerHandler(deps);
    const result = (await handler.request(makeContext("postMergeCheckout", { branch: "main" }))) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(calls.filter((c) => c.file === "git")).toHaveLength(2);
  });

  test("postMergeDeleteBranch runs git branch -d", async () => {
    const { execFile, calls } = makeExecHandler({
      "git branch -d feature": { exitCode: 0, stdout: "", stderr: "" },
    });
    const deps: PeerDeps = { execFile };
    const handler = createPeerHandler(deps);
    const result = (await handler.request(makeContext("postMergeDeleteBranch", { branch: "feature" }))) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(calls.some((c) => c.args.includes("-d"))).toBe(true);
  });

  test("unknown operation throws", async () => {
    const { execFile } = makeExecHandler({});
    const deps: PeerDeps = { execFile };
    const handler = createPeerHandler(deps);
    await expect(handler.request(makeContext("bogus", {}))).rejects.toThrow(/Unsupported/);
  });

  test("merge rejects invalid prNumber", async () => {
    const { execFile } = makeExecHandler({});
    const deps: PeerDeps = { execFile };
    const handler = createPeerHandler(deps);
    await expect(handler.request(makeContext("merge", { prNumber: -1, method: "merge" }))).rejects.toThrow();
  });

  test("deduplicates concurrent status probes for the same workspace", async () => {
    let resolveFirst: (() => void) | undefined;
    const gate = new Promise<void>((r) => { resolveFirst = r; });
    let gitCallCount = 0;
    const execFile = async (req: { file: string; args?: readonly string[]; signal: AbortSignal }) => {
      if (req.file === "git" && req.args?.[0] === "rev-parse" && req.args[1] === "--is-inside-work-tree") {
        gitCallCount += 1;
        if (gitCallCount === 1) await gate;
      }
      return { exitCode: 0, stdout: "true\n", stderr: "", stdoutTruncated: false, stderrTruncated: false };
    };
    const deps: PeerDeps = { execFile };
    const handler = createPeerHandler(deps);
    const ctx = makeContext("status", {});
    const p1 = handler.request(ctx);
    const p2 = handler.request(ctx);
    resolveFirst?.();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect((r1 as PrStatus).git).toBe(true);
    expect((r2 as PrStatus).git).toBe(true);
    // Only one probe cycle should have run.
    expect(gitCallCount).toBe(1);
  });
});

// --- .git watcher cache invalidation ---

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error("waitForCondition timed out");
}

describe("serverPeer .git watcher", () => {
  test("a change inside .git invalidates the cache so the next status re-probes", async () => {
    const { execFile, calls } = makeExecHandler(gitOkResults());
    const handler = createPeerHandler({ execFile }, { watchSettleMs: 0 });
    const ctx = makeContext("status", { refreshSeconds: 3600 }, tmpRepo);
    await handler.request(ctx);
    const before = calls.filter((c) => c.file === "git").length;
    // Simulate a shell commit/pull touching .git.
    writeFileSync(join(tmpRepo, ".git", "index"), "changed\n");
    await waitForCondition(() => calls.filter((c) => c.file === "git").length > before);
  });

  test("status after invalidation reflects the fresh branch, not the stale cache", async () => {
    const { execFile, calls } = makeExecHandler(gitOkResults());
    const handler = createPeerHandler({ execFile }, { watchSettleMs: 0 });
    const ctx = makeContext("status", { refreshSeconds: 3600 }, tmpRepo);
    await handler.request(ctx);
    // Shell branch switch: HEAD and probe output change.
    mutableResults["git rev-parse --abbrev-ref HEAD"] = { exitCode: 0, stdout: "other\n", stderr: "" };
    writeFileSync(join(tmpRepo, ".git", "HEAD"), "ref: refs/heads/other\n");
    await waitForCondition(() => handler.peekStatus("proj1:ws1")?.branch === "other");
    const fresh = (await handler.request(ctx)) as PrStatus;
    expect(fresh.branch).toBe("other");
    expect(calls.filter((c) => c.file === "git").length).toBeGreaterThan(0);
  });

  test("non-.git workspace file changes do not invalidate the cache", async () => {
    const { execFile, calls } = makeExecHandler(gitOkResults());
    const handler = createPeerHandler({ execFile }, { watchSettleMs: 0 });
    const ctx = makeContext("status", { refreshSeconds: 3600 }, tmpRepo);
    await handler.request(ctx);
    const before = calls.filter((c) => c.file === "git").length;
    writeFileSync(join(tmpRepo, "src.txt"), "not a git change\n");
    await sleep(80);
    await handler.request(ctx); // long TTL, must remain a cache hit
    expect(calls.filter((c) => c.file === "git").length).toBe(before);
  });

  test("watcher setup failure does not break the status request path", async () => {
    const { execFile } = makeExecHandler(gitOkResults());
    const handler = createPeerHandler({ execFile }, { watchSettleMs: 0 });
    const result = (await handler.request(makeContext("status", { refreshSeconds: 60 }, "/does/not/exist"))) as PrStatus;
    expect(result.git).toBe(true);
    handler.dispose();
  });
});
