/**
 * Pure probe logic shared by the server plugin and its tests.
 *
 * Takes an `ExecLike` function (mirrors ServerPluginExecFileRequest minus the
 * signal, which the caller forwards) and produces a `PrStatus` from the raw
 * git/gh command output. No DOM, no files, no side effects — fully unit-testable.
 */

import { summarizeChecks, EMPTY_CI } from "../checks.ts";
import type { CiSummary, GhStatus, PrInfo, PrStatus } from "../types.ts";

/**
 * pi-web's paired-backend route enforces a strict JSON boundary
 * (cloneBoundedJson): a property holding `undefined` makes the host reject the
 * whole result with "must contain only JSON values". Every object returned to
 * the peer must therefore define a key only when its value exists. Optional
 * properties are omitted instead of set to undefined; required ones must be
 * present in `source`.
 */
export function definedEntries<T extends object>(source: T): T {
  const output = {} as T;
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) (output as Record<string, unknown>)[key] = value;
  }
  return output;
}

/** Result shape returned by execFile (matches ServerPluginExecFileResult). */
export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** Executable function signature: file, args, cwd, signal → ExecResult. */
export type ExecLike = (
  file: string,
  args: readonly string[],
  cwd: string,
  signal: AbortSignal,
) => Promise<ExecResult>;

const GH_MISSING_PATTERN = /command not found|not recognized/iu;
const GH_AUTH_PATTERN = /gh auth login|GH_TOKEN|authentication/iu;
const GH_NO_PR_PATTERN = /no pull requests found/iu;

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function parseCount(raw: string): number {
  const match = /^\s*(\d+)\s*$/m.exec(raw);
  return match === null ? 0 : Number(match[1]);
}

function parseAheadBehind(raw: string): { ahead: number; behind: number } {
  const parts = raw.trim().split("\t");
  const behind = parseCount(parts[0] ?? "");
  const ahead = parseCount(parts[1] ?? "");
  return { ahead, behind };
}

/** Validate and narrow an untrusted `gh pr view` JSON object. */
export function parsePrJson(raw: string): PrInfo | undefined {
  if (raw.trim() === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const number = record.number;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1 || number > 2_147_483_647) return undefined;
  const url = record.url;
  if (typeof url !== "string" || !/^https:\/\/[\w.-]+/u.test(url)) return undefined;
  const state = record.state;
  if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") return undefined;
  const author = record.author;
  return {
    number,
    url,
    title: typeof record.title === "string" ? record.title : "",
    state,
    isDraft: record.isDraft === true || record.isDraft === "true",
    ...definedEntries({
      author: typeof author === "object" && author !== null ? optionalString((author as Record<string, unknown>).login) : undefined,
      headRefName: optionalString(record.headRefName),
      baseRefName: optionalString(record.baseRefName),
      mergeable: optionalString(record.mergeable),
      mergeStateStatus: optionalString(record.mergeStateStatus),
      reviewDecision: optionalString(record.reviewDecision),
    }),
  };
}

function classifyGh(stderr: string, hasPr: boolean): { gh?: GhStatus; ghMessage?: string } {
  if (hasPr) return { gh: "ok" };
  const message = stderr.trim();
  if (message === "") return { gh: "error", ghMessage: "gh output unavailable" };
  if (GH_MISSING_PATTERN.test(message)) return { gh: "missing", ghMessage: message.split("\n")[0] ?? "" };
  if (GH_AUTH_PATTERN.test(message)) return { gh: "unauthenticated", ghMessage: message.split("\n")[0] ?? "" };
  if (GH_NO_PR_PATTERN.test(message)) return { gh: "ok" };
  return { gh: "error", ghMessage: message.split("\n")[0] ?? "" };
}

function extractRollup(prRaw: string): unknown {
  if (prRaw.trim() === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(prRaw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return (parsed as Record<string, unknown>).statusCheckRollup;
    }
  } catch {
    /* handled as missing pr */
  }
  return undefined;
}

/**
 * Run the full probe cycle against a workspace and return a PrStatus.
 *
 * Executes git commands first (branch, head, upstream, staged/unstaged/untracked
 * counts, ahead/behind), then `gh pr view` for PR + CI data. Each execFile call
 * is bounded by the provided signal; the caller is responsible for timeouts.
 *
 * Errors from individual commands are classified but do not abort the cycle:
 * a missing `gh` still yields git facts; a non-git workspace yields `git: false`.
 */
export async function buildStatus(
  exec: ExecLike,
  cwd: string,
  signal: AbortSignal,
): Promise<PrStatus> {
  const probeAt = Math.floor(Date.now() / 1000);

  // Step 1: detect git worktree
  const isGit = await exec("git", ["rev-parse", "--is-inside-work-tree"], cwd, signal);
  if (isGit.exitCode !== 0) {
    return { git: false, staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: false, ci: EMPTY_CI, cold: false, probeAt };
  }

  // Step 2: collect git facts in parallel
  const [branchResult, headResult, upstreamResult, stagedResult, unstagedResult, untrackedResult, abResult] =
    await Promise.all([
      exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], cwd, signal),
      exec("git", ["rev-parse", "HEAD"], cwd, signal),
      exec("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], cwd, signal),
      exec("git", ["diff", "--cached", "--numstat"], cwd, signal),
      exec("git", ["diff", "--numstat"], cwd, signal),
      exec("git", ["ls-files", "--others", "--exclude-standard"], cwd, signal),
      exec("git", ["rev-list", "--left-right", "--count", "@{u}...HEAD"], cwd, signal),
    ]);

  const branch = branchResult.exitCode === 0 ? branchResult.stdout.trim() : undefined;
  const head = headResult.exitCode === 0 ? headResult.stdout.trim() : undefined;
  const upstream = upstreamResult.exitCode === 0 ? upstreamResult.stdout.trim() : undefined;
  const staged = stagedResult.exitCode === 0 ? countLines(stagedResult.stdout) : 0;
  const unstaged = unstagedResult.exitCode === 0 ? countLines(unstagedResult.stdout) : 0;
  const untracked = untrackedResult.exitCode === 0 ? countLines(untrackedResult.stdout) : 0;
  const { ahead, behind } = abResult.exitCode === 0 && upstream !== undefined ? parseAheadBehind(abResult.stdout) : { ahead: 0, behind: 0 };

  // Step 3: gh pr view (only when we have a branch)
  let pr: PrInfo | undefined;
  let ci: CiSummary = EMPTY_CI;
  let gh: GhStatus | undefined;
  let ghMessage: string | undefined;

  if (branch !== undefined && branch !== "HEAD") {
    const ghResult = await exec(
      "gh",
      ["pr", "view", "--json", "number,url,title,state,isDraft,author,headRefName,baseRefName,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup"],
      cwd,
      signal,
    );
    const prRaw = ghResult.exitCode === 0 ? ghResult.stdout : "";
    pr = parsePrJson(prRaw);
    const classification = classifyGh(ghResult.stderr, pr !== undefined);
    gh = classification.gh;
    ghMessage = classification.ghMessage;
    if (pr !== undefined && pr.state === "OPEN") {
      ci = summarizeChecks(extractRollup(prRaw));
    }
  }

  const dirty = staged + unstaged + untracked;
  return definedEntries({
    git: true,
    cold: false,
    probeAt,
    branch,
    head,
    upstream,
    staged,
    unstaged,
    untracked,
    ahead: upstream === undefined ? 0 : ahead,
    behind: upstream === undefined ? 0 : behind,
    hasUpstream: upstream !== undefined,
    pr,
    ci,
    ...definedEntries({ gh, ghMessage }),
    isDirty: dirty > 0,
    unpushed: upstream === undefined || ahead > 0,
  });
}

function countLines(stdout: string): number {
  const trimmed = stdout.trim();
  if (trimmed === "") return 0;
  return trimmed.split("\n").length;
}