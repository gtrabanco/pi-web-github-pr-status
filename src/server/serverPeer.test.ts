import { describe, expect, test } from "bun:test";
import { createPeerHandler, type PeerDeps } from "./serverPeer.ts";
import type { ServerPluginPeerRequestContextV5 } from "@jmfederico/pi-web/server-plugin-api";
import type { PrStatus } from "../types.ts";

// --- Fakes ---

interface FakeExecCall {
  file: string;
  args: readonly string[];
  cwd: string;
}

function makeExecHandler(results: Record<string, { exitCode: number | null; stdout: string; stderr: string }>) {
  const calls: FakeExecCall[] = [];
  const execFile = async (req: { file: string; args?: readonly string[]; cwd?: string; signal: AbortSignal }) => {
    calls.push({ file: req.file, args: req.args ?? [], cwd: req.cwd ?? "" });
    const key = [req.file, ...(req.args ?? [])].join(" ");
    const result = results[key];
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
