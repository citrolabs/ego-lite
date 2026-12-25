import { MCP_TASK_HELP } from "./mcp-api.js";
import { mcpTopics } from "./mcp-topics.js";
import {
  PUBLIC_API_SCHEMA,
  isMcpGlobal,
  publicApiEntry,
  type PublicApiEntry,
} from "./public-api-schema.js";

function available({ name, deprecated, mcp }: PublicApiEntry): boolean {
  return (
    !deprecated &&
    mcp !== "hidden" &&
    (isMcpGlobal(name) || /^(Page|TaskSpace|Download|FileChooser)\./.test(name))
  );
}

function groupFor(name: string): string {
  if (name === "profiles") return "Profiles";
  if (name === "createTaskSpace" || name.startsWith("TaskSpace."))
    return "TaskSpace";
  if (name === "uploadPath" || name === "downloadPath") return "Files";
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
  "createTaskSpace",
  "uploadPath",
  "downloadPath",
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
  if (!scope) groups.set("TaskSpace", []);
  for (const entry of PUBLIC_API_SCHEMA) {
    if (!available(entry) || entry.mcp === "recovery") continue;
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
    groups.set("Upload", [
      "absolute path or files.import → uploadPath(name)",
      'help("upload")',
    ]);
    groups.set("Download", [
      "absolute path or downloadPath(name) → files.read",
      'help("download")',
    ]);
  } else {
    const topics = Object.keys(mcpTopics).filter(
      (name) => !name.includes(".") && !publicApiEntry(name),
    );
    groups.set("Topics", topics);
    groups.set("Try", ['help("createTaskSpace")', 'help("page.click")']);
  }
  return Array.from(
    groups,
    ([title, items]) => title.padEnd(13) + items.join(" · "),
  ).join("\n");
}

function detail(name: string): string | undefined {
  if (Object.hasOwn(mcpTopics, name)) return mcpTopics[name];
  if (name.startsWith("Download.")) {
    return 'Start waiting before the triggering action. Call await download.saveAs(path) before the round ends. Use a new authorized absolute path or downloadPath("report.pdf"). Only after FILE_ALREADY_EXISTS with saved=false can you reuse the same Download with another name in this round. Temporary downloads expire at round end. See help("download").';
  }
  if (name.startsWith("FileChooser.") || name === "Page.waitForFileChooser") {
    return 'Start waiting before the click that creates the input. Select an authorized absolute path on the browser device or uploadPath(name) after files.import. Selection may upload immediately. See help("upload").';
  }
  if (name.startsWith("Page.mouse."))
    return 'Use CSS pixels. See help("mouse").';
  if (name.startsWith("Page.keyboard.")) return 'See help("keyboard").';
  switch (name) {
    case "useTaskSpace":
      return 'After a reset or lost binding, verify the original task is active and under your control. Run console.log(await (await useTaskSpace()).tabs()). See help("recovery").';
    case "uploadPath":
      return 'Use the filename returned by files.import without adding directories, e.g. uploadPath("report.pdf"). Never write to the upload directory. See help("upload").';
    case "downloadPath":
      return 'Use a single filename without directories, e.g. downloadPath("report.pdf"). Save the file before the round ends. Choose an unused name. Use the resulting file reference with files.read. See help("download").';
    case "Page.snapshot":
      return 'Use console.log(await page.snapshot()). Refresh refs after the page changes. See help("selectors").';
    case "Page.waitForEvent":
      return 'Start waiting before the click. Save downloads before this round ends. See help("popups") or help("download").';
    case "Page.setInputFiles":
      return 'Verify user approval for this site before selecting files. Use a browser-readable absolute path or uploadPath(name) after files.import. See help("upload").';
    case "TaskSpace.handOff":
      return mcpTopics.handoff;
    case "TaskSpace.userPage":
      return 'This can be undefined. After control returns, check await task.tabs() for the active Page. See help("handoff").';
    case "TaskSpace.page":
    case "TaskSpace.pages":
    case "TaskSpace.tabs":
      return 'See help("pages").';
    case "TaskSpace.newPage":
      return 'Use var page = await task.newPage() and then await page.goto(url). Reuse that Page for later navigation. See help("pages").';
    case "Page.openedBy":
    case "Page.close":
      return 'Treat Pages marked (user) or with unknown ownership as user Pages. Close them only when the user explicitly asks. See help("pages").';
    case "Page.acceptDialog":
    case "Page.dismissDialog":
      return 'See help("dialogs").';
    case "Page.evaluate":
      return 'See help("evaluate").';
    case "Page.fetch":
      return 'Use await page.fetch(url, { saveAs: downloadPath("report.pdf") }). The result has savedPath instead of body. Read a managed version with files.read. Do not fetch it again. A failed save does not undo the request. See help("network").';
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
  if (key === "TaskSpace.waitForControl") {
    return 'This method is unavailable. MCP waits for control to return. See help("handoff").';
  }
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
