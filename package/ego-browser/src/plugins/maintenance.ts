import { assertMcpOperation, isCurrentRound } from "../mcp-context.js";
import { compareVersions } from "./manifest.js";
import {
  downloadOfficialBundle,
  installBundleIf,
  installedBundleIntact,
  isDelisted,
  loadOfficialCatalog,
  pickOfficialVersion,
  pluginPaths,
  readJsonFile,
  readLock,
  refreshOfficialIndex,
  scanLocalPlugins,
  uninstallDelisted,
  writeJsonFile,
  type LockEntry,
  type OfficialCatalog,
} from "./store.js";

/**
 * Official plugins are downloaded and updated only here, in a background
 * `ego-browser nodejs` round (see background.ts), never inside an Agent's
 * round: a round uses what is installed and runs without plugins otherwise.
 */

const INDEX_TIMEOUT_MS = 30_000;
const BUNDLE_TIMEOUT_MS = 60_000;

export type MaintenanceState = {
  startedAt?: number;
  finishedAt?: number;
  results?: MaintenanceResult[];
  error?: string;
};

export type MaintenanceResult = {
  id: string;
  from?: string;
  to?: string;
  status: "installed" | "updated" | "repaired" | "removed" | "failed";
  error?: string;
};

/** Stop a batch before further changes. Earlier plugins commit independently. */
export function checkPluginUpdates(results: { id: string; status: string }[]) {
  try {
    assertMcpOperation();
  } catch (error) {
    if (error.code !== "EGO_MCP_CANCELLED" && error.code !== "EGO_MCP_TIMEOUT")
      throw error;
    const changed = results.filter(({ status }) =>
      ["installed", "updated", "repaired", "removed"].includes(status),
    );
    if (!changed.length) throw error;
    const summary = changed
      .map(({ id, status }) => `${id} ${status}`)
      .join(", ");
    throw Object.assign(
      new Error(`${error.message} Completed plugin changes: ${summary}.`, {
        cause: error,
      }),
      { code: error.code, details: { changed } },
    );
  }
}

export function readMaintenanceState(): MaintenanceState {
  return readJsonFile<MaintenanceState>(pluginPaths().maintenance) || {};
}

export function writeMaintenanceState(state: MaintenanceState): void {
  try {
    writeJsonFile(pluginPaths().maintenance, state);
  } catch {
    // A read-only home only loses the spawn throttle.
  }
}

/**
 * Fetch the official index, then install every official plugin that is
 * missing and bring installed ones up to date: the newest published version,
 * and a fresh copy of modified files. Installed official plugins the index no
 * longer lists are uninstalled. Plugins the user removed, local overrides and
 * third-party plugins are left alone.
 */
export async function maintainPlugins(): Promise<MaintenanceResult[]> {
  const startedAt = Date.now();
  writeMaintenanceState({ ...readMaintenanceState(), startedAt });
  const results: MaintenanceResult[] = [];
  let error: string | undefined;
  try {
    const refreshed = await refreshOfficialIndex(INDEX_TIMEOUT_MS);
    assertMcpOperation();
    if (!refreshed.ok) error = refreshed.error;
    const catalog = loadOfficialCatalog();
    const local = new Set(
      scanLocalPlugins().plugins.map((plugin) => plugin.manifest.id),
    );
    for (const id of catalog.plugins.keys()) {
      if (local.has(id)) continue;
      // Read per plugin: a round may pin, roll back or remove meanwhile.
      const lock = readLock();
      const entry = lock.plugins[id];
      if (!entry && lock.removed?.includes(id)) continue;
      if (entry && entry.source !== "official") continue;
      const step = nextOfficialStep(catalog, id, entry);
      if (!step) continue;
      try {
        // Applied only if the lock still names what was examined.
        const applied = installBundleIf(
          await downloadOfficialBundle(step.version, BUNDLE_TIMEOUT_MS),
          { source: "official" },
          entry ?? null,
        );
        if (applied) {
          results.push({
            id,
            from: entry?.version,
            to: step.version.version,
            status: step.status,
          });
        }
      } catch (installError) {
        assertMcpOperation();
        results.push({
          id,
          from: entry?.version,
          status: "failed",
          error: (installError as Error)?.message || String(installError),
        });
      }
    }
    for (const [id, entry] of Object.entries(readLock().plugins)) {
      if (!isDelisted(catalog, id, entry)) continue;
      try {
        if (uninstallDelisted(id, entry)) {
          results.push({ id, from: entry.version, status: "removed" });
        }
      } catch (removeError) {
        assertMcpOperation();
        results.push({
          id,
          from: entry.version,
          status: "failed",
          error: (removeError as Error)?.message || String(removeError),
        });
      }
    }
  } catch (unexpected) {
    error = (unexpected as Error)?.message || String(unexpected);
    checkPluginUpdates(results);
  } finally {
    if (isCurrentRound()) {
      writeMaintenanceState({
        startedAt,
        finishedAt: Date.now(),
        results,
        error,
      });
    }
  }
  return results;
}

/**
 * What to install for one official plugin, if anything: always the newest
 * version this SDK can run. Version numbers do not hold updates back: the
 * Agent reads a plugin's current args and result shape from its hint or
 * plugins(), and INVALID_ARGS lists them when a call no longer matches.
 */
export function nextOfficialStep(
  catalog: OfficialCatalog,
  id: string,
  entry: LockEntry | undefined,
):
  | {
      version: NonNullable<ReturnType<typeof pickOfficialVersion>>;
      status: MaintenanceResult["status"];
    }
  | undefined {
  const newest = pickOfficialVersion(catalog, id);
  if (!entry) return newest && { version: newest, status: "installed" };
  if (!installedBundleIntact(id, entry)) {
    // Damaged files are repaired, from the same version if nothing newer is
    // published.
    const repair =
      newest && compareVersions(newest.version, entry.version) > 0
        ? newest
        : pickOfficialVersion(catalog, id, { exact: entry.version }) || newest;
    return repair && { version: repair, status: "repaired" };
  }
  if (newest && compareVersions(newest.version, entry.version) > 0) {
    return { version: newest, status: "updated" };
  }
  return undefined;
}
