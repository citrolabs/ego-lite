import { validatePublicApiOptions } from "../public-api-schema.js";
import { knownToolsets, runnableToolsets } from "./catalog.js";
import { ToolError } from "./errors.js";
import { sitePluginsEnabled } from "./feature.js";
import {
  parseToolName,
  siteMatches,
  toolName,
  webUrl,
  type ToolAnnotations,
  type ToolsetManifest,
} from "./manifest.js";
import { DEFAULT_TOOL_TIMEOUT_MS, runToolsetTool } from "./runtime.js";
import {
  callSiteTool,
  displayToolName,
  readSiteTools,
  type SiteTool,
  type SiteToolSession,
} from "./site-tools.js";
import { maintenanceLaunched, requestToolMaintenance } from "./background.js";
import {
  officialIndexUnavailable,
  officialIndexUrl,
  type ToolsetSource,
} from "./store.js";

/**
 * `page.webmcp`: one list and one call for every tool a Page has, whoever
 * provides it.
 *
 *   site  registered by the website through WebMCP; runs inside the page
 *   ego   an official toolset from citrolabs/ego-plugins; runs in Node
 *   user  a third-party or local toolset the user asked for; runs in Node
 *
 * A website's tool wins over a toolset's tool of the same name. Toolsets are
 * offered only while the browser's site plugins switch is on (feature.ts);
 * the website's own tools do not depend on it.
 */

export type PageToolSource = "site" | "ego" | "user";

export type PageTool = {
  name: string;
  description: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations: Required<ToolAnnotations>;
  source: PageToolSource;
};

type PageLike = { label: string; spaceId: number };
type TaskLike = { name?: string };

/** Lends the Page's session for one tool operation. */
export type SiteToolAccess = <T>(
  operation: (session: SiteToolSession) => Promise<T>,
) => Promise<T>;

export type CallToolOptions = { timeout?: number };

export function toolSource(source: ToolsetSource): PageToolSource {
  return source === "official" ? "ego" : "user";
}

/** `await page.webmcp.tools()`. */
export async function listPageTools(site: SiteToolAccess): Promise<PageTool[]> {
  const { tools, url } = await site(readSiteTools);
  const fromSite = tools.map(describeSiteTool);
  const taken = new Set(fromSite.map((tool) => tool.name));
  const fromToolsets = (await toolsetToolsFor(url)).filter(
    (tool) => !taken.has(tool.name),
  );
  return [...fromSite, ...fromToolsets];
}

/** `await page.webmcp.callTool(name, input?, { timeout? })`. */
export async function callPageTool(
  page: PageLike,
  task: TaskLike,
  site: SiteToolAccess,
  name: unknown,
  input: unknown = {},
  options: unknown = {},
): Promise<unknown> {
  if (typeof name !== "string" || !name) {
    throw new TypeError(
      'page.webmcp.callTool expects a tool name as its first argument, for example page.webmcp.callTool("search_catalog", { query: "shoes" })',
    );
  }
  if (options !== undefined) {
    validatePublicApiOptions("Page.webmcp.callTool", options);
  }
  const timeoutMs =
    (options as CallToolOptions | undefined)?.timeout ??
    DEFAULT_TOOL_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const given = input === undefined ? {} : input;

  const fromSite = await site((session) =>
    callSiteTool(session, name, given, timeoutMs, deadline),
  );
  if ("result" in fromSite) return fromSite.result;

  // A name such as "search_everything" has the shape of a toolset's tool
  // without being one: only an id some toolset really has is run as one.
  const parsed = parseToolName(name);
  if (parsed && (await sitePluginsEnabled()) && toolsetExists(parsed.id)) {
    return runToolsetTool(
      page,
      task,
      parsed.id,
      parsed.tool,
      given,
      timeoutMs,
      deadline,
    );
  }
  // Until the official index has been fetched, the name may belong to an
  // official toolset this client has not downloaded. Rounds never download:
  // maintenance is started now, since a round that throws skips its end.
  const downloading =
    parsed !== undefined &&
    (await sitePluginsEnabled()) &&
    Boolean(officialIndexUrl()) &&
    officialIndexUnavailable() !== undefined;
  if (downloading) {
    requestToolMaintenance();
    // A round whose script does not catch this error ends at once, and
    // would lose a launch that is still being prepared.
    await maintenanceLaunched();
  }
  const available = [
    ...fromSite.tools.map((tool) => displayToolName(tool.name)),
    ...(await toolsetToolsFor(fromSite.url)).map((tool) => tool.name),
  ].filter((value): value is string => Boolean(value));
  throw new ToolError(
    "TOOL_NOT_FOUND",
    `Page ${page.label} has no tool named ${JSON.stringify(name.slice(0, 80))}. ${
      available.length > 0
        ? `Its tools: ${[...new Set(available)].slice(0, 20).join(", ")}`
        : "It has no tools"
    }${
      downloading
        ? ". Ego has not downloaded its official toolsets yet and does so in the background, so the tool may exist in a later round"
        : ""
    }`,
    {
      tool: displayToolName(name),
      nextStep:
        available.length > 0
          ? "Call one of the listed tools; await page.webmcp.tools() shows their input."
          : "Fall back to page.snapshot() and hand-written page code for this task.",
    },
  );
}

/**
 * Names of the toolset tools that fit each URL, for the round's status line.
 * Reads only local files, once for all URLs, and only while toolsets are on.
 */
export async function toolsetToolNames(
  urls: Array<string | undefined>,
): Promise<string[][]> {
  const parsed = urls.map(webUrl);
  if (!parsed.some(Boolean) || !(await sitePluginsEnabled())) return [];
  const toolsets = readRunnableToolsets();
  return parsed.map((url) =>
    url ? toolsFitting(url, toolsets).map((tool) => tool.name) : [],
  );
}

async function toolsetToolsFor(url: string | undefined): Promise<PageTool[]> {
  const parsed = webUrl(url);
  if (!parsed || !(await sitePluginsEnabled())) return [];
  return toolsFitting(parsed, readRunnableToolsets());
}

function toolsetExists(id: string): boolean {
  try {
    return knownToolsets().some((toolset) => toolset.id === id);
  } catch {
    return false;
  }
}

function readRunnableToolsets(): ReturnType<typeof runnableToolsets> {
  try {
    return runnableToolsets();
  } catch {
    // An unreadable tool home must not fail a listing of the page's tools.
    return [];
  }
}

function toolsFitting(
  url: URL,
  toolsets: ReturnType<typeof runnableToolsets>,
): PageTool[] {
  return toolsets
    .filter((toolset) => siteMatches(url, toolset.manifest.domains))
    .flatMap((toolset) =>
      describeToolsetTools(toolset.manifest, toolSource(toolset.source)),
    );
}

function describeToolsetTools(
  manifest: ToolsetManifest,
  source: PageToolSource,
): PageTool[] {
  return Object.entries(manifest.tools).map(([name, tool]) => ({
    name: toolName(manifest.id, name),
    description: tool.description,
    ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
    ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
    annotations: {
      readOnly: tool.annotations?.readOnly === true,
      untrustedContent: tool.annotations?.untrustedContent === true,
      consequential: tool.annotations?.consequential === true,
    },
    source,
  }));
}

function describeSiteTool(tool: SiteTool): PageTool {
  return {
    name: tool.name,
    description: tool.description,
    ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
    annotations: tool.annotations,
    source: "site",
  };
}
