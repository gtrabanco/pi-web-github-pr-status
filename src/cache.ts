import type { WorkspaceContext } from "@jmfederico/pi-web/plugin-api";
import { SETTINGS_PATH, type PrStatus } from "./types.ts";
import { DEFAULT_SETTINGS, normalizeSettings, type Settings } from "./settings.ts";

interface CacheEntry {
  status?: PrStatus;
  settings?: Settings;
  settingsWarnings: string[];
  settingsError?: string;
  loadedAt: number;
  settingsReadAt: number;
  host?: WorkspaceContext["host"];
  serialized?: string;
  reading?: Promise<void>;
}

const FILE_TTL_MS = 10_000;
const SETTINGS_TTL_MS = 30_000;
const MAX_ENTRIES = 32;

const COLD_ENTRY: CacheEntry = Object.freeze({
  settingsWarnings: [],
  loadedAt: 0,
  settingsReadAt: 0,
});

function contextKey(context: WorkspaceContext): string {
  return `${context.machine.id}:${context.workspace.projectId}:${context.workspace.id}`;
}

function nowMs(): number {
  return Date.now();
}

/**
 * Browser-side cache of PR status and settings, keyed per machine/project/workspace.
 *
 * Status is fetched from the paired server plugin via peer.request("status").
 * Settings are read from the workspace file .pi-web/github-pr.json (unchanged).
 * The cache triggers host.requestRender() when data changes.
 */
export class StatusCache {
  private readonly entries = new Map<string, CacheEntry>();

  get(context: WorkspaceContext): CacheEntry | undefined {
    return this.entries.get(contextKey(context));
  }

  entryStatus(context: WorkspaceContext): PrStatus | undefined {
    return this.entries.get(contextKey(context))?.status;
  }

  statusByKey(machineId: string, projectId: string, workspaceId: string): PrStatus | undefined {
    return this.entries.get(`${machineId}:${projectId}:${workspaceId}`)?.status;
  }

  entrySettings(context: WorkspaceContext): { settings: Settings; warnings: string[]; error?: string } {
    const entry = this.entries.get(contextKey(context));
    return {
      settings: entry?.settings ?? DEFAULT_SETTINGS,
      warnings: entry?.settingsWarnings ?? [],
      error: entry?.settingsError,
    };
  }

  settingsOf(context: WorkspaceContext): Settings {
    return this.entries.get(contextKey(context))?.settings ?? DEFAULT_SETTINGS;
  }

  /**
   * Synchronous cache access for label/panel callbacks: returns the current
   * entry and kicks off a refresh when data is missing or stale.
   * Never awaited by callers — updates arrive via host.requestRender().
   */
  ensureLoaded(context: WorkspaceContext): CacheEntry {
    const key = contextKey(context);
    let entry = this.entries.get(key);
    if (entry === undefined) {
      if (context.state?.selectedWorkspace?.id !== context.workspace.id) return COLD_ENTRY;
      entry = this.evictAndCreate(key);
    }
    entry.host = context.host;
    if (nowMs() - entry.loadedAt > FILE_TTL_MS && entry.reading === undefined) {
      void this.startRead(context, entry, false);
    }
    return entry;
  }

  /** Re-read status and settings without forcing a server probe. */
  async refreshFiles(context: WorkspaceContext, options: { forceSettings?: boolean } = {}): Promise<void> {
    const key = contextKey(context);
    const entry = this.entries.get(key) ?? this.evictAndCreate(key);
    entry.host = context.host;
    await this.startRead(context, entry, options.forceSettings === true);
  }

  /**
   * Force a fresh probe from the server (bypasses server cache).
   * Used by the manual Refresh button.
   */
  async forceRefresh(context: WorkspaceContext): Promise<void> {
    const key = contextKey(context);
    const entry = this.entries.get(key) ?? this.evictAndCreate(key);
    entry.host = context.host;
    await this.startRead(context, entry, false, true);
  }

  private startRead(context: WorkspaceContext, entry: CacheEntry, forceSettings: boolean, forceProbe = false): Promise<void> {
    if (entry.reading !== undefined) return entry.reading;
    entry.reading = (async () => {
      try {
        const settingsStale =
          entry.settings === undefined || forceSettings || nowMs() - entry.settingsReadAt > SETTINGS_TTL_MS;
        const [statusResult, settingsResult] = await Promise.all([
          this.fetchStatus(context, entry, forceProbe),
          settingsStale ? readSettings(context) : Promise.resolve(cachedSettings(entry)),
        ]);
        this.apply(entry, statusResult, settingsResult.settings, settingsResult.warnings, settingsResult.error);
      } catch (error) {
        entry.settingsError = error instanceof Error ? error.message : String(error);
      } finally {
        entry.loadedAt = nowMs();
        entry.reading = undefined;
      }
    })();
    return entry.reading;
  }

  private async fetchStatus(context: WorkspaceContext, entry: CacheEntry, forceProbe: boolean): Promise<PrStatus | undefined> {
    const peer = context.peer;
    if (peer === undefined || peer.request === undefined) {
      // No paired server plugin — return undefined (cold state).
      return undefined;
    }
    const settings = entry.settings ?? DEFAULT_SETTINGS;
    const operation = forceProbe ? "refresh" : "status";
    const input = { refreshSeconds: settings.refreshSeconds };
    try {
      const result = await peer.request(operation, input);
      if (result === null || typeof result !== "object") return undefined;
      return result as unknown as PrStatus;
    } catch {
      // Server unreachable or error — keep last known status.
      return entry.status;
    }
  }

  private apply(
    entry: CacheEntry,
    status: PrStatus | undefined,
    settings: Settings,
    warnings: string[],
    settingsError?: string,
  ): void {
    entry.status = status;
    entry.settings = settings;
    entry.settingsWarnings = warnings;
    entry.settingsError = settingsError;
    entry.settingsReadAt = nowMs();
    const serialized = `${JSON.stringify(status)}\u0000${JSON.stringify([settings, warnings, settingsError])}`;
    const changed = entry.serialized !== serialized;
    entry.serialized = serialized;
    if (changed) entry.host?.requestRender();
  }

  private evictAndCreate(key: string): CacheEntry {
    if (this.entries.size >= MAX_ENTRIES) {
      const oldest = [...this.entries.entries()].sort((left, right) => left[1].loadedAt - right[1].loadedAt)[0];
      if (oldest !== undefined) this.entries.delete(oldest[0]);
    }
    const entry: CacheEntry = {
      settingsWarnings: [],
      loadedAt: 0,
      settingsReadAt: 0,
    };
    this.entries.set(key, entry);
    return entry;
  }
}

function cachedSettings(entry: CacheEntry): { settings: Settings; warnings: string[]; error?: string } {
  return { settings: entry.settings ?? DEFAULT_SETTINGS, warnings: entry.settingsWarnings, error: entry.settingsError };
}

async function readSettings(context: WorkspaceContext): Promise<{ settings: Settings; warnings: string[]; error?: string }> {
  try {
    const file = await context.files.readFile(SETTINGS_PATH);
    if (file.binary) return { settings: DEFAULT_SETTINGS, warnings: [], error: `${SETTINGS_PATH} is binary` };
    const parsed: unknown = JSON.parse(file.content);
    const { settings, warnings } = normalizeSettings(parsed);
    return { settings, warnings };
  } catch {
    return { settings: DEFAULT_SETTINGS, warnings: [] };
  }
}

/** Module-level singleton shared by labels, the panel and actions. */
export const statusCache = new StatusCache();
