import { setPageToolsRuntime } from "../tool-hooks.js";
import {
  describeToolset,
  filterToolsets,
  knownToolsets,
  type ToolsetInfo,
} from "./catalog.js";
import { ToolError } from "./errors.js";
import {
  maintainToolsets,
  nextOfficialStep,
  type MaintenanceResult,
} from "./maintenance.js";
import { requireSitePlugins } from "./feature.js";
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
  scanLocalToolsets,
  uninstallDelisted,
} from "./store.js";
import { callPageTool, listPageTools, toolsetToolNames } from "./page-tools.js";
import { setToolHelperContext } from "./runtime.js";

/**
 * Agent-facing toolset management. These run inside the heredoc like every
 * other helper; there are no CLI subcommands, so nothing depends on the
 * launcher that embeds this SDK.
 */

const INDEX_REFRESH_MS = 10_000;
const INSTALL_TIMEOUT_MS = 60_000;

/** Wire the toolset runtime into the Page model and helper context. */
export function installToolRuntime(
  helperContext: () => Record<string, unknown>,
): void {
  setToolHelperContext(helperContext);
  setPageToolsRuntime({
    list: (site) => listPageTools(site as never),
    call: (page, task, site, name, input, options) =>
      callPageTool(
        page as never,
        task as never,
        site as never,
        name,
        input,
        options,
      ),
    toolsetToolNames,
  });
}

/**
 * List toolsets: installed, local, and official ones still downloading in the
 * background (installed: false), each with its tools. Pass a URL or hostname
 * to see the toolsets for that site, or { query } to search. A Page's tools,
 * the website's own included, are listed by page.webmcp.tools().
 * @param {string|{query?:string,url?:string}} [filter] URL, hostname, or search options.
 * @returns {Promise<Array<object>>} Toolsets with their tools and call signatures.
 */
export async function listTools(
  filter?: string | { query?: string; url?: string },
): Promise<ToolsetInfo[]> {
  return filterToolsets(knownToolsets(), filter).map(describeToolset);
}

/**
 * Install a toolset. An official id installs from the official index.
 * Anything else (an absolute directory, a bundle URL, a .git URL, or
 * github:owner/repo[/path][#ref]) is third-party: it runs with the same power
 * as your own scripts, so install one only when the user explicitly asked
 * and pass { allowThirdParty: true }. Third-party toolsets never auto-update.
 * @param {string} source Official toolset id or third-party source.
 * @param {{allowThirdParty?:boolean}} [options]
 * @returns {Promise<object>} The installed toolset.
 */
export async function installTools(
  source: string,
  options: { allowThirdParty?: boolean } = {},
): Promise<ToolsetInfo> {
  if (typeof source !== "string" || !source) {
    throw new TypeError(
      "installTools(source, { allowThirdParty? }) needs a source string",
    );
  }
  for (const key of Object.keys(options || {})) {
    if (key !== "allowThirdParty") {
      throw new TypeError(`installTools received unknown option: ${key}`);
    }
  }
  const refresh = await refreshOfficialIndex(INDEX_REFRESH_MS);
  const catalog = loadOfficialCatalog();
  if (catalog.toolsets.has(source)) {
    const version = pickOfficialVersion(catalog, source);
    if (!version) {
      throw new ToolError(
        "TOOL_NOT_FOUND",
        `no version of ${source} runs on this ego-browser; update Ego Lite`,
        { tool: source },
      );
    }
    try {
      installBundle(await downloadOfficialBundle(version, INSTALL_TIMEOUT_MS), {
        source: "official",
      });
    } catch (error) {
      throw installFailure(source, error);
    }
    return infoFor(source);
  }

  if (/^[a-z0-9][a-z0-9.-]*$/.test(source)) {
    // Without an index the SDK cannot tell whether the id is official.
    if (!catalog.indexed) {
      throw new ToolError(
        "TOOL_INSTALL_FAILED",
        `the official toolset index is unavailable (${refresh.error ?? "not fetched"}), so ${source} cannot be installed now`,
        { tool: source },
      );
    }
    throw new ToolError(
      "TOOL_NOT_FOUND",
      `${source} is not an official toolset id`,
      { tool: source, nextStep: "Run listTools() to list official toolsets." },
    );
  }
  if (options.allowThirdParty !== true) {
    throw new ToolError(
      "TOOL_INSTALL_FAILED",
      `${source} is a third-party toolset. It is not reviewed by Ego and runs with the same access as your own scripts, including the user's signed-in sites`,
      {
        tool: source,
        nextStep:
          "Install it only if the user explicitly asked for this toolset, by calling installTools(source, { allowThirdParty: true }).",
      },
    );
  }
  const origin = parseThirdPartyOrigin(source);
  let bundle;
  try {
    bundle = await bundleFromOrigin(origin, INSTALL_TIMEOUT_MS);
  } catch (error) {
    throw installFailure(source, error);
  }
  const id = bundle.manifest.id;
  if (catalog.toolsets.has(id)) {
    throw new ToolError(
      "TOOL_INSTALL_FAILED",
      `${source} declares id ${id}, which belongs to an official toolset`,
      {
        tool: id,
        nextStep: `Use the official toolset: installTools(${JSON.stringify(id)}).`,
      },
    );
  }
  const incompatible = apiIncompatibility(bundle.manifest);
  if (incompatible) {
    throw new ToolError("TOOL_INSTALL_FAILED", incompatible, {
      tool: id,
      nextStep: "Update Ego Lite, or install an older version of the toolset.",
    });
  }
  if (
    scanLocalToolsets().toolsets.some((toolset) => toolset.manifest.id === id)
  ) {
    throw new ToolError(
      "TOOL_INSTALL_FAILED",
      `a local toolset already uses id ${id}; local toolsets take precedence`,
      {
        tool: id,
        nextStep:
          "Remove the local copy first if you want the installed version.",
      },
    );
  }
  const existing = readLock().toolsets[id];
  // Checked against the lockfile too: with the official index off or not
  // fetched yet, the catalog check above cannot see an installed official.
  if (existing?.source === "official") {
    throw new ToolError(
      "TOOL_INSTALL_FAILED",
      `third-party toolset ${id} uses the id of an installed official toolset`,
      {
        tool: id,
        nextStep: `Use the official ${id} toolset, or give the third-party toolset another id.`,
      },
    );
  }
  if (
    existing &&
    existing.source === "third-party" &&
    existing.origin &&
    existing.origin !== source
  ) {
    throw new ToolError(
      "TOOL_INSTALL_FAILED",
      `toolset id ${id} is already installed from ${existing.origin}`,
      {
        tool: id,
        nextStep: `Run removeTools(${JSON.stringify(id)}) first if the user wants to replace it.`,
      },
    );
  }
  installBundle(bundle, { source: "third-party", origin: source });
  return infoFor(id);
}

/**
 * Update official toolsets to their newest version, or re-fetch a third-party
 * toolset from where it was installed. An official toolset the official index
 * no longer lists is uninstalled (status "removed").
 * @param {string} [id] Toolset id; omit to update every installed toolset.
 * @returns {Promise<Array<{id:string,from?:string,to?:string,status:string}>>}
 */
/**
 * Another round removed or changed the toolset while its bundle downloaded;
 * installing now would undo that.
 */
const CHANGED_WHILE_DOWNLOADING =
  "skipped: removed or changed while downloading";

export async function updateTools(id?: string) {
  const refresh = await refreshOfficialIndex(INDEX_REFRESH_MS);
  const catalog = loadOfficialCatalog();
  const lock = readLock();
  const ids = id ? [id] : Object.keys(lock.toolsets);
  if (id && !lock.toolsets[id]) {
    throw new ToolError("TOOL_NOT_FOUND", `${id} is not installed`, {
      tool: id,
    });
  }
  const results: Array<{
    id: string;
    from?: string;
    to?: string;
    status: string;
  }> = [];
  for (const toolsetId of ids) {
    const entry = lock.toolsets[toolsetId];
    try {
      if (entry.source === "official" && !refresh.ok) {
        // A cached index may be stale: do not report "up to date" from it.
        results.push({
          id: toolsetId,
          from: entry.version,
          status: `failed: the official index could not be refreshed: ${refresh.error}`,
        });
        continue;
      }
      if (entry.source === "official") {
        // The same decisions background maintenance makes, applied now.
        if (isDelisted(catalog, toolsetId, entry)) {
          results.push({
            id: toolsetId,
            from: entry.version,
            status: uninstallDelisted(toolsetId, entry)
              ? "removed"
              : "skipped: changed meanwhile",
          });
          continue;
        }
        const step = nextOfficialStep(catalog, toolsetId, entry);
        if (!step) {
          results.push({
            id: toolsetId,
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
          id: toolsetId,
          from: entry.version,
          to: installed ? step.version.version : undefined,
          status: installed ? step.status : CHANGED_WHILE_DOWNLOADING,
        });
      } else {
        if (!entry.origin) {
          results.push({
            id: toolsetId,
            from: entry.version,
            status: "no origin recorded",
          });
          continue;
        }
        const bundle = await bundleFromOrigin(
          parseThirdPartyOrigin(entry.origin),
          INSTALL_TIMEOUT_MS,
        );
        if (bundle.manifest.id !== toolsetId) {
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
          id: toolsetId,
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
      results.push({
        id: toolsetId,
        from: entry.version,
        status: `failed: ${(error as Error)?.message || String(error)}`,
      });
    }
  }
  return results;
}

/**
 * Remove an installed toolset. A removed official toolset is not downloaded
 * again until installTools(id); local toolsets are removed by deleting their
 * directory.
 * @param {string} id Toolset id.
 * @returns {Promise<boolean>} Whether anything was removed.
 */
export async function removeTools(id: string): Promise<boolean> {
  return removeInstalled(id);
}

/**
 * Download and update official toolsets now: install the ones the user did not
 * remove, update installed ones to their newest version, reinstall modified
 * files, and uninstall official toolsets the index no longer lists. Ego runs this in a background round
 * on its own; call it only when the user asks to refresh toolsets.
 * Returns one entry per toolset it changed or failed to change.
 */
export async function runToolMaintenance(): Promise<MaintenanceResult[]> {
  return maintainToolsets();
}

function infoFor(id: string): ToolsetInfo {
  const known = knownToolsets().find((toolset) => toolset.id === id);
  if (known) return describeToolset(known);
  let installed;
  try {
    installed = resolveInstalled(id);
  } catch {
    // Damaged files: describe it as not installed.
  }
  return describeToolset({
    id,
    source: installed?.source || "third-party",
    installed: Boolean(installed),
    manifest: installed?.manifest,
    installedVersion: installed?.manifest.version,
  });
}

/** Each helper first checks the browser's tools switch (feature.ts). */
function gated<A extends unknown[], R>(
  helper: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args: A) => {
    await requireSitePlugins();
    return helper(...args);
  };
}

export const toolHelpers = {
  listTools: gated(listTools),
  installTools: gated(installTools),
  updateTools: gated(updateTools),
  removeTools: gated(removeTools),
  runToolMaintenance: gated(runToolMaintenance),
};
