import { compareVersions } from "./manifest.js";
import {
  downloadOfficialBundle,
  installBundleIf,
  installedBundleIntact,
  loadOfficialCatalog,
  pickOfficialVersion,
  pluginPaths,
  readJsonFile,
  readLock,
  refreshOfficialIndex,
  revocationFor,
  scanLocalPlugins,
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
  status: "installed" | "updated" | "repaired" | "replaced" | "failed";
  error?: string;
};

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
 * missing and bring installed ones up to date: the newest version within
 * their major version, a replacement for a withdrawn version, and a fresh
 * copy of modified files. Pinned plugins are only repaired or replaced.
 * Plugins the user removed, local overrides and third-party plugins are left
 * alone.
 */
export async function maintainPlugins(): Promise<MaintenanceResult[]> {
  const startedAt = Date.now();
  writeMaintenanceState({ ...readMaintenanceState(), startedAt });
  const results: MaintenanceResult[] = [];
  let error: string | undefined;
  try {
    const refreshed = await refreshOfficialIndex(INDEX_TIMEOUT_MS);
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
        results.push({
          id,
          from: entry?.version,
          status: "failed",
          error: (installError as Error)?.message || String(installError),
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

/** What maintenance should install for one official plugin, if anything. */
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
  if (!entry) {
    const latest = pickOfficialVersion(catalog, id);
    return latest && { version: latest, status: "installed" };
  }
  const revoked = Boolean(
    revocationFor(catalog, id, entry.version, entry.integrity),
  );
  const newest = pickOfficialVersion(catalog, id, {
    sameMajorAs: entry.version,
  });
  if (revoked) {
    return newest && { version: newest, status: "replaced" };
  }
  if (!installedBundleIntact(id, entry)) {
    const same = pickOfficialVersion(catalog, id, { exact: entry.version });
    const repair = entry.pinned ? same : newest || same;
    return repair && { version: repair, status: "repaired" };
  }
  if (
    !entry.pinned &&
    newest &&
    compareVersions(newest.version, entry.version) > 0
  ) {
    return { version: newest, status: "updated" };
  }
  return undefined;
}
