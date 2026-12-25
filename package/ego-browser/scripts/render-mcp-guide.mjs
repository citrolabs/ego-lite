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

const join = (...parts) => parts.join("\n\n");

export function renderMcpGuide(guide, supplements, clearing) {
  const cli = sections(guide.replace(/^\[ego-browser:skill\].*$/gm, ""));
  const mcp = sections(supplements);
  const prompts = cli("When the user must act");
  const pointer = cli("Screenshots, mouse, and keyboard");
  const dialogs = cli("Popups and dialogs");
  const wait = cli("Popups and files");
  const waiting = edit(
    cli("Waiting for the result"),
    '"An action did not produce the expected result"',
    '`help("recovery")`',
  );
  // Named method help uses only its own cautions from the shared topic.
  const paragraphs = waiting.split("\n\n");
  function caution(start) {
    const line = paragraphs.find((section) => section.startsWith(start));
    if (!line) throw new Error(`Missing waiting guidance: ${start}`);
    return line;
  }
  const navigation = caution("`goto()`");
  const condition = caution("Do not use `waitForTimeout()`");
  const scroll = caution("`click()`, `fill()`");
  const task = mcp("egoRepl.task");
  const uploadDir = mcp("egoRepl.uploadDir");
  const downloadDir = mcp("egoRepl.downloadDir");
  const pages = edit(
    cli("Using several Pages"),
    "The last line of output lists the open Pages. ",
    "",
  );
  const concepts = edit(cli("Core concepts"), /- \*\*Round\*\*:[\s\S]*/, "");
  const rules = edit(cli("Rules"), /- \*\*Every time a goal[\s\S]*/, "")
    .replace('"When the user must act"', '`help("handoff")`')
    .replace(" Use more than one only when the user explicitly asks.", "");
  const later = edit(
    cli("Later rounds"),
    /^[\s\S]*?(?=In each round, act)/,
    "",
  ).replace('"Finishing when done"', '`help("task.finish")`');
  const mouse = join(
    mcp("mouse"),
    edit(pointer, /^[\s\S]*?(?=```js\nawait page\.mouse\.click)/, ""),
  );
  const handoff = edit(
    edit(prompts, /After the user confirms[\s\S]*/, ""),
    /Set site permissions[\s\S]*?shows\./,
    'For site permissions, first read `help("permissions")`. The user handles visible permission prompts and device choosers.',
  );
  const permission = edit(
    cli("Browser permission requests"),
    /^[\s\S]*?(?=```js)/,
    "Example for an approved geolocation denial on this origin:\n\n",
  );
  const cdp = edit(
    cli("Using CDP"),
    /For parameters and debugging notes,[\s\S]*/,
    "",
  ).replace('"Browser permission requests"', '`help("permissions")`');
  const shared = {
    "egoRepl.task": task,
    "TaskSpace.open": mcp("TaskSpace.open"),
    "egoRepl.uploadDir": uploadDir,
    "egoRepl.downloadDir": downloadDir,
    egoRepl: join(task, uploadDir, downloadDir),
    profiles: mcp("profiles"),
    workflow: join(concepts, rules, later, mcp("workflow")),
    selectors: join(
      cli("Choosing elements from a snapshot"),
      cli("Selectors and page scope"),
    ),
    waiting: join(waiting, mcp("budget")),
    "Page.goto": navigation,
    "Page.waitForURL": condition,
    "Page.waitForSelector": condition,
    "Page.waitForTimeout": condition,
    "Page.waitForFunction": caution("`waitForFunction()` takes"),
    "Page.hover": scroll,
    "Page.fill": scroll,
    "Page.dragAndDrop": scroll,
    "Page.selectOption": caution("Select a dropdown"),
    mouse,
    keyboard: mcp("keyboard"),
    "Page.click": mcp("Page.click"),
    "Page.screenshot": mcp("Page.screenshot"),
    pages: join(
      pages,
      cli("Easily confused APIs and options"),
      edit(
        cli("The last line of script output"),
        /^[\s\S]*?(?=`\(user\)` marks)/,
        "",
      ),
    ),
    handoff: join(handoff, mcp("handoff")),
    "TaskSpace.finish": join(
      mcp("TaskSpace.finish"),
      edit(
        cli("Finishing when done"),
        /^[\s\S]*?(?=When the space still holds)/,
        "",
      ),
    ),
    popups: join(
      wait,
      edit(dialogs, /Synchronous JavaScript dialogs[\s\S]*/, ""),
    ),
    dialogs: edit(dialogs, /^[\s\S]*?(?=Synchronous JavaScript dialogs)/, ""),
    upload: join(
      mcp("upload"),
      edit(
        cli("Uploading files"),
        /"\/absolute\/path\/report.pdf"/g,
        "report",
      ).replace(
        "handle it with the dialog methods above",
        'see `help("dialogs")` before continuing',
      ),
    ),
    download: join(
      wait,
      edit(
        edit(cli("Downloading files"), "timeout: 30_000", "timeout: 15_000"),
        '"/absolute/path/report.pdf"',
        'egoRepl.downloadDir + "/report.pdf"',
      ),
      mcp("download"),
      mcp("saved response"),
    ),
    evaluate: cli("JavaScript in the page"),
    network: join(
      edit(
        cli("Network requests"),
        '"/absolute/path/image.png"',
        'egoRepl.downloadDir + "/image.png"',
      ),
      mcp("saved response"),
    ),
    cdp: join(cdp, mcp("cdp"), cli("CDP parameters and console events")),
    permissions: join(mcp("permissions"), permission),
    recovery: join(
      mcp("recovery"),
      "If the task is still active and a completed action did not have the expected result, check the page.",
      cli("An action did not produce the expected result"),
    ),
    "clearing-state": join(
      edit(
        clearing,
        /## Profile-wide clears need user approval[\s\S]*/,
        "",
      ).replace(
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
      /\b\w*TaskSpaces?\(|\btaskSpace\(|ego-browser (nodejs|skill)|references\/|\/absolute\/path\/|last line of output/.test(
        body,
      )
    ) {
      throw new Error(`CLI-only instructions in MCP help for ${name}`);
    }
  }
  return shared;
}
