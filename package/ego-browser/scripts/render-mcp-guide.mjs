import { unwrapProse } from "./render-guide.mjs";

// Compile the versioned CLI sections and the MCP-specific passages once, in
// the SDK build. An SDK never reads a user's installed Skill at runtime.
function sections(source) {
  const parts = unwrapProse(source).split(/^#{1,3} (.+)$/m);
  const entries = new Map();
  for (let i = 1; i < parts.length; i += 2) {
    const title = parts[i].trim();
    if (entries.has(title))
      throw new Error(`Duplicate guide section: ${title}`);
    entries.set(title, parts[i + 1].trim());
  }
  return (title) => {
    const section = entries.get(title);
    if (!section) throw new Error(`Missing guide section: ${title}`);
    return section;
  };
}

// Refuse a stale excerpt when its source no longer matches.
function edit(text, from, to) {
  const result = text.replace(from, to);
  if (result === text) throw new Error(`Missing MCP guide passage: ${from}`);
  return result.trim();
}

// Select by API or section link, not the wording around it. A missing or
// ambiguous anchor must fail the build instead of copying a nearby CLI rule.
function excerpt(text, anchor, separator = "\n\n") {
  const matches = text
    .split(separator)
    .filter((block) => block.includes(anchor));
  if (matches.length !== 1)
    throw new Error(
      `Expected one guide passage for ${anchor}, found ${matches.length}`,
    );
  const [body] = matches;
  const start = text.indexOf(body);
  return {
    body,
    before: text.slice(0, start).trimEnd(),
    from: text.slice(start),
  };
}

const join = (...parts) => parts.join("\n\n");

export function renderMcpGuide(guide, supplements, quickStart, clearing) {
  const cli = sections(guide.replace(/^\[ego-browser:skill\].*$/gm, ""));
  const mcp = sections(supplements);
  const pointer = cli("Screenshots, mouse, and keyboard");
  const dialogs = excerpt(cli("Popups and dialogs"), "`receipt.dialog`");
  const events = mcp("events");
  const waiting = edit(
    cli("Waiting for the result"),
    '"An action did not produce the expected result"',
    '`help("recovery")`',
  );
  // Share individual paragraphs between first use and named method help.
  const navigation = excerpt(waiting, "`goto()`").body;
  const condition = excerpt(waiting, "`waitForTimeout()`").body;
  const scroll = excerpt(waiting, "`dragAndDrop()`").body;
  const selectors = cli("Choosing elements from a snapshot");
  const retry = cli("An action did not produce the expected result");
  // The Page limit and the CDP cross-reference share paragraphs with
  // CLI-only or common instructions. Select their individual sentences.
  const sentence = /(?<=\.)\s+/;
  const pages = excerpt(
    cli("Using several Pages"),
    "`await page.close()`",
    sentence,
  ).from;
  const cdp = edit(
    excerpt(cli("Using CDP"), '"CDP parameters and console events"', sentence)
      .before,
    '"Browser permission requests"',
    '`help("permissions")`',
  );
  // Opt in to shared rules only. A CLI-only rule can move without becoming
  // part of the persistent session's quick start.
  const rule = (anchor) => excerpt(cli("Rules"), anchor, "\n").body;
  const rules = [
    edit(rule("`locator()`"), "listed in this guide", "listed by `help()`"),
    edit(
      rule('"When the user must act"'),
      'hand off control (see "When the user must act")',
      'explain what to do before handing off control (see `help("handoff")`)',
    ),
    rule("`(user)`"),
  ].join("\n");
  const passages = {
    rules,
    scope: excerpt(selectors, "`page.snapshot()`").body,
    scroll,
    navigation,
    condition,
    retry,
    events,
  };
  const firstUse = unwrapProse(quickStart.trim()).replace(
    /{{(\w+)}}/g,
    (_, key) => {
      if (!Object.hasOwn(passages, key))
        throw new Error(`Unknown js_repl passage: ${key}`);
      return passages[key];
    },
  );
  const mouse = join(mcp("mouse"), excerpt(pointer, "page.mouse.click(").from);
  const permission = join(
    "Example for an approved geolocation denial on this origin:",
    excerpt(cli("Browser permission requests"), '"Browser.setPermission"').body,
  );
  const upload = edit(
    cli("Uploading files"),
    /"\/absolute\/path\/report\.pdf"/g,
    "report",
  );
  const shared = {
    createTaskSpace: mcp("createTaskSpace"),
    profiles: mcp("profiles"),
    selectors: join(selectors, cli("Selectors and page scope")),
    waiting: join(waiting, mcp("budget")),
    "Page.goto": navigation,
    "Page.waitForURL": condition,
    "Page.waitForSelector": condition,
    "Page.waitForTimeout": condition,
    "Page.waitForFunction": excerpt(waiting, "page.waitForFunction(").body,
    "Page.hover": scroll,
    "Page.fill": scroll,
    "Page.dragAndDrop": scroll,
    "Page.selectOption": excerpt(waiting, "page.selectOption(").body,
    mouse,
    keyboard: mcp("keyboard"),
    "Page.click": mcp("Page.click"),
    "Page.screenshot": mcp("Page.screenshot"),
    pages: join(
      mcp("pages"),
      pages,
      cli("Easily confused APIs and options"),
      excerpt(cli("The last line of script output"), "`(user)`").body,
    ),
    handoff: join(mcp("handoff"), mcp("check handback")),
    "TaskSpace.finish": join(
      mcp("TaskSpace.finish"),
      excerpt(cli("Finishing when done"), "`finish({ keep: [] })`").body,
    ),
    popups: join(events, dialogs.before),
    dialogs: dialogs.from,
    upload: join(
      mcp("upload"),
      edit(
        upload,
        "handle it with the dialog methods above",
        'see `help("dialogs")` before continuing',
      ),
    ),
    download: join(
      events,
      edit(cli("Downloading files"), "timeout: 30_000", "timeout: 15_000"),
      mcp("download"),
      mcp("saved response"),
    ),
    evaluate: cli("JavaScript in the page"),
    network: join(
      cli("Network requests"),
      mcp("saved response"),
      'See `help("download")` for file transfers.',
    ),
    cdp: join(cdp, mcp("cdp"), cli("CDP parameters and console events")),
    permissions: join(mcp("permissions"), permission),
    recovery: join(
      mcp("recovery"),
      mcp("check handback"),
      "If the task is still active and a completed action did not have the expected result, check the page.",
      retry,
    ),
    "clearing-state": join(
      edit(
        excerpt(clearing, "## Profile-wide clears need user approval").before,
        "Read this file before clearing any cookie, cache, or storage. ",
        "",
      ),
      mcp("clearing-state"),
    ),
  };
  for (const [name, body] of Object.entries(shared)) {
    // CLI samples run in a fresh scope. Keep their top-level bindings reusable
    // when the same example is run again in a persistent session.
    shared[name] = body.replace(/^const (?=[\w{])/gm, "var ");
    if (
      /\b(?!createTaskSpace\(|useTaskSpace\(\))\w*TaskSpaces?\(|\btaskSpace\(|\bwaitForControl\(|\begoRepl\b|\btask\.open\(|ego-browser (nodejs|skill)|references\/|last line of output/.test(
        body,
      )
    ) {
      throw new Error(`CLI-only instructions in MCP help for ${name}`);
    }
  }
  return { guide: firstUse, topics: shared };
}
