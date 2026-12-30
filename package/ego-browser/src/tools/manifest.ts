import { createHash } from "node:crypto";
import { posix } from "node:path";

import type { JsonSchema } from "./json-schema.js";

/**
 * Toolset API generation this SDK implements. A toolset declares the generation
 * it was written for in `engines.egoToolApi`; the SDK runs toolsets up to
 * its own generation and skips newer ones.
 */
export const TOOL_API_VERSION = 1;

export const MANIFEST_FILE = "ego-tools.json";

export type ToolAnnotations = {
  /** The tool only reads: it changes nothing on the site. */
  readOnly?: boolean;
  /** The result may carry text written by others (posts, comments, reviews). */
  untrustedContent?: boolean;
  /** Running the tool has a lasting effect, such as an order or a message. */
  consequential?: boolean;
};

export type ToolManifest = {
  entry: string;
  description: string;
  annotations?: ToolAnnotations;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
};

export type ToolsetManifest = {
  id: string;
  name?: string;
  version: string;
  description?: string;
  homepage?: string;
  engines?: { egoToolApi?: number };
  /** Hostnames the toolset is written for; used for matching, not enforced. */
  domains: string[];
  tools: Record<string, ToolManifest>;
};

/** A self-contained toolset package: the manifest plus every source file. */
export type ToolsetBundle = {
  format: 2;
  manifest: ToolsetManifest;
  files: Record<string, string>;
};

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*$/;
// A tool name may contain "_". A toolset id cannot, so the public name
// "<toolset id>_<tool>" splits at its first "_".
const TOOL_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

/**
 * A tool entry as a bundle file name: "./x.mjs", "lib\\x.mjs" and
 * "lib//x.mjs" name the files "x.mjs" and "lib/x.mjs".
 */
export function entryFile(entry: string): string {
  return posix.normalize(entry.replace(/\\/g, "/"));
}

/** Throw a readable error unless `value` is a usable toolset manifest. */
export function validateManifest(
  value: unknown,
  source = MANIFEST_FILE,
): ToolsetManifest {
  const fail = (message: string): never => {
    throw new Error(`invalid toolset manifest ${source}: ${message}`);
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("expected a JSON object");
  }
  const manifest = value as ToolsetManifest;
  if (typeof manifest.id !== "string" || !ID_PATTERN.test(manifest.id)) {
    fail(
      'id must be lowercase letters, digits, "-" and "." (for example "x" or "example.blog")',
    );
  }
  if (
    typeof manifest.version !== "string" ||
    !VERSION_PATTERN.test(manifest.version)
  ) {
    fail("version must be MAJOR.MINOR.PATCH");
  }
  if (
    !Array.isArray(manifest.domains) ||
    manifest.domains.length === 0 ||
    manifest.domains.some(
      (domain) =>
        typeof domain !== "string" ||
        !/^[a-z0-9.-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(domain),
    )
  ) {
    fail(
      "domains must be a non-empty array of lowercase hostnames, each optionally with a path prefix such as google.com/maps",
    );
  }
  const api = manifest.engines?.egoToolApi;
  if (api !== undefined && (!Number.isInteger(api) || api < 1)) {
    fail("engines.egoToolApi must be a positive integer");
  }
  if (
    !manifest.tools ||
    typeof manifest.tools !== "object" ||
    Object.keys(manifest.tools).length === 0
  ) {
    fail("tools must declare at least one tool");
  }
  for (const [name, tool] of Object.entries(manifest.tools)) {
    if (!TOOL_PATTERN.test(name)) {
      fail(
        `tool name ${JSON.stringify(name)} must be lowercase letters, digits, "-" and "_"`,
      );
    }
    if (!tool || typeof tool !== "object") {
      fail(`tool ${name} must be an object`);
    }
    if (
      typeof tool.entry !== "string" ||
      !/\.m?js$/.test(tool.entry) ||
      tool.entry.startsWith("/") ||
      tool.entry.split(/[\\/]/).includes("..")
    ) {
      fail(
        `tool ${name} entry must be a relative .js or .mjs path inside the toolset`,
      );
    }
    if (typeof tool.description !== "string" || !tool.description) {
      fail(`tool ${name} needs a description`);
    }
    for (const key of ["inputSchema", "outputSchema"] as const) {
      const schema = tool[key];
      if (schema !== undefined && (typeof schema !== "object" || !schema)) {
        fail(`tool ${name} ${key} must be a JSON Schema object`);
      }
    }
    const annotations = tool.annotations;
    if (
      annotations !== undefined &&
      (!annotations ||
        typeof annotations !== "object" ||
        Object.values(annotations).some((value) => typeof value !== "boolean"))
    ) {
      fail(`tool ${name} annotations must be an object of booleans`);
    }
  }
  return manifest;
}

export function isApiCompatible(manifest: ToolsetManifest): boolean {
  return (manifest.engines?.egoToolApi ?? 1) <= TOOL_API_VERSION;
}

/** Why this runtime cannot run `manifest`, or undefined when it can. */
export function apiIncompatibility(
  manifest: ToolsetManifest,
): string | undefined {
  if (isApiCompatible(manifest)) return undefined;
  return `${manifest.id}@${manifest.version} needs toolset API ${manifest.engines?.egoToolApi}; this ego-browser supports API ${TOOL_API_VERSION}`;
}

/** Compare MAJOR.MINOR.PATCH versions numerically. */
export function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] || 0) - (b[index] || 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/**
 * Content hash of a bundle. The same function hashes a downloaded bundle and
 * an installed directory, so tampering with installed files is detectable.
 * Keys are sorted so the hash does not depend on JSON formatting.
 */
export function bundleIntegrity(bundle: ToolsetBundle): string {
  const canonical = stableStringify({
    format: bundle.format,
    manifest: bundle.manifest,
    files: bundle.files,
  });
  return `sha256-${createHash("sha256").update(canonical).digest("hex")}`;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * True when the URL's host is a domain's host or a subdomain of it, and, for
 * a domain with a path prefix (`google.com/maps`), its path is that prefix or
 * below it. Sites such as Google Maps live under a path of a shared host,
 * where a host-only domain would match every other site on it.
 */
export function siteMatches(
  url: { hostname: string; pathname: string },
  domains: string[],
): boolean {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return domains.some((domain) => {
    const slash = domain.indexOf("/");
    const domainHost = slash === -1 ? domain : domain.slice(0, slash);
    if (host !== domainHost && !host.endsWith(`.${domainHost}`)) return false;
    if (slash === -1) return true;
    const prefix = domain.slice(slash);
    return url.pathname === prefix || url.pathname.startsWith(`${prefix}/`);
  });
}

/** A web URL, or undefined for non-web or unparsable URLs. */
export function webUrl(url: string | undefined): URL | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

/** Throw unless `id` is a valid toolset id (also safe as a single path segment). */
export function assertToolsetId(
  id: unknown,
  api: string,
): asserts id is string {
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    throw new TypeError(
      `${api} expects a toolset id such as "reddit" or "example.blog", got ${JSON.stringify(id)}`,
    );
  }
}

/** The name a toolset's tool is called by: `reddit` + `search` is `reddit_search`. */
export function toolName(id: string, tool: string): string {
  return `${id}_${tool}`;
}

/**
 * Split `"reddit_search"` into toolset id and tool, or undefined when the
 * name cannot belong to a toolset (a website's own tool may have any name).
 */
export function parseToolName(
  name: string,
): { id: string; tool: string } | undefined {
  const split = name.indexOf("_");
  if (split <= 0) return undefined;
  const id = name.slice(0, split);
  const tool = name.slice(split + 1);
  if (!ID_PATTERN.test(id) || !TOOL_PATTERN.test(tool)) return undefined;
  return { id, tool };
}
