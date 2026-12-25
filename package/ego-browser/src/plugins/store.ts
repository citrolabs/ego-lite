import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { pluginHomeDir } from "../env.js";
import { assertMcpOperation, isMcpMode } from "../mcp-context.js";
import { ambientAbortSignal } from "../plugin-hooks.js";
import { PluginError } from "./errors.js";
import {
  assertPluginId,
  MANIFEST_FILE,
  bundleIntegrity,
  compareVersions,
  entryFile,
  isApiCompatible,
  validateManifest,
  type PluginBundle,
  type PluginManifest,
} from "./manifest.js";

/**
 * On-disk plugin state:
 *
 *   ~/.ego-browser/plugins/
 *     package.json                 {"type":"module"} so .js entries load as ESM
 *     installed/<id>/<version>/    one directory per installed version
 *     local/<any>/ego-plugin.json  plugins under development or cloned by hand
 *     lock.json                    active version, source, integrity, pin
 *     index-cache.json             last official index fetched from the network
 *
 * Every function here is synchronous or a short network call; nothing keeps
 * the short-lived round process alive after it returns.
 */

// Published from citrolabs/ego-plugins by its Pages workflow; bundle paths in
// the index resolve against this URL.
export const DEFAULT_OFFICIAL_INDEX_URL = "https://plugins.ego.app/index.json";
export const INDEX_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * The SDK ships no copy of the official plugins, so a failed fetch is retried
 * sooner than a successful one is refreshed: the index may be all there is.
 */
export const INDEX_RETRY_MS = 10 * 60 * 1000;
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024;

export type PluginSource = "official" | "third-party" | "local";

export type IndexVersion = {
  version: string;
  integrity: string;
  bundle: string;
  manifest: PluginManifest;
};

export type IndexPlugin = {
  id: string;
  name?: string;
  description?: string;
  domains: string[];
  versions: IndexVersion[];
};

export type PluginIndex = {
  format: 1;
  plugins: IndexPlugin[];
};

/** The cached official index with every bundle URL resolved. */
export type CatalogPlugin = Omit<IndexPlugin, "versions"> & {
  versions: ResolvedIndexVersion[];
};

export type OfficialCatalog = {
  plugins: Map<string, CatalogPlugin>;
  /**
   * Whether `plugins` is a fetched index for the current index URL. Only
   * then does a missing id mean the plugin was delisted: an index that is
   * off, never fetched, or cached for another URL lists nothing.
   */
  indexed: boolean;
};

type ResolvedIndexVersion = IndexVersion & { bundleUrl: string };

export type LockEntry = {
  version: string;
  source: Exclude<PluginSource, "local">;
  integrity: string;
  origin?: string;
  /** Kept on disk while a round may still be running it. */
  previous?: { version: string; integrity: string };
  installedAt: string;
};

export type Lockfile = {
  format: 1;
  plugins: Record<string, LockEntry>;
  /** Official plugins the user removed; background maintenance skips them. */
  removed?: string[];
};

type IndexCache = {
  url?: string;
  attemptedAt?: number;
  /** When the request that produced `index` started. */
  requestedAt?: number;
  fetchedAt?: number;
  index?: PluginIndex;
  error?: string;
};

export function pluginPaths(home = pluginHomeDir()) {
  return {
    home,
    installed: join(home, "installed"),
    local: join(home, "local"),
    lock: join(home, "lock.json"),
    indexCache: join(home, "index-cache.json"),
    hints: join(home, "hints-seen.json"),
    maintenance: join(home, "maintenance.json"),
    localSnapshots: join(home, "cache", "local"),
  };
}

function ensureHome(): ReturnType<typeof pluginPaths> {
  const paths = pluginPaths();
  mkdirSync(paths.installed, { recursive: true });
  mkdirSync(paths.local, { recursive: true });
  const packageJson = join(paths.home, "package.json");
  if (!existsSync(packageJson)) {
    writeFileSync(packageJson, '{ "type": "module" }\n');
  }
  return paths;
}

export function readJsonFile<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Windows refuses to rename over a file that another process holds open,
 * with EPERM, EACCES or EBUSY. Readers here take no lock and hold the file
 * for well under a millisecond, so the rename is retried for about 1.3 s.
 */
const HELD_OPEN_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_RETRY_DELAYS_MS = [5, 10, 20, 40, 80, 160, 250, 250, 250, 250];

/** Write through a temporary file so a crash never leaves half a JSON file. */
export function writeJsonFile(
  path: string,
  value: unknown,
  rename: (from: string, to: string) => void = renameSync,
): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  for (let attempt = 0; ; attempt += 1) {
    try {
      rename(temporary, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (!code || !HELD_OPEN_CODES.has(code) || delay === undefined) {
        rmSync(temporary, { force: true });
        throw error;
      }
      sleepSync(delay);
    }
  }
}

export function readLock(): Lockfile {
  const lock = readJsonFile<Lockfile>(pluginPaths().lock);
  // Records without a prototype: a plugin id such as "constructor" must
  // never resolve to an inherited property.
  const plugins: Record<string, LockEntry> = Object.create(null);
  if (!lock || lock.format !== 1 || typeof lock.plugins !== "object") {
    return { format: 1, plugins };
  }
  return { ...lock, plugins: Object.assign(plugins, lock.plugins) };
}

export function writeLock(lock: Lockfile): void {
  ensureHome();
  writeJsonFile(pluginPaths().lock, lock);
}

const STORE_LOCK_WAIT_MS = 15_000;
const STORE_LOCK_STALE_MS = 60_000;
let storeLockDepth = 0;

/**
 * Run `fn` while holding the plugin store lock, so concurrent ego-browser
 * processes cannot interleave lockfile read-modify-writes or install and
 * prune the same plugin directory at once. `fn` must be synchronous: the
 * lock is a directory and a crashed holder is only cleared after it is
 * STORE_LOCK_STALE_MS old. Reentrant within one process. Waiting blocks
 * the event loop; `waitMs: 0` fails at once when another process holds it.
 */
export function withStoreLock<T>(
  fn: () => T,
  {
    waitMs = STORE_LOCK_WAIT_MS,
    check,
  }: {
    waitMs?: number;
    check?: () => void;
  } = {},
): T {
  if (storeLockDepth > 0) {
    storeLockDepth += 1;
    try {
      return fn();
    } finally {
      storeLockDepth -= 1;
    }
  }
  ensureHome();
  const path = `${pluginPaths().lock}.lock`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    // A lock wait blocks timers. Check before each attempt, never halfway
    // through a synchronous commit or after it has already succeeded.
    check?.();
    try {
      mkdirSync(path);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(path).mtimeMs > STORE_LOCK_STALE_MS) {
          rmSync(path, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `the plugin store is locked by another ego-browser process (${path})`,
        );
      }
      sleepSync(25);
    }
  }
  storeLockDepth = 1;
  try {
    return fn();
  } finally {
    storeLockDepth = 0;
    rmSync(path, { recursive: true, force: true });
  }
}

function withPluginChange<T>(fn: () => T): T {
  return withStoreLock(fn, { check: assertMcpOperation });
}

// ---------------------------------------------------------------------------
// Official index

export function officialIndexUrl(): string | undefined {
  const configured = process.env.EGO_BROWSER_PLUGIN_INDEX;
  if (configured === undefined || configured === "") {
    return DEFAULT_OFFICIAL_INDEX_URL;
  }
  if (["0", "off", "false", "none"].includes(configured.toLowerCase())) {
    return undefined;
  }
  return configured;
}

function readIndexCache(): IndexCache {
  return readJsonFile<IndexCache>(pluginPaths().indexCache) || {};
}

/**
 * True when the official index is due: 24 hours after a successful fetch, or
 * 10 minutes after a failed one.
 */
export function officialIndexIsStale(now = Date.now()): boolean {
  if (!officialIndexUrl()) return false;
  const cache = readIndexCache();
  if (cache.url !== officialIndexUrl() || !cache.attemptedAt) return true;
  const maxAge = cache.error ? INDEX_RETRY_MS : INDEX_MAX_AGE_MS;
  return now - cache.attemptedAt > maxAge;
}

/**
 * Why no official index is available, when none was ever fetched; used to
 * tell "not published" apart from "could not be checked".
 */
export function officialIndexUnavailable(): string | undefined {
  const url = officialIndexUrl();
  if (!url) return "the official plugin index is disabled";
  const cache = readIndexCache();
  if (cache.url === url && cache.index) return undefined;
  return cache.url === url && cache.error
    ? `the official plugin index could not be fetched (${cache.error})`
    : "the official plugin index has not been fetched yet";
}

/**
 * Fetch the network index and cache it. Failures are recorded and swallowed:
 * the previous cache keeps working offline, and the attempt timestamp keeps
 * every round from retrying a dead network.
 */
export async function refreshOfficialIndex(
  timeoutMs: number,
): Promise<{ ok: boolean; error?: string }> {
  const url = officialIndexUrl();
  if (!url) return { ok: false, error: "the official index is disabled" };
  const attemptedAt = Date.now();
  // Another process may refresh while this one waits on the network: every
  // write re-reads the cache under the store lock and never replaces a newer
  // successful index (it may list newer versions or fewer plugins).
  const update = (change: (cache: IndexCache) => IndexCache) => {
    try {
      withPluginChange(() => {
        const current = readIndexCache();
        writeJsonFile(
          pluginPaths().indexCache,
          change(current.url === url ? current : {}),
        );
      });
    } catch {
      // A read-only home only loses the retry throttle.
      assertMcpOperation();
    }
  };
  try {
    const text = await readUrlText(url, timeoutMs);
    const index = parseIndex(JSON.parse(text), url);
    const fetchedAt = Date.now();
    // Order by when each request started: a slow, older response must not
    // replace one requested later (it may lack newer revocations).
    update((current) =>
      (current.requestedAt ?? current.fetchedAt ?? 0) > attemptedAt
        ? current
        : { url, attemptedAt, requestedAt: attemptedAt, fetchedAt, index },
    );
    return { ok: true };
  } catch (error) {
    // A stopped round says nothing about whether the index is available.
    assertMcpOperation();
    const message = (error as Error)?.message || String(error);
    update((current) => ({
      ...current,
      url,
      attemptedAt: Math.max(current.attemptedAt ?? 0, attemptedAt),
      error: message,
    }));
    return { ok: false, error: message };
  }
}

/** The official index from the last successful fetch. */
export function loadOfficialCatalog(): OfficialCatalog {
  const catalog: OfficialCatalog = { plugins: new Map(), indexed: false };
  const cache = readIndexCache();
  if (!cache.index || !cache.url || cache.url !== officialIndexUrl()) {
    return catalog;
  }
  catalog.indexed = true;
  const base = toUrl(cache.url);
  for (const plugin of cache.index.plugins) {
    catalog.plugins.set(plugin.id, {
      ...plugin,
      versions: plugin.versions.map((version) => ({
        ...version,
        bundleUrl: new URL(version.bundle, base).href,
      })),
    });
  }
  return catalog;
}

function parseIndex(value: unknown, source: string): PluginIndex {
  const index = value as PluginIndex;
  if (!index || index.format !== 1 || !Array.isArray(index.plugins)) {
    throw new Error(`${source} is not a plugin index (format 1)`);
  }
  for (const plugin of index.plugins) {
    if (typeof plugin?.id !== "string" || !Array.isArray(plugin.versions)) {
      throw new Error(`${source} has an invalid plugin entry`);
    }
    for (const version of plugin.versions) {
      validateManifest(
        version.manifest,
        `${source} ${plugin.id}@${version.version}`,
      );
    }
    plugin.versions.sort((a, b) => compareVersions(b.version, a.version));
  }
  return index;
}

/** Newest published version this SDK can run, or exactly `exact`. */
export function pickOfficialVersion(
  catalog: OfficialCatalog,
  id: string,
  { exact }: { exact?: string } = {},
): ResolvedIndexVersion | undefined {
  const plugin = catalog.plugins.get(id);
  if (!plugin) return undefined;
  return plugin.versions.find(
    (version) =>
      isApiCompatible(version.manifest) &&
      (exact === undefined || version.version === exact),
  );
}

export async function downloadOfficialBundle(
  version: ResolvedIndexVersion,
  timeoutMs: number,
): Promise<PluginBundle> {
  const url = version.bundleUrl;
  const bundle = parseBundle(await readUrlText(url, timeoutMs), url);
  if (bundleIntegrity(bundle) !== version.integrity) {
    throw new Error(
      `${url} does not match the integrity recorded in the official index`,
    );
  }
  return bundle;
}

// ---------------------------------------------------------------------------
// Installed and local plugins

export type ResolvedPlugin = {
  manifest: PluginManifest;
  dir: string;
  source: PluginSource;
  integrity?: string;
  lock?: LockEntry;
};

/**
 * Directory of one installed bundle. The name includes a prefix of the
 * integrity hash: Node caches ES modules by URL for the life of the process,
 * so a reinstall with the same version but different files must land at a new
 * path for its entry and shared modules to load fresh.
 */
export function installedVersionDir(
  id: string,
  version: string,
  integrity: string,
): string {
  return join(
    pluginPaths().installed,
    id,
    installedDirName(version, integrity),
  );
}

function installedDirName(version: string, integrity: string): string {
  return `${version}+${integrity.replace(/^sha256-/, "").slice(0, 16)}`;
}

/** Install a bundle as the active version of its plugin. */
export function installBundle(
  bundle: PluginBundle,
  options: { source: LockEntry["source"]; origin?: string },
): LockEntry {
  return installBundleIf(bundle, options, undefined)!;
}

/** The lockfile entry an automatic install decided from; null: none. */
export type ExpectedEntry = Pick<LockEntry, "version" | "integrity">;

/**
 * Install unless the plugin's lockfile entry changed since the caller decided
 * to install (`expect`), for example an update or removal by another round while
 * the bundle downloaded. Returns undefined and changes nothing in that case.
 */
export function installBundleIf(
  bundle: PluginBundle,
  { source, origin }: { source: LockEntry["source"]; origin?: string },
  expect: ExpectedEntry | null | undefined,
): LockEntry | undefined {
  assertMcpOperation();
  ensureHome();
  const { id, version } = bundle.manifest;
  const integrity = bundleIntegrity(bundle);
  const target = installedVersionDir(id, version, integrity);
  // Stage outside installed/: another process pruning installed/<id>/ under
  // the store lock must not delete a bundle still being written. The staging
  // directory itself is never removed, so concurrent installs cannot race on
  // creating and removing it.
  const staging = join(
    pluginPaths().home,
    ".staging",
    `${id}-${process.pid}-${Date.now()}`,
  );
  rmSync(staging, { recursive: true, force: true });
  try {
    writeStaging(staging, bundle);
    return withPluginChange(commit);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  function commit(): LockEntry | undefined {
    if (expect !== undefined) {
      const lock = readLock();
      const current = lock.plugins[id];
      // An automatic first install also yields to a removal made meanwhile.
      const unchanged =
        expect === null
          ? current === undefined && !lock.removed?.includes(id)
          : current !== undefined &&
            current.version === expect.version &&
            current.integrity === expect.integrity;
      if (!unchanged) {
        rmSync(staging, { recursive: true, force: true });
        return undefined;
      }
    }
    if (installedDirIntact(target, integrity)) {
      // Another round already installed this exact bundle and may be loading
      // it now; keep that directory instead of replacing it underneath.
      rmSync(staging, { recursive: true, force: true });
    } else {
      // Damaged or absent: swap the new copy in with renames, so a reader sees
      // either the old directory or the complete new one, not a partial one.
      const old = `${target}.old-${process.pid}-${Date.now()}`;
      mkdirSync(dirname(target), { recursive: true });
      if (existsSync(target)) renameSync(target, old);
      renameSync(staging, target);
      rmSync(old, { recursive: true, force: true });
    }

    const lock = readLock();
    const current = lock.plugins[id];
    const entry: LockEntry = {
      version,
      source,
      integrity,
      origin: origin ?? current?.origin,
      // The replaced content stays on disk (pruning keeps it) while a round
      // that loaded it may still be running.
      previous:
        current &&
        (current.version !== version || current.integrity !== integrity)
          ? { version: current.version, integrity: current.integrity }
          : current?.previous,
      installedAt: new Date().toISOString(),
    };
    if (!entry.origin) delete entry.origin;
    if (!entry.previous) delete entry.previous;
    lock.plugins[id] = entry;
    if (lock.removed) lock.removed = lock.removed.filter((name) => name !== id);
    writeLock(lock);
    pruneVersions(id, [
      installedDirName(version, integrity),
      entry.previous &&
        installedDirName(entry.previous.version, entry.previous.integrity),
    ]);
    return entry;
  }
}

function installedDirIntact(dir: string, integrity: string): boolean {
  try {
    return bundleIntegrity(bundleFromDirectory(dir)) === integrity;
  } catch {
    return false;
  }
}

function writeStaging(staging: string, bundle: PluginBundle): void {
  for (const [path, content] of Object.entries(bundle.files)) {
    const destination = resolve(staging, path);
    if (!destination.startsWith(staging + sep)) {
      throw new Error(`bundle file ${path} escapes the plugin directory`);
    }
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, content);
  }
  writeFileSync(
    join(staging, MANIFEST_FILE),
    `${JSON.stringify(bundle.manifest, null, 2)}\n`,
  );
}

const LOCAL_SNAPSHOTS_KEPT = 3;

function pruneLocalSnapshots(root: string): void {
  // Keep a few recent copies, and any copy used within the grace period: a
  // command in this or another process may still import from it.
  const entries = readdirSync(root)
    .filter((name) => !name.includes(".staging-"))
    .map((name) => ({ name, time: statSync(join(root, name)).mtimeMs }))
    .sort((a, b) => b.time - a.time);
  for (const { name, time } of entries.slice(LOCAL_SNAPSHOTS_KEPT)) {
    if (Date.now() - time < PRUNE_GRACE_MS) continue;
    rmSync(join(root, name), { recursive: true, force: true });
  }
}

/**
 * Copy a local plugin to a directory named by its content and return it.
 * Node caches ES modules by URL for the life of the process, so loading the
 * copy is what makes an edit to any file of the plugin, including modules its
 * entries import, take effect in the same process. Only the files a bundle
 * would contain are copied.
 */
export function snapshotLocalPlugin(dir: string): string {
  const bundle = bundleFromDirectory(dir);
  const integrity = bundleIntegrity(bundle);
  const root = join(pluginPaths().localSnapshots, bundle.manifest.id);
  const target = join(root, integrity.replace(/^sha256-/, "").slice(0, 16));
  if (existsSync(join(target, MANIFEST_FILE))) {
    markInstalledDirUsed(target);
    return target;
  }
  const staging = `${target}.staging-${process.pid}-${Date.now()}`;
  try {
    writeStaging(staging, bundle);
    // Publish under the store lock and recheck: another process may have
    // published the same content meanwhile, and may be importing from it.
    withStoreLock(() => {
      if (existsSync(join(target, MANIFEST_FILE))) {
        markInstalledDirUsed(target);
        return;
      }
      rmSync(target, { recursive: true, force: true });
      renameSync(staging, target);
      pruneLocalSnapshots(root);
    });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return target;
}

/** Keep the active and the rollback version; drop older ones. */
function pruneVersions(id: string, keep: Array<string | undefined>): void {
  const dir = join(pluginPaths().installed, id);
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (keep.includes(name)) continue;
    const path = join(dir, name);
    // A call in this or another process may still be running this version
    // (and import from it); keep it until it has been unused for a while.
    try {
      if (Date.now() - statSync(path).mtimeMs < PRUNE_GRACE_MS) continue;
    } catch {
      continue;
    }
    rmSync(path, { recursive: true, force: true });
  }
}

/** How long a replaced version stays after it was last installed or run. */
const PRUNE_GRACE_MS = 60 * 60_000;

/** Record that a version is in use, so pruning keeps it for a while. */
export function markInstalledDirUsed(dir: string): void {
  try {
    const now = new Date();
    utimesSync(dir, now, now);
  } catch {
    // Best effort: a read-only store only loses the grace period.
  }
}

export function removeInstalled(id: string): boolean {
  assertPluginId(id, "removePlugin");
  const root = resolve(pluginPaths().installed);
  const dir = resolve(root, id);
  if (dirname(dir) !== root) {
    throw new TypeError(`removePlugin refuses to delete ${dir}`);
  }
  return withStoreLock(() => {
    const lock = readLock();
    const existed = Boolean(lock.plugins[id]);
    // Background maintenance installs every official plugin; remember that
    // the user did not want this one, also before its first download.
    // Without a fetched index the id cannot be checked; record the intent,
    // which only ever keeps maintenance from installing that id.
    const official = lock.plugins[id]
      ? lock.plugins[id].source === "official"
      : Boolean(officialIndexUnavailable()) ||
        loadOfficialCatalog().plugins.has(id);
    if (official) {
      lock.removed = [...new Set([...(lock.removed || []), id])];
    }
    delete lock.plugins[id];
    writeLock(lock);
    rmSync(dir, { recursive: true, force: true });
    return existed;
  });
}

/**
 * Whether an installed official plugin was delisted: removing a plugin from
 * the official index removes it from every client. Decided only from a
 * fetched index, so an unreachable or disabled index never delists.
 */
export function isDelisted(
  catalog: OfficialCatalog,
  id: string,
  entry: LockEntry | undefined,
): boolean {
  return (
    entry?.source === "official" && catalog.indexed && !catalog.plugins.has(id)
  );
}

/**
 * Uninstall a delisted official plugin if the lock still records the entry
 * that was examined. Unlike removePlugin(), it does not record the id as
 * removed by the user, so the plugin installs again if the index lists it.
 */
export function uninstallDelisted(id: string, examined: LockEntry): boolean {
  assertPluginId(id, "uninstallDelisted");
  const root = resolve(pluginPaths().installed);
  const dir = resolve(root, id);
  if (dirname(dir) !== root) {
    throw new TypeError(`uninstallDelisted refuses to delete ${dir}`);
  }
  return withPluginChange(() => {
    const lock = readLock();
    const current = lock.plugins[id];
    if (
      !current ||
      current.source !== examined.source ||
      current.version !== examined.version ||
      current.integrity !== examined.integrity
    ) {
      return false;
    }
    delete lock.plugins[id];
    writeLock(lock);
    rmSync(dir, { recursive: true, force: true });
    return true;
  });
}

/** Read an installed version back as a bundle to verify its integrity. */
export function readInstalledBundle(
  id: string,
  version: string,
  integrity: string,
): PluginBundle {
  return bundleFromDirectory(installedVersionDir(id, version, integrity));
}

export function resolveInstalled(id: string): ResolvedPlugin | undefined {
  const entry = readLock().plugins[id];
  if (!entry) return undefined;
  const dir = installedVersionDir(id, entry.version, entry.integrity);
  const manifest = readJsonFile<unknown>(join(dir, MANIFEST_FILE));
  if (!manifest) {
    throw new Error(`${join(dir, MANIFEST_FILE)} is missing or unreadable`);
  }
  const validated = validateManifest(manifest, join(dir, MANIFEST_FILE));
  // The lockfile, not the installed files, says what is installed: a manifest
  // edited to another id or version is damage to repair, not an upgrade.
  if (validated.id !== id || validated.version !== entry.version) {
    throw new Error(
      `${join(dir, MANIFEST_FILE)} declares ${validated.id}@${validated.version}, but ${id}@${entry.version} is installed`,
    );
  }
  return {
    manifest: validated,
    dir,
    source: entry.source,
    integrity: entry.integrity,
    lock: entry,
  };
}

export type LocalPluginScan = {
  plugins: ResolvedPlugin[];
  errors: Array<{ dir: string; error: string }>;
};

/** Plugins under local/: one plugin per child directory, loaded as-is. */
export function scanLocalPlugins(): LocalPluginScan {
  const scan: LocalPluginScan = { plugins: [], errors: [] };
  const root = pluginPaths().local;
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return scan;
  }
  const seen = new Map<string, string>();
  for (const name of names.sort()) {
    if (name.startsWith(".")) continue;
    const dir = join(root, name);
    const manifestPath = join(dir, MANIFEST_FILE);
    if (!existsSync(manifestPath)) continue;
    try {
      const manifest = validateManifest(
        JSON.parse(readFileSync(manifestPath, "utf8")),
        manifestPath,
      );
      const duplicate = seen.get(manifest.id);
      if (duplicate) {
        throw new Error(
          `plugin id ${manifest.id} is also defined in ${duplicate}; plugin ids must be unique`,
        );
      }
      seen.set(manifest.id, dir);
      scan.plugins.push({ manifest, dir, source: "local" });
    } catch (error) {
      scan.errors.push({ dir, error: (error as Error).message });
    }
  }
  return scan;
}

// ---------------------------------------------------------------------------
// Bundles from directories, URLs and Git

const SKIPPED_NAMES = new Set(["node_modules", ".git", "test", "tests"]);
const BUNDLE_FILE = /\.(m?js|json|txt)$/;

/**
 * Whether a bundle path is one a plugin bundle contains. The same rule
 * selects files from a directory and checks downloaded bundles, so an
 * installed bundle always re-hashes to its recorded integrity.
 */
function isBundlePath(name: string): boolean {
  const parts = name.split("/");
  return (
    name !== MANIFEST_FILE &&
    BUNDLE_FILE.test(name) &&
    parts.every(
      (part) =>
        part !== "" &&
        part !== ".." &&
        !part.startsWith(".") &&
        !SKIPPED_NAMES.has(part),
    )
  );
}

export function bundleFromDirectory(dir: string): PluginBundle {
  const manifestPath = join(dir, MANIFEST_FILE);
  if (!existsSync(manifestPath)) {
    throw new Error(`${dir} has no ${MANIFEST_FILE}`);
  }
  const manifest = validateManifest(
    JSON.parse(readFileSync(manifestPath, "utf8")),
    manifestPath,
  );
  const files: Record<string, string> = {};
  let total = 0;
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || SKIPPED_NAMES.has(entry.name)) continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      const name = relative(dir, path).split(sep).join("/");
      if (!isBundlePath(name)) continue;
      total += statSync(path).size;
      if (total > MAX_BUNDLE_BYTES) {
        throw new Error(`${dir} is larger than ${MAX_BUNDLE_BYTES} bytes`);
      }
      files[name] = readFileSync(path, "utf8");
    }
  };
  walk(dir);
  for (const [name, command] of Object.entries(manifest.commands)) {
    if (files[entryFile(command.entry)] === undefined) {
      throw new Error(
        `${manifestPath}: command ${name} entry ${command.entry} does not exist`,
      );
    }
  }
  return { format: 1, manifest, files };
}

function parseBundle(text: string, source: string): PluginBundle {
  if (text.length > MAX_BUNDLE_BYTES * 2) {
    throw new Error(`${source} is too large for a plugin bundle`);
  }
  const bundle = JSON.parse(text) as PluginBundle;
  if (!bundle || bundle.format !== 1 || typeof bundle.files !== "object") {
    throw new Error(`${source} is not a plugin bundle (format 1)`);
  }
  validateManifest(bundle.manifest, source);
  for (const [name, content] of Object.entries(bundle.files)) {
    if (!isBundlePath(name) || typeof content !== "string") {
      throw new Error(
        `${source}: ${JSON.stringify(name)} is not a file a plugin bundle may contain (.js, .mjs, .json, .md, .txt outside hidden and test directories)`,
      );
    }
  }
  // The same limit bundleFromDirectory() applies when the installed copy is
  // verified: a larger bundle would install and then never run.
  let total = 0;
  for (const content of Object.values(bundle.files)) {
    total += Buffer.byteLength(content, "utf8");
  }
  if (total > MAX_BUNDLE_BYTES) {
    throw new Error(`${source} is larger than ${MAX_BUNDLE_BYTES} bytes`);
  }
  for (const [name, command] of Object.entries(bundle.manifest.commands)) {
    if (typeof bundle.files[entryFile(command.entry)] !== "string") {
      throw new Error(
        `${source}: command ${name} entry ${command.entry} is missing`,
      );
    }
  }
  return bundle;
}

export type ThirdPartyOrigin =
  | { kind: "directory"; path: string }
  | { kind: "bundle"; url: string }
  | { kind: "git"; url: string; ref?: string; subdir?: string };

/** Classify a third-party install source string. */
export function parseThirdPartyOrigin(source: string): ThirdPartyOrigin {
  const github = /^github:([\w.-]+)\/([\w.-]+)((?:\/[\w.-]+)*)(?:#(.+))?$/.exec(
    source,
  );
  if (github) {
    return {
      kind: "git",
      url: `https://github.com/${github[1]}/${github[2]}.git`,
      subdir: github[3] ? github[3].slice(1) : undefined,
      ref: github[4],
    };
  }
  if (/^git\+/.test(source) || /\.git(#.*)?$/.test(source)) {
    const [url, ref] = source.replace(/^git\+/, "").split("#");
    return { kind: "git", url, ref };
  }
  if (/^https?:\/\//.test(source)) {
    const repo = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)\/?$/.exec(
      source,
    );
    if (repo) {
      return {
        kind: "git",
        url: `https://github.com/${repo[1]}/${repo[2]}.git`,
      };
    }
    return { kind: "bundle", url: source };
  }
  if (source.startsWith("file:")) {
    return { kind: "directory", path: fileURLToPath(source) };
  }
  const expanded = source.startsWith("~")
    ? join(process.env.HOME || process.env.USERPROFILE || "", source.slice(1))
    : source;
  if (isAbsolute(expanded)) return { kind: "directory", path: expanded };
  throw new Error(
    `cannot install ${JSON.stringify(source)}: use an official plugin id, an absolute directory path, a bundle URL, a .git URL, or github:owner/repo[/path][#ref]`,
  );
}

export async function bundleFromOrigin(
  origin: ThirdPartyOrigin,
  timeoutMs: number,
): Promise<PluginBundle> {
  if (origin.kind === "directory") return bundleFromDirectory(origin.path);
  if (origin.kind === "bundle") {
    return parseBundle(await readUrlText(origin.url, timeoutMs), origin.url);
  }
  const work = await mkdtemp(join(tmpdir(), "ego-plugin-"));
  try {
    const args = ["clone", "--depth", "1"];
    if (origin.ref) args.push("--branch", origin.ref);
    args.push(origin.url, join(work, "repo"));
    assertMcpOperation();
    await promisify(execFile)("git", args, {
      timeout: timeoutMs,
      signal: isMcpMode() ? ambientAbortSignal() : undefined,
    });
    return bundleFromDirectory(join(work, "repo", origin.subdir || ""));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------

async function readUrlText(url: string, timeoutMs: number): Promise<string> {
  assertMcpOperation();
  if (url.startsWith("file:")) return readFileSync(fileURLToPath(url), "utf8");
  if (isAbsolute(url)) return readFileSync(url, "utf8");
  const stop = isMcpMode() && ambientAbortSignal();
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetch(url, {
    signal: stop ? AbortSignal.any([stop, timeout]) : timeout,
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`GET ${url} failed: HTTP ${response.status}`);
  }
  return response.text();
}

function toUrl(location: string): string {
  return isAbsolute(location) ? pathToFileURL(location).href : location;
}

/** Wrap install-path failures so callers always see the plugin error format. */
export function installFailure(id: string, error: unknown): PluginError {
  if (error instanceof PluginError) return error;
  return new PluginError(
    "PLUGIN_INSTALL_FAILED",
    `could not install ${id}: ${(error as Error)?.message || String(error)}`,
    { plugin: id, cause: error },
  );
}

/** True when an installed version's files still hash to its integrity. */
export function installedBundleIntact(
  id: string,
  entry: Pick<LockEntry, "version" | "integrity">,
): boolean {
  try {
    return (
      bundleIntegrity(
        readInstalledBundle(id, entry.version, entry.integrity),
      ) === entry.integrity
    );
  } catch {
    return false;
  }
}
