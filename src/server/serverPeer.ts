/**
 * Server-side peer request handler for the GitHub PR status plugin.
 *
 * Receives requests from the browser plugin via the paired peer interface and
 * executes git/gh commands through the host-owned execFile capability. Maintains
 * an in-memory cache per workspace to avoid redundant probes.
 */

import { watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { ServerPluginExecFileRequest, ServerPluginPeerRequestContextV5 } from "@jmfederico/pi-web/server-plugin-api";
import { buildStatus, type ExecLike } from "../shared/execProbe.ts";
import { EMPTY_CI } from "../checks.ts";
import type { PrStatus } from "../types.ts";

/** Tunables for the .git watcher (tests pass 0 to skip settle debouncing). */
export interface WatcherOptions {
  /** Debounce applied between a .git change and cache invalidation. */
  watchSettleMs?: number;
}

/** Dependencies injected for testability. */
export interface PeerDeps {
  execFile: (request: ServerPluginExecFileRequest) => Promise<{
    exitCode: number | null;
    stdout: string;
    stderr: string;
  }>;
}

interface CacheEntry {
  status: PrStatus;
  cachedAt: number;
  inFlight?: Promise<PrStatus>;
}

/** Create the peer request handler with injected dependencies. */
export function createPeerHandler(deps: PeerDeps, options: WatcherOptions = {}) {
  const cache = new Map<string, CacheEntry>();
  const watchSettleMs = typeof options.watchSettleMs === "number" && options.watchSettleMs >= 0 ? options.watchSettleMs : 300;
  interface WatchedWorkspace {
    watcher: FSWatcher;
    workspacePath: string;
  }
  const watchers = new Map<string, WatchedWorkspace>();
  const pendingInvalidations = new Map<string, ReturnType<typeof setTimeout>>();

  const exec: ExecLike = async (file, args, cwd, signal) => {
    const result = await deps.execFile({ file, args, cwd, signal });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  };

  async function probeWorkspace(workspacePath: string, signal: AbortSignal): Promise<PrStatus> {
    try {
      return await buildStatus(exec, workspacePath, signal);
    } catch {
      // Probe failure (timeout, abort) yields a minimal non-cold status.
      return {
        git: false,
        staged: 0,
        unstaged: 0,
        untracked: 0,
        ahead: 0,
        behind: 0,
        hasUpstream: false,
        ci: EMPTY_CI,
        cold: false,
        probeAt: Math.floor(Date.now() / 1000),
      };
    }
  }

  function workspaceKey(scope: ServerPluginPeerRequestContextV5["scope"]): string {
    if (scope.kind !== "workspace") throw new Error("This plugin requires workspace scope");
    return `${scope.project.id}:${scope.workspace.id}`;
  }

  /**
   * Attach a .git directory watcher for a workspace (once per workspace).
   * Any file change inside .git (HEAD, index, refs) resets the workspace's
   * cachedAt so the next status request re-probes immediately instead of
   * serving a stale TTL value — this is what makes shell-side git activity
   * (commit, pull, checkout) visible to the browser panel without waiting.
   */
  function ensureWatcher(key: string, workspacePath: string): void {
    if (watchers.has(key) || workspacePath === "") return;
    let watcher: FSWatcher;
    try {
      watcher = watch(join(workspacePath, ".git"), { persistent: false }, () => invalidate(key));
    } catch {
      return; // No .git (or unreadable): nothing to watch; polling remains the fallback.
    }
    watchers.set(key, { watcher, workspacePath });
    watcher.on("error", () => {
      watcher.close();
      watchers.delete(key);
    });
  }

  function invalidate(key: string): void {
    if (pendingInvalidations.has(key)) return;
    pendingInvalidations.set(key, setTimeout(() => {
      pendingInvalidations.delete(key);
      const entry = cache.get(key);
      if (entry === undefined) return;
      entry.cachedAt = 0;
      // Probe proactively so the resolved status is already fresh when the
      // browser panel's next tick arrives; deduplicated through inFlight.
      const watched = watchers.get(key);
      if (watched === undefined || entry.inFlight !== undefined) return;
      const signal = new AbortController().signal;
      const probePromise: Promise<PrStatus> = probeWorkspace(watched.workspacePath, signal);
      void probePromise
        .then((status) => {
          // cachedAt was reset to 0 by the invalidation, so unconditionally adopt
          // the fresh probe unless a forced refresh landed in between (cachedAt moved).
          if (entry.cachedAt === 0) {
            entry.status = status;
            entry.cachedAt = Date.now();
            entry.inFlight = undefined;
          }
        })
        .catch(() => {
          if (entry.inFlight === probePromise) entry.inFlight = undefined;
        });
      entry.inFlight = probePromise;
    }, watchSettleMs));
  }

  async function handleStatus(context: ServerPluginPeerRequestContextV5, force: boolean): Promise<PrStatus> {
    const key = workspaceKey(context.scope);
    const input = context.input as { refreshSeconds?: number };
    const refreshSec = typeof input.refreshSeconds === "number" ? input.refreshSeconds : 90;
    const now = Date.now();

    let entry = cache.get(key);
    if (entry === undefined) {
      entry = { status: { ...EMPTY_STATUS, cold: true }, cachedAt: 0 };
      cache.set(key, entry);
    }

    // Serve from cache if fresh and not forced.
    const age = now - entry.cachedAt;
    const ttl = refreshSec * 1000;
    if (!force && age < ttl && !entry.status.cold) {
      return entry.status;
    }

    // Deduplicate concurrent probes.
    if (entry.inFlight !== undefined) {
      return await entry.inFlight;
    }

    const workspacePath = context.scope.kind === "workspace" ? context.scope.workspace.path : "";
    ensureWatcher(key, workspacePath);
    entry.inFlight = probeWorkspace(workspacePath, context.signal).finally(() => {
      entry.inFlight = undefined;
    });

    try {
      const status = await entry.inFlight;
      entry.status = status;
      entry.cachedAt = now;
      return status;
    } catch (error) {
      // On error, return the last cached status if available, else a cold error.
      if (!entry.status.cold) return entry.status;
      throw error;
    }
  }

  async function handleMerge(context: ServerPluginPeerRequestContextV5): Promise<{ ok: boolean; exitCode: number | null; stderr: string }> {
    const input = context.input as { prNumber: number; method: string; deleteBranch?: boolean };
    const prNumber = input.prNumber;
    if (!Number.isInteger(prNumber) || prNumber < 1) throw new Error("Invalid prNumber");
    const method = input.method === "squash" || input.method === "rebase" ? input.method : "merge";
    const args = ["pr", "merge", String(prNumber), `--${method}`];
    if (input.deleteBranch === true) args.push("--delete-branch");
    const workspacePath = context.scope.kind === "workspace" ? context.scope.workspace.path : "";
    const result = await deps.execFile({ file: "gh", args, cwd: workspacePath, signal: context.signal });
    return { ok: result.exitCode === 0, exitCode: result.exitCode, stderr: result.stderr };
  }

  async function handleClose(context: ServerPluginPeerRequestContextV5): Promise<{ ok: boolean; exitCode: number | null; stderr: string }> {
    const input = context.input as { prNumber: number };
    const prNumber = input.prNumber;
    if (!Number.isInteger(prNumber) || prNumber < 1) throw new Error("Invalid prNumber");
    const workspacePath = context.scope.kind === "workspace" ? context.scope.workspace.path : "";
    const result = await deps.execFile({
      file: "gh",
      args: ["pr", "close", String(prNumber)],
      cwd: workspacePath,
      signal: context.signal,
    });
    return { ok: result.exitCode === 0, exitCode: result.exitCode, stderr: result.stderr };
  }

  async function handlePostMergeCheckout(context: ServerPluginPeerRequestContextV5): Promise<{ ok: boolean; exitCode: number | null; stderr: string }> {
    const input = context.input as { branch: string };
    const branch = sanitizeBranch(input.branch);
    const workspacePath = context.scope.kind === "workspace" ? context.scope.workspace.path : "";
    const checkout = await deps.execFile({ file: "git", args: ["checkout", branch], cwd: workspacePath, signal: context.signal });
    if (checkout.exitCode !== 0) return { ok: false, exitCode: checkout.exitCode, stderr: checkout.stderr };
    const pull = await deps.execFile({ file: "git", args: ["pull", "origin", branch], cwd: workspacePath, signal: context.signal });
    return { ok: pull.exitCode === 0, exitCode: pull.exitCode, stderr: pull.stderr };
  }

  async function handlePostMergeDeleteBranch(context: ServerPluginPeerRequestContextV5): Promise<{ ok: boolean; exitCode: number | null; stderr: string }> {
    const input = context.input as { branch: string };
    const branch = sanitizeBranch(input.branch);
    const workspacePath = context.scope.kind === "workspace" ? context.scope.workspace.path : "";
    const result = await deps.execFile({ file: "git", args: ["branch", "-d", branch], cwd: workspacePath, signal: context.signal });
    return { ok: result.exitCode === 0, exitCode: result.exitCode, stderr: result.stderr };
  }

  return {
    request: async (context: ServerPluginPeerRequestContextV5) => {
      context.signal.throwIfAborted();
      switch (context.operation) {
        case "status":
          return await handleStatus(context, false);
        case "refresh":
          return await handleStatus(context, true);
        case "merge":
          return await handleMerge(context);
        case "close":
          return await handleClose(context);
        case "postMergeCheckout":
          return await handlePostMergeCheckout(context);
        case "postMergeDeleteBranch":
          return await handlePostMergeDeleteBranch(context);
        default:
          throw new Error(`Unsupported operation: ${context.operation}`);
      }
    },
    /** Current cached status for a workspace key (test observation only). */
    peekStatus: (key: string): PrStatus | undefined => cache.get(key)?.status,
    /** Close every .git watcher and pending invalidation timer. */
    dispose: (): void => {
      for (const timer of pendingInvalidations.values()) clearTimeout(timer);
      pendingInvalidations.clear();
      for (const watched of watchers.values()) watched.watcher.close();
      watchers.clear();
      cache.clear();
    },
  };
}

const EMPTY_STATUS: PrStatus = Object.freeze({
  git: false,
  staged: 0,
  unstaged: 0,
  untracked: 0,
  ahead: 0,
  behind: 0,
  hasUpstream: false,
  ci: EMPTY_CI,
  cold: true,
});

function sanitizeBranch(name: string): string {
  if (typeof name !== "string" || name.trim() === "") throw new Error("Invalid branch name");
  // Only allow safe characters; strip anything else.
  return name.replace(/[^a-zA-Z0-9_./-]/g, "");
}
