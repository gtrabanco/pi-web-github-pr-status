import { describe, expect, test } from "bun:test";
import { buildStatus, parsePrJson, type ExecLike, type ExecResult } from "./execProbe.ts";
import type { PrInfo } from "../types.ts";

interface FakeExec {
  (file: string, args: readonly string[], cwd: string, signal: AbortSignal): Promise<ExecResult>;
  calls: Array<{ file: string; args: readonly string[]; cwd: string }>;
  results: Map<string, ExecResult>;
}

function ok(stdout: string): ExecResult {
  return { exitCode: 0, stdout, stderr: "" };
}
function fail(stderr: string): ExecResult {
  return { exitCode: 1, stdout: "", stderr };
}

function fakeExec(results: Record<string, ExecResult>): FakeExec {
  const calls: Array<{ file: string; args: readonly string[]; cwd: string }> = [];
  const resultMap = new Map<string, ExecResult>();
  for (const [key, value] of Object.entries(results)) resultMap.set(key, value);
  const exec = async (file: string, args: readonly string[], cwd: string, _signal: AbortSignal): Promise<ExecResult> => {
    calls.push({ file, args, cwd });
    const key = [file, ...args].join(" ");
    const result = resultMap.get(key);
    if (result !== undefined) return result;
    return ok("");
  };
  return Object.assign(exec, { calls, results: resultMap }) as FakeExec;
}

const CWD = "/ws";
const SIGNAL = new AbortController().signal;

const PR_JSON = JSON.stringify({
  number: 42,
  url: "https://github.com/o/r/pull/42",
  title: "Test PR",
  state: "OPEN",
  isDraft: false,
  author: { login: "someone" },
  headRefName: "feature",
  baseRefName: "main",
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  reviewDecision: "APPROVED",
  statusCheckRollup: [
    { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://x/1", workflowName: "CI" },
    { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS" },
  ],
});

const GH_VIEW_KEY =
  "gh pr view --json number,url,title,state,isDraft,author,headRefName,baseRefName,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup";

function gitOkResults(overrides: Record<string, ExecResult> = {}): Record<string, ExecResult> {
  return {
    "git rev-parse --is-inside-work-tree": ok("true\n"),
    "git rev-parse --abbrev-ref HEAD": ok("feature\n"),
    "git rev-parse HEAD": ok("abc123\n"),
    "git rev-parse --abbrev-ref --symbolic-full-name @{u}": ok("origin/feature\n"),
    "git diff --cached --numstat": ok(""),
    "git diff --numstat": ok(""),
    "git ls-files --others --exclude-standard": ok(""),
    "git rev-list --left-right --count @{u}...HEAD": ok("0\t0\n"),
    ...overrides,
  };
}

describe("parsePrJson", () => {
  test("parses a full gh payload", () => {
    const pr = parsePrJson(PR_JSON);
    expect(pr?.number).toBe(42);
    expect(pr?.state).toBe("OPEN");
    expect(pr?.isDraft).toBe(false);
    expect(pr?.author).toBe("someone");
    expect(pr?.mergeStateStatus).toBe("CLEAN");
  });

  test("rejects malformed or hostile payloads", () => {
    expect(parsePrJson("")).toBeUndefined();
    expect(parsePrJson("not json")).toBeUndefined();
    expect(parsePrJson("[1,2]")).toBeUndefined();
    expect(parsePrJson(JSON.stringify({ number: 0, url: "https://x/y" }))).toBeUndefined();
    expect(parsePrJson(JSON.stringify({ number: 1, url: "javascript:alert(1)" }))).toBeUndefined();
    expect(parsePrJson(JSON.stringify({ number: 1.5, url: "https://x/y" }))).toBeUndefined();
    expect(parsePrJson(JSON.stringify({ number: 1, url: "https://x/y", state: "WEIRD" }))).toBeUndefined();
  });

  test("handles missing optional fields", () => {
    const pr = parsePrJson(JSON.stringify({ number: 7, url: "https://github.com/o/r/pull/7", state: "CLOSED" }));
    expect(pr?.title).toBe("");
    expect(pr?.author).toBeUndefined();
    expect(pr?.headRefName).toBeUndefined();
  });
});

describe("buildStatus", () => {
  test("non-git workspace returns git:false", async () => {
    const exec = fakeExec({ "git rev-parse --is-inside-work-tree": fail("fatal: not a git repository") });
    const status = await buildStatus(exec, CWD, SIGNAL);
    expect(status.git).toBe(false);
    expect(status.cold).toBe(false);
    expect(status.ci.state).toBe("none");
  });

  test("collects full git facts and PR + CI data", async () => {
    const exec = fakeExec(
      gitOkResults({
        "git diff --cached --numstat": ok("1\t1\tsrc/a.ts\n"),
        "git diff --numstat": ok("2\t2\tsrc/b.ts\n3\t3\tsrc/c.ts\n"),
        "git ls-files --others --exclude-standard": ok("new.ts\nuntracked2.ts\n"),
        "git rev-list --left-right --count @{u}...HEAD": ok("2\t5\n"),
        [GH_VIEW_KEY]: ok(PR_JSON),
      }),
    );
    const status = await buildStatus(exec, CWD, SIGNAL);
    expect(status.git).toBe(true);
    expect(status.branch).toBe("feature");
    expect(status.upstream).toBe("origin/feature");
    expect(status.staged).toBe(1);
    expect(status.unstaged).toBe(2);
    expect(status.untracked).toBe(2);
    expect(status.behind).toBe(2);
    expect(status.ahead).toBe(5);
    expect(status.isDirty).toBe(true);
    expect(status.unpushed).toBe(true);
    expect(status.pr?.number).toBe(42);
    expect(status.ci.state).toBe("running");
    expect(status.ci.total).toBe(2);
    expect(status.ci.passed).toBe(1);
    expect(status.ci.running).toBe(1);
    expect(status.gh).toBe("ok");
  });

  test("detached HEAD skips gh", async () => {
    const exec = fakeExec(gitOkResults({ "git rev-parse --abbrev-ref HEAD": ok("HEAD\n") }));
    const status = await buildStatus(exec, CWD, SIGNAL);
    expect(status.branch).toBe("HEAD");
    expect(status.pr).toBeUndefined();
    expect(exec.calls.some((c) => c.file === "gh")).toBe(false);
  });

  test("missing upstream zeroes ahead/behind", async () => {
    const exec = fakeExec(
      gitOkResults({
        "git rev-parse --abbrev-ref --symbolic-full-name @{u}": fail("error: no upstream configured"),
        "git rev-list --left-right --count @{u}...HEAD": fail("fatal: ambiguous argument"),
      }),
    );
    const status = await buildStatus(exec, CWD, SIGNAL);
    expect(status.hasUpstream).toBe(false);
    expect(status.ahead).toBe(0);
    expect(status.behind).toBe(0);
    expect(status.unpushed).toBe(true);
  });

  test("classifies missing gh", async () => {
    const exec = fakeExec(gitOkResults({ [GH_VIEW_KEY]: fail("gh: command not found") }));
    const status = await buildStatus(exec, CWD, SIGNAL);
    expect(status.gh).toBe("missing");
    expect(status.pr).toBeUndefined();
  });

  test("classifies unauthenticated gh", async () => {
    const exec = fakeExec(gitOkResults({ [GH_VIEW_KEY]: fail("gh: HTTP 401: Please run 'gh auth login'") }));
    const status = await buildStatus(exec, CWD, SIGNAL);
    expect(status.gh).toBe("unauthenticated");
  });

  test("'no pull requests found' is a normal empty state, not an error", async () => {
    const exec = fakeExec(
      gitOkResults({
        [GH_VIEW_KEY]: fail('no pull requests found for branch "feature" (try --repo to use a different base repository)'),
      }),
    );
    const status = await buildStatus(exec, CWD, SIGNAL);
    expect(status.gh).toBe("ok");
    expect(status.pr).toBeUndefined();
    expect(status.ghMessage).toBeUndefined();
  });

  test("closed PR yields no CI summary", async () => {
    const closedPr = JSON.stringify({ number: 9, url: "https://github.com/o/r/pull/9", state: "CLOSED", title: "Old" });
    const exec = fakeExec(gitOkResults({ [GH_VIEW_KEY]: ok(closedPr) }));
    const status = await buildStatus(exec, CWD, SIGNAL);
    expect(status.pr?.state).toBe("CLOSED");
    expect(status.ci.state).toBe("none");
  });

  test("passes cwd and signal through to exec", async () => {
    const controller = new AbortController();
    let seenCwd = "";
    let seenSignal: AbortSignal | undefined;
    const exec: ExecLike = async (_file, _args, cwd, signal) => {
      seenCwd = cwd;
      seenSignal = signal;
      return ok("");
    };
    await buildStatus(exec, "/custom/path", controller.signal);
    expect(seenCwd).toBe("/custom/path");
    expect(seenSignal).toBe(controller.signal);
  });
});

describe("guards integration with buildStatus output", () => {
  test("status shape satisfies the browser guards contract", async () => {
    const exec = fakeExec(gitOkResults());
    const status = await buildStatus(exec, CWD, SIGNAL);
    // The fields the browser guards read must exist with correct types.
    expect(typeof status.staged).toBe("number");
    expect(typeof status.unstaged).toBe("number");
    expect(typeof status.untracked).toBe("number");
    expect(typeof status.ahead).toBe("number");
    expect(typeof status.behind).toBe("number");
    expect(typeof status.hasUpstream).toBe("boolean");
    expect(status.pr === undefined || typeof (status.pr as PrInfo).number === "number").toBe(true);
  });
});
