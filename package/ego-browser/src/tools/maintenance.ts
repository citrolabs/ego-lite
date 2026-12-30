import { compareVersions } from "./manifest.js";
import {
  downloadOfficialBundle,
  installBundleIf,
  installedBundleIntact,
  isDelisted,
  loadOfficialCatalog,
  pickOfficialVersion,
  toolPaths,
  readJsonFile,
  readLock,
  refreshOfficialIndex,
  removeLegacyPluginHome,
  scanLocalToolsets,
  uninstallDelisted,
  writeJsonFile,
  type LockEntry,
  type OfficialCatalog,
} from "./store.js";

/**
 * Official toolsets are downloaded and updated only here, in a background
 * `ego-browser nodejs` round (see background.ts), never inside an Agent's
 * round: a round uses what is installed and runs without toolsets otherwise.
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

export function readMaintenanceState(): MaintenanceState {
  return readJsonFile<MaintenanceState>(toolPaths().maintenance) || {};
}

export function writeMaintenanceState(state: MaintenanceState): void {
  try {
    writeJsonFile(toolPaths().maintenance, state);
  } catch {
    // A read-only home only loses the spawn throttle.
  }
}

/**
 * Fetch the official index, then install every official toolset that is
 * missing and bring installed ones up to date: the newest published version,
 * and a fresh copy of modified files. Installed official toolsets the index no
 * longer lists are uninstalled. Toolsets the user removed, local overrides and
 * third-party toolsets are left alone.
 */
export async function maintainToolsets(): Promise<MaintenanceResult[]> {
  removeLegacyPluginHome();
  const startedAt = Date.now();
  writeMaintenanceState({ ...readMaintenanceState(), startedAt });
  const results: MaintenanceResult[] = [];
  let error: string | undefined;
  try {
    const refreshed = await refreshOfficialIndex(INDEX_TIMEOUT_MS);
    if (!refreshed.ok) error = refreshed.error;
    const catalog = loadOfficialCatalog();
    const local = new Set(
      scanLocalToolsets().toolsets.map((toolset) => toolset.manifest.id),
    );
    for (const id of catalog.toolsets.keys()) {
      if (local.has(id)) continue;
      // Read per toolset: a round may pin, roll back or remove meanwhile.
      const lock = readLock();
      const entry = lock.toolsets[id];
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
        results.push({
          id,
          from: entry?.version,
          status: "failed",
          error: (installError as Error)?.message || String(installError),
        });
      }
    }
    for (const [id, entry] of Object.entries(readLock().toolsets)) {
      if (!isDelisted(catalog, id, entry)) continue;
      try {
        if (uninstallDelisted(id, entry)) {
          results.push({ id, from: entry.version, status: "removed" });
        }
      } catch (removeError) {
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
  } finally {
    writeMaintenanceState({
      startedAt,
      finishedAt: Date.now(),
      results,
      error,
    });
  }
  return results;
}

/**
 * What to install for one official toolset, if anything: always the newest
 * version this SDK can run. Version numbers do not hold updates back: the
 * Agent reads a tool's current input and result shape from
 * page.webmcp.tools(), and INVALID_ARGS lists them when a call no longer
 * matches.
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
