import { describe, expect, test } from "bun:test";
import { createPeerHandler, type PeerDeps } from "./serverPeer.ts";
import type { PiWebServerPluginV5, ServerPluginActivationContextV5, ServerPluginPeerRequestContextV5 } from "@jmfederico/pi-web/server-plugin-api";
import type { PrStatus } from "../types.ts";

/**
 * pi-web's paired-backend request route enforces a strict JSON boundary
 * (cloneBoundedJson): any property whose value is `undefined` makes sessiond
 * answer `invalid-result` ("Server plugin … result must contain only JSON
 * values"), and the browser cache then silently keeps serving stale/empty
 * status (fetchStatus's catch in src/cache.ts). v0.2.0 shipped results with
 * undefined leaves (`pr`, `ghMessage`, `upstream`, `check.url`,
 * `check.workflow`) and stopped working. These tests freeze the contract:
 * every peer result must be strictly JSON-clean — no undefined leaf anywhere.
 */

interface FakeExecCall {
  file: string;
  args: readonly string[];
}

function makeExecHandler(results: Record<string, { exitCode: number | null; stdout: string; stderr: string }>) {
  const calls: FakeExecCall[] = [];
  const execFile: PeerDeps["execFile"] = async (req) => {
    calls.push({ file: req.file, args: req.args ?? [] });
    const result = results[[req.file, ...(req.args ?? [])].join(" ")];
    if (result !== undefined) return { ...result, signal: null, stdoutTruncated: false, stderrTruncated: false };
    return { exitCode: 0, stdout: "", stderr: "", signal: null, stdoutTruncated: false, stderrTruncated: false };
  };
  return { execFile, calls };
}

function makeContext(operation: string, input: unknown): ServerPluginPeerRequestContextV5 {
  return {
    scope: {
      kind: "workspace",
      project: { id: "proj1", name: "P", path: "/proj" },
      workspace: { id: "ws1", projectId: "proj1", path: "/ws", label: "W", isMain: false },
    },
    operation,
    input: input as never,
    signal: new AbortController().signal,
  };
}

/** The strict boundary pi-web applies to every peer result. */
function assertJsonClean(label: string, value: unknown): void {
  if (value === undefined) throw new Error(`${label} is undefined`);
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) assertJsonClean(`${label}.${key}`, child);
}

const GH_KEY =
  "gh pr view --json number,url,title,state,isDraft,author,headRefName,baseRefName,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup";

const GIT_NO_UPSTREAM: Record<string, { exitCode: number | null; stdout: string; stderr: string }> = {
  "git rev-parse --is-inside-work-tree": { exitCode: 0, stdout: "true\n", stderr: "" },
  "git rev-parse --abbrev-ref HEAD": { exitCode: 0, stdout: "main\n", stderr: "" },
  "git rev-parse HEAD": { exitCode: 0, stdout: "abc\n", stderr: "" },
  "git rev-parse --abbrev-ref --symbolic-full-name @{u}": { exitCode: 1, stdout: "", stderr: "" },
  "git diff --cached --numstat": { exitCode: 0, stdout: "", stderr: "" },
  "git diff --numstat": { exitCode: 0, stdout: "", stderr: "" },
  "git ls-files --others --exclude-standard": { exitCode: 0, stdout: "", stderr: "" },
  "git rev-list --left-right --count @{u}...HEAD": { exitCode: 1, stdout: "", stderr: "" },
};

describe("peer result JSON boundary (pi-web cloneBoundedJson contract)", () => {
  test("status with no PR and gh missing carries no undefined leaf", async () => {
    const { execFile } = makeExecHandler({
      ...GIT_NO_UPSTREAM,
      [GH_KEY]: { exitCode: 1, stdout: "", stderr: "sh: 1: gh: command not found" },
    });
    const handler = createPeerHandler({ execFile });
    const result = await handler.request(makeContext("status", {}));
    assertJsonClean("status(no-pr)", result);
    expect((result as PrStatus).pr).toBeUndefined();
    expect((result as PrStatus).ghMessage).toBeString();
    expect((result as PrStatus).upstream).toBeUndefined();
  });

  test("status with an open PR and checks lacking url/workflow carries no undefined leaf", async () => {
    const { execFile } = makeExecHandler({
      ...GIT_NO_UPSTREAM,
      "git rev-parse --abbrev-ref --symbolic-full-name @{u}": { exitCode: 0, stdout: "origin/main\n", stderr: "" },
      "git rev-list --left-right --count @{u}...HEAD": { exitCode: 0, stdout: "0\t0\n", stderr: "" },
      [GH_KEY]: {
        exitCode: 0,
        stdout: JSON.stringify({
          number: 7,
          url: "https://github.com/o/r/pull/7",
          title: "T",
          state: "OPEN",
          isDraft: false,
          statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
        }),
        stderr: "",
      },
    });
    const handler = createPeerHandler({ execFile });
    const result = (await handler.request(makeContext("status", {}))) as PrStatus;
    assertJsonClean("status(with-pr)", result);
    expect(result.pr?.number).toBe(7);
    expect(result.ci.state).toBe("passed");
    expect(result.ci.checks[0]?.url).toBeUndefined();
  });

  test("merge, close and post-merge outcomes carry no undefined leaf", async () => {
    const merge = createPeerHandler({
      execFile: makeExecHandler({ "gh pr merge 42 --merge": { exitCode: 0, stdout: "", stderr: "" } }).execFile,
    });
    assertJsonClean("merge", await merge.request(makeContext("merge", { prNumber: 42, method: "merge", deleteBranch: false })));

    const close = createPeerHandler({
      execFile: makeExecHandler({ "gh pr close 13": { exitCode: 0, stdout: "", stderr: "" } }).execFile,
    });
    assertJsonClean("close", await close.request(makeContext("close", { prNumber: 13 })));

    const pm = createPeerHandler({ execFile: makeExecHandler({}).execFile });
    assertJsonClean("postMergeCheckout", await pm.request(makeContext("postMergeCheckout", { branch: "main" })));
    assertJsonClean("postMergeDeleteBranch", await pm.request(makeContext("postMergeDeleteBranch", { branch: "feature" })));
  });

  test("server entry round-trips a real status result through pi-web's serializer", async () => {
    const plugin = (await import("../server/index.ts")).default as PiWebServerPluginV5;
    const { execFile } = makeExecHandler({
      "git rev-parse --is-inside-work-tree": { exitCode: 0, stdout: "true\n", stderr: "" },
      "git rev-parse --abbrev-ref HEAD": { exitCode: 0, stdout: "main\n", stderr: "" },
      "git rev-parse HEAD": { exitCode: 0, stdout: "abc\n", stderr: "" },
      "git rev-parse --abbrev-ref --symbolic-full-name @{u}": { exitCode: 1, stdout: "", stderr: "" },
      "git diff --cached --numstat": { exitCode: 0, stdout: "", stderr: "" },
      "git diff --numstat": { exitCode: 0, stdout: "", stderr: "" },
      "git ls-files --others --exclude-standard": { exitCode: 0, stdout: "", stderr: "" },
      "git rev-list --left-right --count @{u}...HEAD": { exitCode: 1, stdout: "", stderr: "" },
      [GH_KEY]: { exitCode: 1, stdout: "", stderr: "no pull requests found for branch \"main\"" },
    });
    const activation = await plugin.activate({
      apiVersion: 5,
      pluginId: "github-pr-status",
      packageRoot: import.meta.dir,
      dataDirectory: import.meta.dir,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      settings: {},
      execFile,
      signal: new AbortController().signal,
      lifetimeSignal: new AbortController().signal,
    } as unknown as ServerPluginActivationContextV5);
    const result = (activation.peer?.request as (ctx: ServerPluginPeerRequestContextV5) => Promise<unknown>)(
      makeContext("status", {}),
    );
    expect(result).toBeDefined();
    const settled = await result;
    assertJsonClean("server-entry status", settled);
    expect(JSON.parse(JSON.stringify(settled))).toEqual(settled);
  });
});
