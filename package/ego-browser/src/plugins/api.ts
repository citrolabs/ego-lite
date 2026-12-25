import { assertMcpOperation } from "../mcp-context.js";
import { setPageTouchedListener, setPluginRunner } from "../plugin-hooks.js";
import {
  describePlugin,
  filterPlugins,
  knownPlugins,
  type PluginInfo,
} from "./catalog.js";
import { PluginError } from "./errors.js";
import {
  checkPluginUpdates,
  maintainPlugins,
  nextOfficialStep,
  type MaintenanceResult,
} from "./maintenance.js";
import { requireSitePlugins } from "./feature.js";
import { notePageTouched } from "./hints.js";
import { apiIncompatibility } from "./manifest.js";
import {
  bundleFromOrigin,
  downloadOfficialBundle,
  installBundle,
  installBundleIf,
  installFailure,
  isDelisted,
  loadOfficialCatalog,
  parseThirdPartyOrigin,
  pickOfficialVersion,
  readLock,
  refreshOfficialIndex,
  removeInstalled,
  resolveInstalled,
  scanLocalPlugins,
  uninstallDelisted,
} from "./store.js";
import { runPluginCommand, setPluginHelperContext } from "./runtime.js";

/**
 * Agent-facing plugin management. These run inside the heredoc like every
 * other helper; there are no CLI subcommands, so nothing depends on the
 * launcher that embeds this SDK.
 */

const INDEX_REFRESH_MS = 10_000;
const INSTALL_TIMEOUT_MS = 60_000;

/** Wire the plugin runtime into the Page model and helper context. */
export function installPluginRuntime(
  helperContext: () => Record<string, unknown>,
): void {
  setPluginHelperContext(helperContext);
  setPluginRunner(async (page, task, ref, args, options) => {
    assertMcpOperation();
    await requireSitePlugins();
    assertMcpOperation();
    return runPluginCommand(page as never, task as never, ref, args, options);
  });
  setPageTouchedListener(notePageTouched);
}

/**
 * List site plugins: installed, local, and official ones still downloading
 * in the background (installed: false). Pass a URL or hostname to see the
 * plugins for that site, or { query } to search.
 * @param {string|{query?:string,url?:string}} [filter] URL, hostname, or search options.
 * @returns {Promise<Array<object>>} Plugins with their commands and call signatures.
 */
export async function plugins(
  filter?: string | { query?: string; url?: string },
): Promise<PluginInfo[]> {
  return filterPlugins(knownPlugins(), filter).map(describePlugin);
}

/**
 * Install a site plugin. An official id installs from the official index.
 * Anything else (an absolute directory, a bundle URL, a .git URL, or
 * github:owner/repo[/path][#ref]) is third-party: it runs with the same power
 * as your own scripts, so install one only when the user explicitly asked
 * and pass { allowThirdParty: true }. Third-party plugins never auto-update.
 * @param {string} source Official plugin id or third-party source.
 * @param {{allowThirdParty?:boolean}} [options]
 * @returns {Promise<object>} The installed plugin.
 */
export async function installPlugin(
  source: string,
  options: { allowThirdParty?: boolean } = {},
): Promise<PluginInfo> {
  if (typeof source !== "string" || !source) {
    throw new TypeError(
      "installPlugin(source, { allowThirdParty? }) needs a source string",
    );
  }
  for (const key of Object.keys(options || {})) {
    if (key !== "allowThirdParty") {
      throw new TypeError(`installPlugin received unknown option: ${key}`);
    }
  }
  const refresh = await refreshOfficialIndex(INDEX_REFRESH_MS);
  assertMcpOperation();
  const catalog = loadOfficialCatalog();
  if (catalog.plugins.has(source)) {
    const version = pickOfficialVersion(catalog, source);
    if (!version) {
      throw new PluginError(
        "PLUGIN_NOT_FOUND",
        `no version of ${source} runs on this ego-browser; update Ego Lite`,
        { plugin: source },
      );
    }
    try {
      installBundle(await downloadOfficialBundle(version, INSTALL_TIMEOUT_MS), {
        source: "official",
      });
    } catch (error) {
      assertMcpOperation();
      throw installFailure(source, error);
    }
    return infoFor(source);
  }

  if (/^[a-z0-9][a-z0-9.-]*$/.test(source)) {
    // Without an index the SDK cannot tell whether the id is official.
    if (!catalog.indexed) {
      throw new PluginError(
        "PLUGIN_INSTALL_FAILED",
        `the official plugin index is unavailable (${refresh.error ?? "not fetched"}), so ${source} cannot be installed now`,
        { plugin: source },
      );
    }
    throw new PluginError(
      "PLUGIN_NOT_FOUND",
      `${source} is not an official plugin id`,
      { plugin: source, nextStep: "Run plugins() to list official plugins." },
    );
  }
  if (options.allowThirdParty !== true) {
    throw new PluginError(
      "PLUGIN_INSTALL_FAILED",
      `${source} is a third-party plugin. It is not reviewed by Ego and runs with the same access as your own scripts, including the user's signed-in sites`,
      {
        plugin: source,
        nextStep:
          "Install it only if the user explicitly asked for this plugin, by calling installPlugin(source, { allowThirdParty: true }).",
      },
    );
  }
  const origin = parseThirdPartyOrigin(source);
  let bundle;
  try {
    bundle = await bundleFromOrigin(origin, INSTALL_TIMEOUT_MS);
  } catch (error) {
    assertMcpOperation();
    throw installFailure(source, error);
  }
  assertMcpOperation();
  const id = bundle.manifest.id;
  if (catalog.plugins.has(id)) {
    throw new PluginError(
      "PLUGIN_INSTALL_FAILED",
      `${source} declares id ${id}, which belongs to an official plugin`,
      {
        plugin: id,
        nextStep: `Use the official plugin: installPlugin(${JSON.stringify(id)}).`,
      },
    );
  }
  const incompatible = apiIncompatibility(bundle.manifest);
  if (incompatible) {
    throw new PluginError("PLUGIN_INSTALL_FAILED", incompatible, {
      plugin: id,
      nextStep: "Update Ego Lite, or install an older version of the plugin.",
    });
  }
  if (scanLocalPlugins().plugins.some((plugin) => plugin.manifest.id === id)) {
    throw new PluginError(
      "PLUGIN_INSTALL_FAILED",
      `a local plugin already uses id ${id}; local plugins take precedence`,
      {
        plugin: id,
        nextStep:
          "Remove the local copy first if you want the installed version.",
      },
    );
  }
  const existing = readLock().plugins[id];
  // Checked against the lockfile too: with the official index off or not
  // fetched yet, the catalog check above cannot see an installed official.
  if (existing?.source === "official") {
    throw new PluginError(
      "PLUGIN_INSTALL_FAILED",
      `third-party plugin ${id} uses the id of an installed official plugin`,
      {
        plugin: id,
        nextStep: `Use the official ${id} plugin, or give the third-party plugin another id.`,
      },
    );
  }
  if (
    existing &&
    existing.source === "third-party" &&
    existing.origin &&
    existing.origin !== source
  ) {
    throw new PluginError(
      "PLUGIN_INSTALL_FAILED",
      `plugin id ${id} is already installed from ${existing.origin}`,
      {
        plugin: id,
        nextStep: `Run removePlugin(${JSON.stringify(id)}) first if the user wants to replace it.`,
      },
    );
  }
  installBundle(bundle, { source: "third-party", origin: source });
  return infoFor(id);
}

/**
 * Update official plugins to their newest version, or re-fetch a third-party
 * plugin from where it was installed. An official plugin the official index
 * no longer lists is uninstalled (status "removed").
 * @param {string} [id] Plugin id; omit to update every installed plugin.
 * @returns {Promise<Array<{id:string,from?:string,to?:string,status:string}>>}
 */
/**
 * Another round removed or changed the plugin while its bundle downloaded;
 * installing now would undo that.
 */
const CHANGED_WHILE_DOWNLOADING =
  "skipped: removed or changed while downloading";

export async function updatePlugin(id?: string) {
  const refresh = await refreshOfficialIndex(INDEX_REFRESH_MS);
  assertMcpOperation();
  const catalog = loadOfficialCatalog();
  const lock = readLock();
  const ids = id ? [id] : Object.keys(lock.plugins);
  if (id && !lock.plugins[id]) {
    throw new PluginError("PLUGIN_NOT_FOUND", `${id} is not installed`, {
      plugin: id,
    });
  }
  const results: Array<{
    id: string;
    from?: string;
    to?: string;
    status: string;
  }> = [];
  for (const pluginId of ids) {
    const entry = lock.plugins[pluginId];
    try {
      if (entry.source === "official" && !refresh.ok) {
        // A cached index may be stale: do not report "up to date" from it.
        results.push({
          id: pluginId,
          from: entry.version,
          status: `failed: the official index could not be refreshed: ${refresh.error}`,
        });
        continue;
      }
      if (entry.source === "official") {
        // The same decisions background maintenance makes, applied now.
        if (isDelisted(catalog, pluginId, entry)) {
          results.push({
            id: pluginId,
            from: entry.version,
            status: uninstallDelisted(pluginId, entry)
              ? "removed"
              : "skipped: changed meanwhile",
          });
          continue;
        }
        const step = nextOfficialStep(catalog, pluginId, entry);
        if (!step) {
          results.push({
            id: pluginId,
            from: entry.version,
            status: "up to date",
          });
          continue;
        }
        const installed = installBundleIf(
          await downloadOfficialBundle(step.version, INSTALL_TIMEOUT_MS),
          { source: "official" },
          entry,
        );
        results.push({
          id: pluginId,
          from: entry.version,
          to: installed ? step.version.version : undefined,
          status: installed ? step.status : CHANGED_WHILE_DOWNLOADING,
        });
      } else {
        if (!entry.origin) {
          results.push({
            id: pluginId,
            from: entry.version,
            status: "no origin recorded",
          });
          continue;
        }
        const bundle = await bundleFromOrigin(
          parseThirdPartyOrigin(entry.origin),
          INSTALL_TIMEOUT_MS,
        );
        if (bundle.manifest.id !== pluginId) {
          throw new Error(
            `${entry.origin} now declares id ${bundle.manifest.id}`,
          );
        }
        // Keep the working installation when the new one cannot run here.
        const incompatible = apiIncompatibility(bundle.manifest);
        if (incompatible) throw new Error(incompatible);
        const next = installBundleIf(
          bundle,
          { source: "third-party", origin: entry.origin },
          entry,
        );
        results.push({
          id: pluginId,
          from: entry.version,
          to: next?.version,
          status: !next
            ? CHANGED_WHILE_DOWNLOADING
            : next.integrity === entry.integrity
              ? "up to date"
              : "updated",
        });
      }
    } catch (error) {
      checkPluginUpdates(results);
      results.push({
        id: pluginId,
        from: entry.version,
        status: `failed: ${(error as Error)?.message || String(error)}`,
      });
    }
  }
  return results;
}

/**
 * Remove an installed plugin. A removed official plugin is not downloaded
 * again until installPlugin(id); local plugins are removed by deleting their
 * directory.
 * @param {string} id Plugin id.
 * @returns {Promise<boolean>} Whether anything was removed.
 */
export async function removePlugin(id: string): Promise<boolean> {
  return removeInstalled(id);
}

/**
 * Download and update official plugins now: install the ones the user did not
 * remove, update installed ones to their newest version, reinstall modified
 * files, and uninstall official plugins the index no longer lists. Ego runs this in a background round
 * on its own; call it only when the user asks to refresh plugins.
 * Returns one entry per plugin it changed or failed to change.
 */
export async function runPluginMaintenance(): Promise<MaintenanceResult[]> {
  return maintainPlugins();
}

function infoFor(id: string): PluginInfo {
  const known = knownPlugins().find((plugin) => plugin.id === id);
  if (known) return describePlugin(known);
  let installed;
  try {
    installed = resolveInstalled(id);
  } catch {
    // Damaged files: describe it as not installed.
  }
  return describePlugin({
    id,
    source: installed?.source || "third-party",
    installed: Boolean(installed),
    manifest: installed?.manifest,
    installedVersion: installed?.manifest.version,
  });
}

/** Each helper first checks the browser's site plugins switch (feature.ts). */
function gated<A extends unknown[], R>(
  helper: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args: A) => {
    assertMcpOperation();
    await requireSitePlugins();
    assertMcpOperation();
    return helper(...args);
  };
}

export const pluginHelpers = {
  plugins: gated(plugins),
  installPlugin: gated(installPlugin),
  updatePlugin: gated(updatePlugin),
  removePlugin: gated(removePlugin),
  runPluginMaintenance: gated(runPluginMaintenance),
};
