import { isMcpGlobal, MCP_TASK_HELP } from "./mcp-api.js";
import { mcpTopics } from "./mcp-topics.js";
import {
  PUBLIC_API_SCHEMA,
  publicApiEntry,
  type PublicApiEntry,
} from "./public-api-schema.js";

function available({ name, deprecated }: PublicApiEntry): boolean {
  return (
    !deprecated &&
    (isMcpGlobal(name) || /^(Page|TaskSpace|Download|FileChooser)\./.test(name))
  );
}

function groupFor(name: string): string {
  if (name === "profiles") return "Profiles";
  if (name.startsWith("TaskSpace.")) return "TaskSpace";
  if (
    /^(Download\.|FileChooser\.|Page\.(setInputFiles|waitForFileChooser))/.test(
      name,
    )
  )
    return "Files";
  if (name.startsWith("Page.mouse.")) return "Mouse";
  if (name.startsWith("Page.keyboard.")) return "Keyboard";
  if (name.includes("Plugin") || name === "plugins") return "Plugins";
  if (/^Page\.(goto|reload|close|waitFor)/.test(name)) return "Navigate";
  if (
    /^Page\.(click|dblclick|hover|dragAndDrop|fill|selectOption|focus|press)/.test(
      name,
    )
  )
    return "Act";
  if (/^Page\.(cdp|evaluate|fetch|events)/.test(name)) return "Page code";
  if (/^Page\.(acceptDialog|dismissDialog)/.test(name)) return "Dialogs";
  return "Observe";
}

const frequent = new Set([
  "profiles",
  "TaskSpace.page",
  "TaskSpace.tabs",
  "TaskSpace.newPage",
  "TaskSpace.handOff",
  "TaskSpace.finish",
  "Page.goto",
  "Page.snapshot",
  "Page.screenshot",
  "Page.click",
  "Page.fill",
  "Page.waitForSelector",
  "Page.setInputFiles",
]);

function indexItem(entry: PublicApiEntry): string {
  // Drop optional argument lists in the quick index. Keep required options
  // like { keep } and show every option on a named query.
  if (frequent.has(entry.name)) {
    return entry.signature.replace(/(?:, )?\{ [\w?, ]+\? \}/, "");
  }
  return entry.signature.replace(/^await /, "").split("(")[0];
}

function index(scope?: "Page" | "Files"): string {
  const groups = new Map<string, string[]>();
  if (!scope)
    groups.set("TaskSpace", ["await egoRepl.task()", "await task.open(url)"]);
  for (const entry of PUBLIC_API_SCHEMA) {
    if (!available(entry)) continue;
    const group = groupFor(entry.name);
    if (scope === "Page" && !entry.name.startsWith("Page.")) continue;
    if (scope === "Files" && group !== "Files") continue;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(indexItem(entry));
  }
  if (scope === "Page") {
    groups.set("Try", [
      'help("pages")',
      'help("page.click")',
      'help("selectors")',
    ]);
  } else if (scope === "Files") {
    groups.set("Upload", ["file_upload → egoRepl.uploadDir", 'help("upload")']);
    groups.set("Download", [
      "egoRepl.downloadDir → file_download",
      'help("download")',
    ]);
  } else {
    const topics = Object.keys(mcpTopics).filter(
      (name) => !name.includes(".") && !publicApiEntry(name),
    );
    groups.set("Topics", topics);
    groups.set("Try", ['help("egoRepl")', 'help("page.click")']);
  }
  return Array.from(
    groups,
    ([title, items]) => title.padEnd(13) + items.join(" · "),
  ).join("\n");
}

function detail(name: string): string | undefined {
  if (Object.hasOwn(mcpTopics, name)) return mcpTopics[name];
  if (name.startsWith("Download.")) {
    return 'Start waiting before the triggering action. To keep a download, call await download.saveAs(egoRepl.downloadDir + "/report.pdf") before the round ends. Temporary downloads expire at round end. See help("download").';
  }
  if (name.startsWith("FileChooser.") || name === "Page.waitForFileChooser") {
    return 'Start waiting before the click that creates the input. Use the uploaded file in the same session. See help("upload").';
  }
  if (name.startsWith("Page.mouse."))
    return 'Use CSS pixels. See help("mouse").';
  if (name.startsWith("Page.keyboard.")) return 'See help("keyboard").';
  switch (name) {
    case "Page.snapshot":
      return 'Use console.log(await page.snapshot()). Refresh refs after the page changes. See help("selectors").';
    case "Page.waitForEvent":
      return 'Start waiting before the click. Save downloads before this round ends. See help("popups") or help("download").';
    case "Page.setInputFiles":
      return 'Use the uploaded file in egoRepl.uploadDir. See help("upload").';
    case "TaskSpace.handOff":
      return mcpTopics.handoff;
    case "TaskSpace.waitForControl":
      return 'Wait for the user to return control in the browser. A chat reply alone does not restore control. See help("handoff").';
    case "TaskSpace.userPage":
      return 'This can be undefined. After control returns, check await task.tabs() for the active Page. See help("handoff").';
    case "TaskSpace.page":
    case "TaskSpace.pages":
    case "TaskSpace.tabs":
    case "TaskSpace.newPage":
      return 'See help("pages").';
    case "Page.openedBy":
    case "Page.close":
      return 'Treat Pages marked (user) or with unknown ownership as user Pages. Close them only when the user explicitly asks. See help("pages").';
    case "Page.acceptDialog":
    case "Page.dismissDialog":
      return 'See help("dialogs").';
    case "Page.evaluate":
      return 'See help("evaluate").';
    case "Page.fetch":
      return 'With saveAs, the result has savedPath instead of body. Read saved text with the file_download tool using only session and file. Do not fetch it again. See help("network").';
    case "TaskSpace.cdp":
    case "Page.cdp":
      return 'See help("cdp"). Before clearing browser data, read help("clearing-state"). For permission requests see help("permissions").';
  }
}

function describe(entry: PublicApiEntry): string {
  const lines = [entry.name, entry.summary, entry.signature];
  for (const [key, option] of Object.entries(entry.options ?? {})) {
    const choices = option.values ? ` (${option.values.join(" | ")})` : "";
    lines.push(`${key} · ${option.kind}${choices} · ${option.description}`);
  }
  const extra = detail(entry.name);
  if (extra) lines.push("", extra);
  return lines.join("\n");
}

function lookup(helpers: Record<string, unknown>, query: string): string {
  if (typeof query !== "string") return "Pass a name from help() as a string.";
  const name = query.trim();
  const key = name
    .replace(/^task\./, "TaskSpace.")
    .replace(/^page\./, "Page.")
    .replace(/^download\./, "Download.")
    .replace(/^(fileChooser|chooser)\./, "FileChooser.");
  const entry = publicApiEntry(key);
  if (entry) return available(entry) ? describe(entry) : MCP_TASK_HELP;
  if (Object.hasOwn(mcpTopics, key)) return mcpTopics[key];
  if (name === "legacy" || Object.hasOwn(helpers, name)) return MCP_TASK_HELP;
  if (/^page$/i.test(name)) return index("Page");
  if (/^files?$/i.test(name)) return index("Files");
  return 'Unknown method or topic. See help() for available names or try help("page.click") for one method.';
}

export function mcpHelp(
  helpers: Record<string, unknown>,
  names: string[],
): string {
  if (names.length === 0) return index();
  // A legacy prefix cannot switch resolvers. Keep valid names in mixed queries.
  return [...new Set(names.map((name) => lookup(helpers, name)))].join("\n\n");
}
