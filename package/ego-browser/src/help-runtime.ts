import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "acorn";

import { HELP_TOPICS } from "./help-topics.js";

import {
  PUBLIC_API_SCHEMA,
  displayName,
  publicApiEntry,
  type PublicApiEntry,
} from "./public-api-schema.js";

type ParamInfo = {
  name: string;
  type: string | null;
  description: string | null;
  optional: boolean;
  rest: boolean;
  default: string | null;
};

export type HelperDoc = {
  name: string;
  signature: string;
  description: string | null;
  params: ParamInfo[];
  returns: string | null;
  async: boolean;
  public?: boolean;
};

let cache: Map<string, HelperDoc> | null = null;

const fileMethods = new Set([
  "Page.setInputFiles",
  "Page.waitForFileChooser",
  "Page.waitForEvent",
  "Page.screenshot",
  "Page.fetch",
]);

function methodHelp(entry: PublicApiEntry): string {
  const options = Object.entries(entry.options ?? {}).map(([key, opt]) => {
    const type = opt.values?.join(" | ") ?? opt.kind;
    return `  ${key} (${type})  ${opt.description}`;
  });
  return [
    entry.signature,
    entry.summary,
    ...options,
    `Returns ${entry.returns}`,
    entry.example,
  ]
    .filter(Boolean)
    .join("\n");
}

function index(entries: PublicApiEntry[]): string {
  const groups = Map.groupBy(entries, ({ name }) =>
    name.includes(".")
      ? displayName(name.slice(0, name.lastIndexOf(".")))
      : "Functions",
  );
  return Array.from(groups, ([title, items]) =>
    [title, ...items.map((e) => e.signature)].join("\n"),
  ).join("\n\n");
}

// Resolve entries in the calling turn so CLI and MCP overrides never leak across calls.
export function mcpHelp(names: string[]): string {
  const entries = PUBLIC_API_SCHEMA.map(({ name }) => publicApiEntry(name)!);
  const visible = entries.filter((entry) => !entry.deprecated);
  if (!names.length)
    return [
      'Use help("page") or help("file") for an index, help("page.click", "download.saveAs") for details.',
      `Topics: ${Object.keys(HELP_TOPICS).join(", ")}`,
      index(visible),
    ].join("\n\n");

  const queries = new Set(
    names.map((name) =>
      typeof name === "string" ? displayName(name.trim()) : "",
    ),
  );
  // A detailed lookup takes precedence over the same signature in any index.
  const covered = new Set(queries);
  const sections: string[] = [];
  for (const key of queries) {
    const entry = entries.find(({ name }) => displayName(name) === key);
    if (entry) {
      sections.push(methodHelp(entry));
      continue;
    }
    if (Object.hasOwn(HELP_TOPICS, key)) {
      sections.push(HELP_TOPICS[key]);
      continue;
    }
    if (key === "file") {
      sections.push(
        'Use absolute paths under EGO_DEVICE_DIR on the browser device (synthesized text/JSON/CSV can be written there with node:fs/promises). See help("upload", "download"). Saving a screenshot, download or response overwrites the target. Print the path after success if needed. For transfers use search({ query: "files" }).',
      );
    }
    const members = visible.filter(({ name }) =>
      key === "file"
        ? fileMethods.has(name) ||
          name.startsWith("Download.") ||
          name.startsWith("FileChooser.")
        : displayName(name).startsWith(key + "."),
    );
    if (!members.length) {
      sections.push(
        `Unknown help topic ${JSON.stringify(key.slice(0, 80))}. Call help() for the index.`,
      );
      continue;
    }
    const remaining = members.filter(
      ({ name }) => !covered.has(displayName(name)),
    );
    for (const { name } of remaining) covered.add(displayName(name));
    if (remaining.length) sections.push(index(remaining));
  }
  return sections.join("\n\n");
}

export function help(
  helpers: Record<string, unknown>,
  ...names: string[]
): HelperDoc | HelperDoc[] | string {
  if (names.length === 0) {
    return PUBLIC_API_SCHEMA.map(({ name }) => publicApiEntry(name)!)
      .filter((entry) => !entry.deprecated)
      .map(publicEntryToHelpDoc);
  }
  if (names[0] === "legacy") {
    const docs = getDocsMap();
    if (names.length === 1) {
      return [...docs.values()].filter(
        (doc) => doc.name in helpers && !publicApiEntry(doc.name),
      );
    }
    return helpLegacyNames(docs, names.slice(1));
  }
  if (names.length === 1) {
    const publicEntry = findPublicEntry(names[0]);
    if (publicEntry) return publicEntryToHelpDoc(publicEntry);
    if (names[0] in helpers) {
      return `Legacy helper hidden from default help: ${names[0]}. Use help("legacy", "${names[0]}").`;
    }
    return `Unknown helper: ${names[0]}`;
  }
  return names.map((name) => {
    const publicEntry = findPublicEntry(name);
    if (publicEntry) return publicEntryToHelpDoc(publicEntry);
    return {
      name,
      signature: name,
      description: `Legacy helper hidden from default help. Use help("legacy", "${name}").`,
      params: [],
      returns: null,
      async: false,
    };
  });
}

export function formatHelp(doc: HelperDoc): string {
  const lines: string[] = [];
  if (doc.public) {
    lines.push(doc.name, "");
  }
  if (doc.description) {
    lines.push(doc.description);
  }
  for (const p of doc.params) {
    const opt = p.optional ? "?" : "";
    const type = p.type ? `: ${p.type}` : "";
    const desc = p.description ? ` — ${p.description}` : "";
    const def = p.default ? ` (default: ${p.default})` : "";
    lines.push(
      `@param ${p.rest ? "..." : ""}${p.name}${opt}${type}${desc}${def}`,
    );
  }
  if (doc.returns) {
    lines.push(`@returns ${doc.returns}`);
  }
  lines.push("");
  lines.push(doc.signature);
  return lines.join("\n");
}

function getDocsMap(): Map<string, HelperDoc> {
  if (cache) return cache;
  cache = new Map();
  const source = readSelf();
  if (!source) return cache;

  const comments: any[] = [];
  let ast: any;
  try {
    ast = parse(source, {
      ecmaVersion: "latest",
      sourceType: "module",
      onComment: comments,
      locations: true,
    });
  } catch {
    return cache;
  }

  const commentsByEndLine = new Map<number, any>();
  for (const c of comments) {
    if (c.type === "Block") {
      commentsByEndLine.set(c.loc.end.line, c);
    }
  }

  walkFunctions(ast, (node: any) => {
    const name = extractFunctionName(node);
    if (!name) return;

    const startLine = node.loc.start.line;
    const jsDoc = commentsByEndLine.get(startLine - 1);
    const parsed = jsDoc ? parseJSDoc(jsDoc.value) : null;

    const params = extractParams(node, parsed);
    const isAsync = node.async === true;
    const paramSig = params
      .map((p) => {
        const rest = p.rest ? "..." : "";
        const opt = p.optional ? "?" : "";
        return `${rest}${p.name}${opt}`;
      })
      .join(", ");
    const retStr = parsed?.returns || (isAsync ? "Promise<...>" : null);
    const signature = `${name}(${paramSig})${retStr ? ` → ${retStr}` : ""}`;

    cache!.set(name, {
      name,
      signature,
      description: parsed?.description || null,
      params,
      returns: retStr,
      async: isAsync,
    });
  });

  walkAliases(ast, (name: string, target: string) => {
    const existing = cache!.get(target);
    if (existing && !cache!.has(name)) {
      cache!.set(name, { ...existing, name });
    }
  });

  return cache;
}

function helpLegacyNames(
  docs: Map<string, HelperDoc>,
  names: string[],
): HelperDoc | HelperDoc[] | string {
  const resolved = names
    .map((name) => docs.get(name))
    .filter(Boolean) as HelperDoc[];
  if (resolved.length !== names.length) {
    const missing = names.find((name) => !docs.has(name));
    return `Unknown legacy helper: ${missing}`;
  }
  return resolved.length === 1 ? resolved[0] : resolved;
}

function findPublicEntry(name: string): PublicApiEntry | undefined {
  const normalized = name
    .replace(/^task\./, "TaskSpace.")
    .replace(/^page\./, "Page.");
  return publicApiEntry(normalized);
}

function publicEntryToHelpDoc(entry: PublicApiEntry): HelperDoc {
  const options = entry.options
    ? Object.entries(entry.options)
        .map(([name, specification]) => {
          const values = specification.values
            ? ` (${specification.values.join(" | ")})`
            : "";
          return `${name}${values}: ${specification.description}`;
        })
        .join(" ")
    : "";
  return {
    name: entry.name,
    signature: entry.signature,
    description: options
      ? `${entry.summary} Options: ${options}`
      : entry.summary,
    params: [],
    returns: null,
    async: entry.signature.startsWith("await "),
    public: true,
  };
}

function readSelf(): string | null {
  try {
    const selfPath = fileURLToPath(import.meta.url);
    return readFileSync(selfPath, "utf-8");
  } catch {
    return null;
  }
}

function walkFunctions(node: any, visitor: (node: any) => void) {
  if (!node || typeof node !== "object") return;
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression"
  ) {
    visitor(node);
  }
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "loc" || key === "start" || key === "end")
      continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item.type === "string") walkFunctions(item, visitor);
      }
    } else if (child && typeof child.type === "string") {
      walkFunctions(child, visitor);
    }
  }
}

function walkAliases(
  node: any,
  visitor: (name: string, target: string) => void,
) {
  if (!node || typeof node !== "object") return;
  if (node.type === "VariableDeclaration") {
    for (const decl of node.declarations || []) {
      if (decl.id?.type === "Identifier" && decl.init?.type === "Identifier") {
        visitor(decl.id.name, decl.init.name);
      }
    }
  }
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "loc" || key === "start" || key === "end")
      continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item.type === "string") walkAliases(item, visitor);
      }
    } else if (child && typeof child.type === "string") {
      walkAliases(child, visitor);
    }
  }
}

function extractFunctionName(node: any): string | null {
  if (node.id?.name) return node.id.name;
  return null;
}

function extractParams(node: any, jsdoc: ParsedJSDoc | null): ParamInfo[] {
  return (node.params || []).map((p: any) => {
    const info = resolveParam(p);
    const jsdocParam = jsdoc?.params.find((jp) => jp.name === info.name);
    return {
      ...info,
      type: jsdocParam?.type || null,
      description: jsdocParam?.description || null,
    };
  });
}

type ParsedJSDoc = {
  description: string | null;
  params: Array<{
    name: string;
    type: string | null;
    description: string | null;
  }>;
  returns: string | null;
};

function parseJSDoc(raw: string): ParsedJSDoc {
  const lines = raw.split("\n").map((l) => l.replace(/^\s*\*\s?/, "").trim());
  const descLines: string[] = [];
  const params: ParsedJSDoc["params"] = [];
  let returns: string | null = null;

  for (const line of lines) {
    const paramMatch = line.match(
      /^@param\s+(?:\{([^}]*)\}\s+)?(\[?\w+\]?)(?:(?:\s+[-–—]\s*|\s+)(.+))?\s*$/,
    );
    if (paramMatch) {
      const name = paramMatch[2].replace(/^\[|\]$/g, "");
      params.push({
        name,
        type: paramMatch[1] || null,
        description: paramMatch[3] || null,
      });
      continue;
    }
    const returnsMatch = line.match(/^@returns?\s+(?:\{([^}]*)\}\s*)?(.*)/);
    if (returnsMatch) {
      returns = returnsMatch[1] || returnsMatch[2] || null;
      continue;
    }
    if (line.startsWith("@")) continue;
    if (line) descLines.push(line);
  }

  return {
    description: descLines.join(" ").trim() || null,
    params,
    returns,
  };
}

function resolveParam(node: any): {
  name: string;
  optional: boolean;
  rest: boolean;
  default: string | null;
} {
  if (node.type === "RestElement") {
    const inner = resolveParam(node.argument);
    return { ...inner, rest: true, optional: true };
  }
  if (node.type === "AssignmentPattern") {
    const inner = resolveParam(node.left);
    const defStr = nodeToString(node.right);
    return { ...inner, optional: true, default: defStr };
  }
  if (node.type === "Identifier") {
    return { name: node.name, optional: false, rest: false, default: null };
  }
  if (node.type === "ObjectPattern") {
    const props = (node.properties || [])
      .map((p: any) => p.key?.name || "?")
      .join(", ");
    return { name: `{${props}}`, optional: false, rest: false, default: null };
  }
  if (node.type === "ArrayPattern") {
    return { name: "[...]", optional: false, rest: false, default: null };
  }
  return { name: "?", optional: false, rest: false, default: null };
}

function nodeToString(node: any): string {
  if (!node) return "?";
  if (node.type === "Literal") return JSON.stringify(node.value);
  if (node.type === "ObjectExpression") return "{}";
  if (node.type === "ArrayExpression") return "[]";
  if (node.type === "Identifier") return node.name;
  return "...";
}
