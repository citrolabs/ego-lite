import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderMcpGuide } from "../scripts/render-mcp-guide.mjs";
import { renderGuide } from "../scripts/render-guide.mjs";
import { mcpTopics } from "../dist/src/mcp-topics.js";

import { helperContext } from "../dist/src/helpers.js";
import { setMcpMode } from "../dist/src/mcp-context.js";
import {
  PUBLIC_API_SCHEMA,
  isMcpGlobal,
  validatePublicApiOptions,
} from "../dist/src/public-api-schema.js";

const guide = await readFile(
  new URL("../dist/quick-start.md", import.meta.url),
  "utf8",
);

test("MCP excerpts follow shared API examples when the CLI wording changes", async () => {
  const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
  const cli = renderGuide(await read("../skill-body/SKILL.md"));
  const sources = await Promise.all([
    read("../skill-body/mcp.md"),
    read("../skill-body/js-repl.md"),
    read("../../../skills/ego-browser/references/clearing-state.md"),
  ]);
  const render = (body) => renderMcpGuide(body, ...sources);
  assert.deepEqual(render(cli), { guide: guide.trimEnd(), topics: mcpTopics });
  const changed = render(
    cli
      .replace("Do not use `waitForTimeout()`", "Avoid `waitForTimeout()`")
      .replace("Synchronous JavaScript dialogs", "Browser dialogs")
      .replace("Keep at most five Pages", "Keep up to five Pages")
      .replace("When the space still holds", "If the space still holds")
      .replace("Select a dropdown", "Choose a dropdown")
      .replace("One goal, one space.", "CLI-specific rule."),
  );
  assert.match(changed.guide, /Avoid `waitForTimeout\(\)`/);
  assert.doesNotMatch(changed.guide, /CLI-specific rule/);
  assert.match(
    changed.topics["Page.waitForTimeout"],
    /Avoid `waitForTimeout\(\)`/,
  );
  assert.match(changed.topics["Page.selectOption"], /Choose a dropdown/);
  assert.match(changed.topics["TaskSpace.finish"], /If the space still holds/);
  assert.match(changed.topics.pages, /Keep up to five Pages/);
  assert.match(changed.topics.dialogs, /^Browser dialogs/);
  assert.doesNotMatch(changed.topics.popups, /Browser dialogs/);
  for (const replacement of [
    "missing",
    "`waitForTimeout()`\n\nAlso `waitForTimeout()`",
  ]) {
    assert.throws(
      () => render(cli.replace("`waitForTimeout()`", replacement)),
      /waitForTimeout/,
    );
  }
});

const hidden =
  /\b(?!createTaskSpace\(|useTaskSpace\(\))\w*TaskSpaces?\(|\b(?:taskSpace|waitForAgentControl|waitForControl|task\.open)\(|\begoRepl\b|ego-browser (?:nodejs|skill)|ego-browser:skill|references\/|\bheredoc\b|last line of output|\b(?:file_upload|file_download|code_poll|code_kill|run_id|device_list)\b/;
const unavailable = [
  "listTaskSpaces",
  "claimTaskSpace",
  "takeOverTaskSpace",
  "switchTaskSpace",
  "newTaskSpace",
  "taskSpace",
  "useOrCreateTaskSpace",
  "handOffTaskSpace",
  "completeTaskSpace",
  "waitForAgentControl",
];

function capture(t) {
  const lines = [];
  // The helper set is installed during preload, before mode selection.
  const { help } = helperContext({}, { printHelp: (text) => lines.push(text) });
  setMcpMode(true);
  t.after(() => setMcpMode(false));
  return (...names) => {
    assert.equal(help(...names), undefined);
    assert.equal(lines.length, 1);
    const result = lines.pop();
    assert.doesNotMatch(result, hidden);
    return result;
  };
}

test("MCP help prints one compact index and uses the active SDK schema for details", (t) => {
  const help = capture(t);
  const index = help();
  assert.ok(Buffer.byteLength(index) < 4096);
  assert.match(index, /^TaskSpace +await createTaskSpace\(name\)/);
  assert.match(index, /^TaskSpace .*await task\.newPage\(\)/m);
  assert.doesNotMatch(index, /useTaskSpace|waitForControl|nameOrId/);
  assert.match(help("task.waitForControl"), /MCP waits.*help\("handoff"\)/);
  for (const oldName of [
    "workflow",
    "egoRepl",
    "egoRepl.task",
    "task.open",
    "TaskSpace.open",
  ]) {
    assert.match(help(oldName), /Unknown method/);
  }
  assert.match(index, /^Profiles +await profiles\(\)/m);
  assert.match(
    index,
    /^Observe .*await page\.snapshot\(\).*await page\.screenshot\(\)/m,
  );
  assert.match(
    index,
    /^Act .*await page\.click\(selector\).*await page\.fill\(selector, value\)/m,
  );
  assert.match(
    index,
    /^Try +help\("createTaskSpace"\) · help\("page.click"\)$/m,
  );
  assert.doesNotMatch(
    index,
    /timeout\?|after a JS reset|js_repl_reset|@param|profile id/i,
  );
  for (const entry of PUBLIC_API_SCHEMA) {
    if (
      unavailable.includes(entry.name) ||
      entry.name === "TaskSpace.waitForControl"
    )
      continue;
    const item = help(entry.name);
    assert.ok(item.includes(entry.signature), entry.name);
    assert.equal(
      index.includes(entry.signature.replace(/^await /, "").split("(")[0]),
      entry.name !== "useTaskSpace",
      entry.name,
    );
    for (const [key, spec] of Object.entries(entry.options ?? {})) {
      assert.ok(
        item.includes(key) &&
          item.includes(spec.kind) &&
          item.includes(spec.description),
        key,
      );
    }
  }
  assert.equal(help("page.click"), help("Page.click"));
  assert.match(help("page.click"), /defaults to 3000[\s\S]*click\("@21"\)/);
  assert.match(
    help("profiles"),
    /await profiles\(\)[\s\S]+ambiguous[\s\S]+profileId/,
  );
  assert.match(
    help("createTaskSpace"),
    /profileId[\s\S]*await createTaskSpace\("Check orders", \{ profileId:[\s\S]*display only[\s\S]*suffix/,
  );
  assert.match(
    help("useTaskSpace"),
    /await useTaskSpace\(\)[\s\S]*under your control/,
  );
  assert.doesNotMatch(help("useTaskSpace"), /nameOrId|profileId/);
  assert.match(help("uploadPath"), /read-only[\s\S]*Never write/);
  assert.match(help("downloadPath"), /single filename[\s\S]*file reference/);
  assert.doesNotMatch(
    help("uploadPath", "downloadPath"),
    /await (?:upload|download)Path/,
  );
});

test("MCP globals in the help schema match the installed helpers", (t) => {
  const supported = [
    "profiles",
    "createTaskSpace",
    "useTaskSpace",
    "uploadPath",
    "downloadPath",
    "plugins",
    "installPlugin",
    "updatePlugin",
    "removePlugin",
    "runPluginMaintenance",
  ];
  const globals = PUBLIC_API_SCHEMA.map(({ name }) => name).filter(isMcpGlobal);
  assert.deepEqual(globals.sort(), supported.sort());
  capture(t);
  const helpers = helperContext();
  for (const name of supported)
    assert.equal(typeof helpers[name], "function", name);
  for (const name of [...unavailable, "Page.click", "constructor"]) {
    assert.equal(isMcpGlobal(name), false, name);
  }
});

test("MCP never delegates a named, mixed or legacy query to the CLI", (t) => {
  const help = capture(t);
  for (const name of [...unavailable, "click", "js", "legacy"]) {
    assert.match(help(name), /help\("createTaskSpace"\)/);
    assert.equal(help("legacy", name), help(name));
  }
  const mixed = help(
    "createTaskSpace",
    "legacy",
    "page.click",
    "claimTaskSpace",
  );
  assert.equal(mixed.match(/unavailable/g)?.length, 1);
  assert.match(mixed, /Page\.click/);
  assert.match(help("constructor"), /Unknown/);
});

test("MCP page and file indexes stay scoped, compact and composable", (t) => {
  const help = capture(t);
  const page = help("page");
  const file = help("file");
  assert.equal(help("  Page  "), page);
  assert.equal(help("files", " Files "), file);
  assert.equal(help("  pages\n"), help("pages"));
  assert.ok(Buffer.byteLength(page) < 1280);
  assert.ok(Buffer.byteLength(file) < 512);
  assert.match(page, /^Observe .*await page\.snapshot\(\)/m);
  assert.match(page, /^Navigate .*await page\.goto\(url\)/m);
  assert.match(page, /^Act .*await page\.click\(selector\)/m);
  assert.match(page, /^Try +help\("pages"\) · help\("page.click"\)/m);
  assert.doesNotMatch(page, /task\.|profiles|download\.saveAs/);
  assert.match(
    file,
    /^Files +.*download\.saveAs.*page\.setInputFiles.*fileChooser\.setFiles/m,
  );
  assert.match(
    file,
    /^Upload +absolute path or files\.import → uploadPath\(name\) · help\("upload"\)$/m,
  );
  assert.match(
    file,
    /^Download +absolute path or downloadPath\(name\) → files\.read · help\("download"\)$/m,
  );
  assert.doesNotMatch(file, /page\.click|page\.goto|profiles/);
  assert.equal(
    help(
      " page ",
      " file ",
      " legacy ",
      "files",
      " createTaskSpace ",
      "\tpage.goto",
    ),
    [
      page,
      file,
      help("legacy"),
      help("createTaskSpace"),
      help("page.goto"),
    ].join("\n\n"),
  );
  for (const [, name] of (page + file).matchAll(/help\("([^"]+)"\)/g))
    assert.doesNotMatch(
      help(name),
      /Unknown method|unavailable in this session/,
    );
  assert.match(
    help("unknown"),
    /Unknown method.*help\(\).*help\("page\.click"\)/,
  );
});

test("MCP topics describe session recovery, handoff and ordered interactions", (t) => {
  const help = capture(t);
  const topics = help()
    .split("\n")
    .filter((line) => line.startsWith("Topics"));
  assert.equal(topics.length, 1);
  assert.doesNotMatch(topics[0], /workflow/);
  const cases = {
    recovery:
      /unknown[\s\S]+useTaskSpace\(\)\)\.tabs\(\)[\s\S]+failed top-level[\s\S]+occupied/,
    selectors: /subtree[\s\S]*nth=N[\s\S]*iframe/,
    waiting: /undefined, \{ timeout: 5000 \}[\s\S]*selectOption/,
    mouse: /CSS pixels[\s\S]+mouse\.click[\s\S]+label/,
    keyboard: /ControlOrMeta[\s\S]+clipboard[\s\S]+verify one small edit/,
    pages:
      /first navigation[\s\S]+Reuse that Page[\s\S]+five Pages[\s\S]+task\.tabs\(\)[\s\S]+always truthy/,
    handoff:
      /tell the user[\s\S]*return control[\s\S]*last statement[\s\S]*task\.handOff\(\)[\s\S]*waiting_for_user[\s\S]*js_repl\(\{session:[\s\S]*stop browser actions[\s\S]*confirms control returned[\s\S]*task\.tabs\(\)/,
    popups: /waitForEvent[\s\S]*click\([\s\S]*receipt\.popups/,
    dialogs: /receipt\.dialog[\s\S]*page\.acceptDialog/,
    upload:
      /files\.import[\s\S]*returned `session` to `js_repl` when you run your first script[\s\S]*uploadPath\("report.pdf"\)[\s\S]*waitForFileChooser[\s\S]*click\([\s\S]*setFiles\(report\)/,
    download:
      /waitForEvent[\s\S]*click\([\s\S]*saveAs\("\/absolute\/path\/[\s\S]*deleted[\s\S]*downloadPath[\s\S]*files\.read/,
    evaluate: /JSON-serializable/,
    network: /Service Worker[\s\S]*downloadPath\(/,
    cdp: /page\.cdp[\s\S]*task\.cdp[\s\S]*snapshot[\s\S]*sessionId/,
    permissions:
      /do not assume[\s\S]*other sessions[\s\S]*explicit[\s\S]*Browser\.setPermission/i,
    "clearing-state":
      /whole profile[\s\S]*Storage\.clearDataForOrigin[\s\S]*explicit user approval/,
  };
  for (const [topic, match] of Object.entries(cases)) {
    assert.ok(topics[0].includes(topic), topic);
    assert.match(help(topic), match);
  }
  const permissions = help("permissions");
  assert.match(
    permissions,
    /Browser\.grantPermissions[\s\S]*Browser\.resetPermissions/,
  );
  assert.match(permissions, /whole context[\s\S]*task\.handOff/);
  assert.match(permissions, /await page\.cdp\("Browser\.setPermission"/);
  assert.doesNotMatch(permissions, /lasts only for the current round/);
  assert.doesNotMatch(help("handoff"), /Set site permissions in advance/);
  assert.match(
    help("task.finish"),
    /open task[\s\S]*new round[\s\S]*void \(await task\.finish[\s\S]*user's Pages/,
  );
  assert.match(
    help("page.waitForEvent"),
    /before the click.*before this round ends/,
  );
  assert.match(help("page.waitForFileChooser"), /before the click/);
  assert.match(help("download.saveAs"), /before the round ends/);
  assert.match(help("page.fill"), /scroll the target into view/);
  assert.doesNotMatch(help("page.fill"), /selectOption|waitForFunction/);
  assert.match(help("page.waitForFunction"), /undefined, \{ timeout: 5000 \}/);
  assert.match(help("page.selectOption"), /zero-based index/);
  assert.match(help("task.userPage"), /undefined.*task\.tabs/);
});

test("js_repl covers the first decision before any help call", (t) => {
  const help = capture(t);
  assert.doesNotMatch(guide, hidden);
  assert.doesNotMatch(
    guide,
    /workflow|{{|extensionPageBlocked|parallel tool failure/,
  );
  assert.match(guide, /created no session.*js_repl\(\{ code:/);
  assert.match(
    guide,
    /If a profile lookup, SDK `help\(\)` query or file import came first/,
  );
  assert.match(guide, /busy session declines new scripts/);
  assert.match(guide, /Calling `goto` again can discard work/);
  assert.match(guide, /Before sending, publishing.*updated page.*later call/);
  assert.match(guide, /Never repeat a submission whose outcome is unclear/);
  assert.match(guide, /current viewport.*full_page.*subtree/);
  assert.match(guide, /inspect the current tabs.*fresh snapshot/);
  assert.match(guide, /recover the original session.*js_repl\(\{session:/);
  assert.match(guide, /outcome_unknown.*final.*frozen/);
  assert.match(
    guide,
    /finish each open task in a separate call with its own `session`/,
  );
  // Every pointer in the static guide must resolve in the bundled SDK,
  // including the second name in a combined help query.
  for (const [, args] of guide.matchAll(/\bhelp\(([^)]*)\)/g)) {
    for (const name of JSON.parse(`[${args}]`)) {
      assert.doesNotMatch(
        help(name),
        /Unknown method|unavailable in this session/,
        name,
      );
    }
  }
  assert.equal(
    help("page.screenshot", "download"),
    [help("page.screenshot"), help("download")].join("\n\n"),
  );
});

test("MCP keeps the tabs of each workspace together and preserves both handles across profiles", (t) => {
  const help = capture(t);
  assert.doesNotMatch(
    guide,
    /One goal, one space|Omit `session` for a new goal/,
  );
  assert.match(
    guide,
    /Use one session per workspace.*all tabs.*second browser profile.*keep both handles/,
  );
  assert.match(
    guide,
    /profile lookup.*file import.*returned `session`.*first navigation[\s\S]*?var task = await createTaskSpace/,
  );
  assert.match(guide, /permissions of the local Node\.js process/);
  assert.match(guide, /Combine known actions.*wait.*one `js_repl` call/);
  assert.match(
    guide,
    /navigation fails.*check the original session.*bypass a pause/,
  );
  assert.match(guide, /`search` lists MCP operations.*help\("page"\)/);
  assert.match(
    help("createTaskSpace"),
    /all its tabs.*second workspace.*separate session/,
  );
  assert.match(
    help("profiles"),
    /lookup's session.*omit `session`.*both handles.*Verify the account/,
  );
  assert.match(
    help("download"),
    /shared absolute path.*flag: "wx".*files\.export.*source session.*files\.import.*source_path.*destination session.*uploadPath/,
  );
});

test("MCP reads pending results before checking a stopped task for handback", (t) => {
  const help = capture(t);
  for (const text of [
    guide,
    help("handoff"),
    help("task.handOff"),
    help("recovery"),
  ]) {
    assert.match(
      text,
      /js_repl\(\{session:"<returned session>"\}\).*unread result.*`stopped`.*user control.*check again with just the same `session`/,
    );
    assert.doesNotMatch(
      text,
      /Checking the session alone cannot|Then request a tab check/,
    );
  }
  assert.match(help("handoff"), /wait_timeout.*killed.*cannot restart it/);
  assert.match(
    help("recovery"),
    /output_expired=true.*summary.*original output is gone.*check the original task/,
  );
  assert.match(
    help("recovery"),
    /cursor.*only reads.*stopped[\s\S]*control_returned executed=false.*ran no user code.*verify the account/,
  );
});

test("js_repl describes local execution and protects Pages with unknown ownership", (t) => {
  const help = capture(t);
  assert.match(guide, /persistent Node\.js session with top-level await/);
  assert.match(
    guide,
    /Only the local browser.*devices\.list.*Do not switch devices/,
  );
  assert.doesNotMatch(guide, /device_id/);
  assert.match(
    guide,
    /This is not Playwright\.[\s\S]*do not assume `locator\(\)`/,
  );
  assert.match(
    guide,
    /unknown ownership as user Pages.*only when the user explicitly asks/,
  );
  assert.match(help("pages"), /\(user\)` marks a Page of unknown origin/);
  for (const method of ["page.close", "page.openedBy"]) {
    assert.match(
      help(method),
      /unknown ownership.*only when the user explicitly asks/,
    );
  }
  assert.match(help("createTaskSpace"), /display only/);
  assert.doesNotMatch(
    help("createTaskSpace"),
    /after a JS reset|js_repl_reset/i,
  );
  assert.match(
    help("recovery"),
    /outcome_unknown.*final.*frozen.*Do not wait again.*reset the session/,
  );
  assert.match(
    help("recovery"),
    /After `js_repl_reset`.*only if the original task still exists.*under your control/,
  );
  assert.match(
    help("handoff"),
    /stop browser actions.*browser prompt.*return control/,
  );
  assert.doesNotMatch(help("handoff"), /takeOverTaskSpace/);
  assert.match(
    help("task.handOff"),
    /wait_timeout[\s\S]*executed=false[\s\S]*fresh snapshot/,
  );
  assert.match(
    guide,
    /explain what to do before handing off control.*help\("handoff"\)/,
  );
});

test("MCP keyboard help shows only key input and clipboard guidance", (t) => {
  const help = capture(t);
  const keyboard = help("keyboard");
  assert.match(keyboard, /keyboard\.press\("ControlOrMeta\+A"\)/);
  assert.match(keyboard, /keyboard\.insertText\(/);
  assert.match(keyboard, /macOS and Windows.*restores the user's clipboard/);
  assert.match(keyboard, /keyboard\.paste\(\{ text: .*html:/);
  assert.doesNotMatch(keyboard, /mouse|pixels|coordinates|wheel|label/i);
  assert.match(help("mouse"), /mouse\.wheel[\s\S]*label/);
});

test("screenshot options and the helper return value switch only when MCP is active", (t) => {
  let output;
  const { help } = helperContext(
    {},
    {
      printHelp: (text) => {
        output = text;
      },
    },
  );
  const cli = help("page.screenshot");
  assert.equal(cli, output);
  assert.doesNotMatch(cli, /emit|MCP/);
  const shot = (emit) => validatePublicApiOptions("Page.screenshot", { emit });
  assert.throws(() => shot(false), /unknown option: emit/);
  const mcp = capture(t);
  assert.match(
    mcp("page.screenshot"),
    /emit\?[\s\S]*emit: false[\s\S]*scaled preview/,
  );
  shot(false);
  assert.throws(() => shot(0), /boolean/);
  setMcpMode(false);
  assert.equal(help("page.screenshot"), cli);
  assert.doesNotMatch(help(), /task\.open\(|uploadPath|downloadPath/);
  assert.match(help("useTaskSpace"), /await useTaskSpace\(nameOrId\)/);
  assert.match(help("task.waitForControl"), /await task\.waitForControl/);
  for (const name of ["uploadPath", "downloadPath"]) {
    assert.match(help(name), /Unknown helper/);
    assert.match(help("legacy", name), /Unknown legacy helper/);
  }
  assert.match(help("createTaskSpace"), /await createTaskSpace\(/);
});

test("bundled SDK applies the policy to handles cached during preload and to ego.helpers", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ego-help-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sdk = new URL("../dist/out/index.js", import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import assert from "node:assert/strict";
    let calls = 0;
    const blocked = () => {calls++; throw Error("unexpected native call");};
    globalThis.ego = {createTaskSpace:blocked, listTaskSpaces:blocked, createTab:blocked,
      useTaskSpace:blocked, claimTaskSpace:blocked, takeOverTaskSpace:blocked,
      listProfiles:() => ({profiles:[]})};
    const api = await import(${JSON.stringify(sdk)});
    const cached = globalThis.claimTaskSpace;
    const recover = globalThis.useTaskSpace;
    assert.equal(globalThis.uploadPath, undefined);
    assert.equal(globalThis.downloadPath, undefined);
    const log = [];
    const target = {ego:{}};
    api.installEgoSdk(target,{cliLog:line=>log.push(line)});
    assert.match(target.help("createTaskSpace"),/await createTaskSpace/);
    log.length=0;
    process.emit("ego:script-start",{id:1});
    __egoMcp.init({version:2,generation:"test",control_dir:${JSON.stringify(dir)}});
    const blockedCode = {error_code:"EGO_MCP_HELPER_UNAVAILABLE",message:/help\\("createTaskSpace"\\)/};
    for(const name of ${JSON.stringify(unavailable)}) {
      for(const source of [api,globalThis,ego.helpers,target.ego.helpers]){
        await assert.rejects(async()=>source[name]("secret"),blockedCode);
      }
    }
    for(const fn of [cached,globalThis.cdp,ego.helpers.click,globalThis.createTab]) {
      await assert.rejects(async()=>fn("secret"),blockedCode);
    }
    assert.throws(()=>egoBrowser.newTaskSpace,blockedCode);
    assert.equal(target.ego.helpers.help("legacy","page.click","createTaskSpace"),undefined);
    assert.equal(log.length,1);
    assert.match(log[0],/Page\\.click/);
    assert.match(log[0],/await createTaskSpace/);
    assert.doesNotMatch(log[0],/nameOrId|listTaskSpaces|claimTaskSpace|takeOverTaskSpace/);
    assert.equal(globalThis.egoRepl, undefined);
    for(const source of [globalThis,ego.helpers]){
      assert.equal(typeof source.uploadPath, "function");
      assert.equal(typeof source.downloadPath, "function");
    }
    for(const fn of [recover, api.useTaskSpace, globalThis.useTaskSpace, ego.helpers.useTaskSpace]) {
      await assert.rejects(()=>fn("another"), /takes no arguments/);
    }
    assert.deepEqual(await profiles(),[]);
    assert.equal(calls,0);
  `,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});

test("MCP transfer and popup samples can be repeated without redeclaring top-level names", (t) => {
  const help = capture(t);
  for (const topic of [
    "download",
    "upload",
    "popups",
    "createTaskSpace",
    "recovery",
  ]) {
    assert.doesNotMatch(help(topic), /^(?:const|let) /m);
  }
  assert.match(help("download"), /var downloadPromise[\s\S]*15_000/);
  assert.match(
    help("download"),
    /same `session` and the `file`[\s\S]*inline.*exported.*device_only/,
  );
  for (const topic of ["page.fetch", "download", "network"]) {
    assert.match(
      help(topic),
      /savedPath.*instead of .*body[\s\S]*files\.read[\s\S]*Do not fetch it again/,
    );
  }
  assert.match(help("waiting"), /cleanup[\s\S]*timeout_ms.*js_repl/);
  assert.match(
    help("upload"),
    /authorized.*selection.*absolute path[\s\S]*files\.import/i,
  );
  assert.match(
    help("download"),
    /FILE_ALREADY_EXISTS.*saved === false.*same Download/,
  );
  assert.match(
    help("network"),
    /\/absolute\/path\/image.png[\s\S]*downloadPath/,
  );
  assert.match(
    help("page.screenshot"),
    /one managed original.*external.*files\.read/,
  );
  assert.match(
    help("page.setInputFiles"),
    /browser-readable absolute path.*uploadPath/,
  );
  assert.match(guide, /same round.*absolute path.*downloadPath/);
  assert.match(guide, /running.*waiting_for_user.*js_repl\(\{session:/);
  assert.match(help("recovery"), /PREVIOUS_RUN/);
  assert.match(
    help("recovery"),
    /SESSION_RESET.*executed.*withheld.*js_repl_reset/s,
  );
  assert.match(help("download"), /default location could not be restored/);
});

test("MCP first round, recovery and file examples run against their advertised helpers", async (t) => {
  const help = capture(t);
  const samples = (topic) =>
    [...(topic ? help(topic) : guide).matchAll(/```js\n([\s\S]*?)```/g)].map(
      (match) => match[1],
    );
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const actions = [];
  const page = {
    async goto(url) {
      actions.push(url);
    },
    async snapshot() {
      return "snapshot";
    },
    async screenshot({ path, emit }) {
      actions.push([path, emit]);
    },
    async fill(ref, value) {
      actions.push([ref, value]);
    },
    async click(selector) {
      actions.push(selector);
    },
    async waitForSelector(selector, { state }) {
      actions.push([selector, state]);
    },
    async evaluate(fn) {
      assert.equal(typeof fn, "function");
      return "heading";
    },
    async waitForFileChooser() {
      return {
        async setFiles(path) {
          actions.push(path);
        },
      };
    },
    async waitForEvent(event) {
      assert.equal(event, "download");
      actions.push(event);
      return {
        url: () => "url",
        suggestedFilename: () => "report.pdf",
        async saveAs(path) {
          actions.push(path);
        },
      };
    },
  };
  const task = {
    async newPage() {
      actions.push("newPage");
      return page;
    },
    async tabs() {
      return ["p2"];
    },
    async handOff() {
      actions.push("handOff");
    },
  };
  const context = {
    console: { log: (value) => actions.push(value) },
    async createTaskSpace(name, options) {
      actions.push([name, options]);
      return task;
    },
    async useTaskSpace(...args) {
      assert.deepEqual(args, []);
      return task;
    },
    uploadPath: (name) => "in/" + name,
    downloadPath: (name) => "out/" + name,
    page,
    task,
  };
  async function run(...snippets) {
    const main = new AsyncFunction(
      ...Object.keys(context),
      snippets.join("\n"),
    );
    await main(...Object.values(context));
    return actions.splice(0);
  }
  const [first, next, heading, download] = samples();
  const calls = [];
  context.js_repl = (args) => calls.push(args);
  await run(first, next);
  assert.equal(calls.length, 2);
  assert.deepEqual(Object.keys(calls[0]), ["code"]);
  assert.equal(calls[1].session, "<returned session>");
  assert.deepEqual(await run(calls[0].code), [
    ["Inspect example page", undefined],
    "newPage",
    "https://example.com",
    "snapshot",
  ]);
  assert.deepEqual(await run(calls[1].code), [
    ["@21", "Seattle"],
    ["@22", "Portland"],
    "@23",
    "snapshot",
  ]);
  assert.deepEqual(await run(heading), [
    "@24",
    ["#details h2", "visible"],
    "heading",
  ]);
  assert.deepEqual(await run(download), ["download", "@31", "out/report.pdf"]);
  assert.deepEqual(await run(...samples("createTaskSpace")), [
    ["Check orders", { profileId: "Profile 2" }],
    "newPage",
    "https://example.com",
  ]);
  assert.deepEqual(await run(...samples("recovery")), [["p2"]]);
  assert.deepEqual(await run(...samples("upload")), [
    "button.upload",
    "in/report.pdf",
  ]);
  assert.deepEqual(await run(...samples("download")), [
    "download",
    "button.download",
    { url: "url", suggestedFilename: "report.pdf" },
    "/absolute/path/report.pdf",
  ]);
  assert.deepEqual(await run(...samples("page.screenshot")), [
    ["out/report.png", false],
  ]);
  assert.deepEqual(await run(...samples("handoff")), ["handOff"]);
});
