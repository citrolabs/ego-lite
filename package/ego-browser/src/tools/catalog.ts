import {
  schemaCallExample,
  schemaOptionalArgs,
  schemaResultShape,
} from "./json-schema.js";
import {
  isApiCompatible,
  siteMatches,
  toolName,
  webUrl,
  type ToolsetManifest,
} from "./manifest.js";
import {
  isDelisted,
  loadOfficialCatalog,
  pickOfficialVersion,
  readLock,
  resolveInstalled,
  scanLocalToolsets,
  type ToolsetSource,
} from "./store.js";

/** One toolset as the Agent sees it, whichever layer provides it. */
export type KnownToolset = {
  id: string;
  source: ToolsetSource;
  installed: boolean;
  manifest?: ToolsetManifest;
  installedVersion?: string;
  latestVersion?: string;
  dir?: string;
  error?: string;
};

/**
 * Every toolset visible to this SDK. Precedence: local directory, then the
 * installed version, then the newest official version not yet installed.
 */
export function knownToolsets(): KnownToolset[] {
  const catalog = loadOfficialCatalog();
  const lock = readLock();
  const local = scanLocalToolsets();
  const out = new Map<string, KnownToolset>();

  for (const toolset of local.toolsets) {
    out.set(toolset.manifest.id, {
      id: toolset.manifest.id,
      source: "local",
      installed: true,
      manifest: toolset.manifest,
      installedVersion: toolset.manifest.version,
      dir: toolset.dir,
    });
  }
  for (const id of Object.keys(lock.toolsets)) {
    if (out.has(id)) continue;
    const entry = lock.toolsets[id];
    // Delisted from the official index: not offered, and maintenance
    // uninstalls it.
    if (isDelisted(catalog, id, entry)) continue;
    let installed;
    let error: string | undefined;
    try {
      installed = resolveInstalled(id);
      if (!installed) error = "installed files are missing; run updateTools()";
    } catch (cause) {
      error = (cause as Error).message;
    }
    out.set(id, {
      id,
      source: entry.source,
      installed: true,
      manifest: installed?.manifest,
      installedVersion: entry.version,
      latestVersion:
        entry.source === "official"
          ? pickOfficialVersion(catalog, id)?.version
          : undefined,
      dir: installed?.dir,
      error,
    });
  }
  for (const id of catalog.toolsets.keys()) {
    if (out.has(id)) continue;
    const latest = pickOfficialVersion(catalog, id);
    if (!latest) continue;
    out.set(id, {
      id,
      source: "official",
      installed: false,
      manifest: latest.manifest,
      latestVersion: latest.version,
    });
  }
  const scanErrors: KnownToolset[] = local.errors.map((entry) => ({
    id: entry.dir,
    source: "local",
    installed: false,
    dir: entry.dir,
    error: entry.error,
  }));
  return [...out.values(), ...scanErrors];
}

export type ToolInfo = {
  /** The name page.webmcp.callTool() takes. */
  name: string;
  /** Executable call with the required input. */
  call: string;
  /** Optional input, with defaults: "limit = 20, lang". */
  optional: string;
  returns: string;
  description: string;
  readOnly: boolean;
  input?: unknown;
};

export type ToolsetInfo = {
  id: string;
  name?: string;
  description?: string;
  source: ToolsetSource;
  installed: boolean;
  version?: string;
  latestVersion?: string;
  domains: string[];
  tools: ToolInfo[];
  error?: string;
  dir?: string;
};

export function describeToolset(toolset: KnownToolset): ToolsetInfo {
  const manifest = toolset.manifest;
  const info: ToolsetInfo = {
    id: toolset.id,
    name: manifest?.name,
    description: manifest?.description,
    source: toolset.source,
    installed: toolset.installed,
    version: toolset.installedVersion,
    latestVersion:
      toolset.latestVersion &&
      toolset.latestVersion !== toolset.installedVersion
        ? toolset.latestVersion
        : undefined,
    domains: manifest?.domains || [],
    tools: Object.entries(manifest?.tools || {}).map(([name, tool]) => ({
      name: toolName(toolset.id, name),
      call: schemaCallExample(toolName(toolset.id, name), tool.inputSchema),
      optional: schemaOptionalArgs(tool.inputSchema),
      returns: schemaResultShape(tool.outputSchema),
      description: tool.description,
      // Only an explicit declaration counts, as for SITE_CHANGED retries.
      readOnly: tool.annotations?.readOnly === true,
      input: tool.inputSchema?.properties,
    })),
    error: toolset.error,
    dir: toolset.source === "local" ? toolset.dir : undefined,
  };
  for (const key of Object.keys(info) as Array<keyof ToolsetInfo>) {
    if (info[key] === undefined) delete info[key];
  }
  return info;
}

/**
 * Toolsets whose tools can run now: installed or local, and written for a
 * toolset API this SDK implements. Official ones not downloaded yet are
 * offered once background maintenance has installed them.
 */
export function runnableToolsets(): Array<
  KnownToolset & { manifest: ToolsetManifest }
> {
  return knownToolsets().filter(
    (toolset): toolset is KnownToolset & { manifest: ToolsetManifest } =>
      Boolean(toolset.manifest) &&
      toolset.installed &&
      isApiCompatible(toolset.manifest!),
  );
}

/** Filter by a URL or hostname, by `{ query }`, or return everything. */
export function filterToolsets(
  toolsets: KnownToolset[],
  filter?: string | { query?: string; url?: string },
): KnownToolset[] {
  if (filter === undefined || filter === null) return toolsets;
  const options = typeof filter === "string" ? { url: filter } : filter;
  if (typeof options !== "object") {
    throw new TypeError(
      "listTools() takes a URL or hostname string, or { query?, url? }",
    );
  }
  let result = toolsets;
  if (options.url) {
    const url =
      webUrl(options.url) ||
      webUrl(`https://${options.url.replace(/^\/+/, "")}`);
    if (!url)
      throw new TypeError(
        `listTools() could not read a hostname from ${options.url}`,
      );
    result = result.filter(
      (toolset) =>
        toolset.manifest && siteMatches(url, toolset.manifest.domains),
    );
  }
  if (options.query) {
    const needle = options.query.toLowerCase();
    result = result.filter((toolset) =>
      JSON.stringify([
        toolset.id,
        toolset.manifest?.name,
        toolset.manifest?.description,
        toolset.manifest?.domains,
        Object.entries(toolset.manifest?.tools || {}).map(([name, tool]) => [
          name,
          tool.description,
        ]),
      ])
        .toLowerCase()
        .includes(needle),
    );
  }
  return result;
}
