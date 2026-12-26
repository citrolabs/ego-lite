import assert from "node:assert/strict";
import test from "node:test";

import { helperContext } from "../dist/src/helpers.js";
import { sessionTurn } from "../dist/src/session-turn.js";

function mcpHelp(...names) {
  const output = [];
  const { help } = helperContext(
    {},
    { printHelp: (text) => output.push(text) },
  );
  const turn = Object.assign(new AbortController(), {
    mcpRequestId: "a".repeat(32),
  });
  assert.equal(sessionTurn.run(turn, help, ...names), undefined);
  assert.equal(output.length, 1);
  return output[0];
}

test("MCP help accepts every public method and property by its script name", () => {
  // Keep the public contract independent of the schema used to render help.
  const methods = {
    "": "profiles listTaskSpaces createTaskSpace useTaskSpace takeOverTaskSpace plugins installPlugin updatePlugin runPluginMaintenance removePlugin",
    "task.": "page pages tabs newPage handOff finish cdp",
    "page.":
      "goto reload url title info snapshot screenshot close click dblclick hover dragAndDrop fill selectOption focus press waitForURL waitForSelector waitForFunction waitForLoadState waitForTimeout waitForEvent acceptDialog dismissDialog events setInputFiles waitForFileChooser evaluate fetch cdp runPlugin",
    "page.mouse.": "click move down up wheel",
    "page.keyboard.": "down up press type insertText paste",
    "fileChooser.": "isMultiple setFiles",
    "download.": "page url suggestedFilename saveAs path failure cancel delete",
  };
  for (const [prefix, members] of Object.entries(methods)) {
    for (const member of members.split(" ")) {
      const name = prefix + member;
      assert.ok(mcpHelp(name).includes(name + "("), name);
    }
  }
  for (const name of [
    "task.spaceId",
    "task.name",
    "task.ownership",
    "page.label",
    "page.spaceId",
    "page.openedBy",
    "page.targetId",
  ]) {
    const text = mcpHelp(name);
    assert.ok(text.includes(name), name);
    assert.doesNotMatch(text, /help\(\)|legacy/i);
  }
});

test("MCP help deduplicates aliases and keeps valid results beside an unknown name", () => {
  const click = mcpHelp("page.click");
  assert.equal(mcpHelp("Page.click"), click);
  assert.equal(mcpHelp("page.click", "Page.click", "page.click"), click);
  const text = mcpHelp("page.click", "page.missing", "download.saveAs");
  assert.ok(text.includes(click));
  assert.match(text, /download\.saveAs\(/);
  assert.match(text, /help\(\)/);
  assert.doesNotMatch(text, /legacy|ego-browser skill/i);
});

test("overlapping indexes list each method once and keep requested details", () => {
  for (const names of [
    ["page", "file", "Page.screenshot", "page.mouse"],
    ["page.screenshot", "page.mouse", "file", "Page"],
  ]) {
    const text = mcpHelp(...names);
    assert.ok(text.includes(mcpHelp("page.screenshot")));
    assert.equal(text.match(/page\.screenshot\(\{/g)?.length, 1);
    assert.equal(text.match(/page\.fetch\(/g)?.length, 1);
    assert.equal(text.match(/page\.mouse\.click\(/g)?.length, 1);
    assert.doesNotMatch(text, /Unknown help/);
  }
});

test("MCP indexes keep details on demand and fit beside the first guide", () => {
  const index = mcpHelp();
  assert.ok(Buffer.byteLength(index) < 6 * 1024);
  for (const group of [
    "Functions",
    "task",
    "page",
    "page.mouse",
    "page.keyboard",
    "fileChooser",
    "download",
  ]) {
    assert.ok(index.split("\n").includes(group), group);
  }
  const page = mcpHelp("page");
  assert.equal(page, mcpHelp("Page", "page"));
  assert.match(page, /page\.mouse\.click\(/);
  assert.doesNotMatch(page, /download\.path\(/);
  const file = mcpHelp("file");
  for (const method of [
    "fileChooser.setFiles",
    "download.saveAs",
    "page.fetch",
    "page.screenshot",
    "page.setInputFiles",
  ]) {
    assert.ok(file.includes(method), method);
  }
  assert.ok(file.includes('search({ query: "files" })'));
  assert.match(
    mcpHelp("page.click"),
    /button.*left.*right[\s\S]*Returns .*popups/,
  );
  assert.match(mcpHelp("page.screenshot"), /emit.*true[\s\S]*Buffer/);
  assert.doesNotMatch(
    mcpHelp("legacy", "click", "bogus"),
    /help\("legacy"|ego-browser skill/,
  );
});

test("MCP topics are discoverable, composable and independent of CLI help", () => {
  const index = mcpHelp();
  for (const topic of [
    "selectors",
    "waiting",
    "mouse",
    "keyboard",
    "pages",
    "handoff",
    "popups",
    "dialogs",
    "upload",
    "download",
    "evaluate",
    "network",
    "cdp",
    "permissions",
    "recovery",
    "clearing-state",
  ]) {
    const text = mcpHelp(topic);
    assert.ok(index.includes(topic), topic);
    assert.ok(text.length > 120, topic);
    assert.doesNotMatch(
      text,
      /Unknown help|legacy|ego-browser skill|round-local/i,
    );
    assert.equal(mcpHelp(topic, topic), text);
  }
  const mixed = mcpHelp(
    "page.screenshot",
    "download",
    "Page.screenshot",
    "download",
  );
  assert.equal(
    mixed,
    [mcpHelp("Page.screenshot"), mcpHelp("download")].join("\n\n"),
  );
  assert.match(mixed, /across rounds.*JS runtime/);
  assert.match(mixed, /overwrites.*undefined/);
  assert.match(mixed, /search\(\{ query: "files"/);
  assert.match(mcpHelp("handoff"), /waiting_for_user.*USER_CONTROL.*js_repl/);
  assert.match(
    mcpHelp("recovery"),
    /TURN_TIMEOUT.*RUNTIME_TIMEOUT[\s\S]*TASK_ENDED/,
  );
  for (const name of ["constructor", "toString", "__proto__"]) {
    assert.match(mcpHelp(name), /Unknown help.*help\(\)/);
  }
});

test("sensitive topics specify the authority and scope before changes", () => {
  const permissions = mcpHelp("permissions");
  for (const term of [
    "browserContextId",
    "page.cdp",
    "Never use task.cdp",
    "explicit approval",
    "Browser.setPermission",
    "Browser.grantPermissions",
    "Browser.resetPermissions",
    "other tasks",
  ]) {
    assert.ok(permissions.includes(term), term);
  }
  const clearing = mcpHelp("clearing-state");
  for (const term of [
    "cookie count",
    "domain count",
    "Never print values",
    "Network.deleteCookies",
    "Storage.clearDataForOrigin",
    "Network.clearBrowserCookies",
    "Network.clearBrowserCache",
    "Storage.clearCookies",
    "all tabs and tasks",
    "profile-wide authorization",
  ]) {
    assert.ok(clearing.includes(term), term);
  }
});

test("MCP help describes what the current SDK can save and return", () => {
  const shot = mcpHelp("page.screenshot");
  assert.match(shot, /clip\.origin is unsupported/);
  assert.match(shot, /raw alone .*CSS/);
  assert.match(shot, /overwrites/);
  assert.match(mcpHelp("download.path"), /across rounds.*runtime/);
  assert.match(
    mcpHelp("download.delete"),
    /temporary file.*Saved copies remain/,
  );
  assert.match(
    mcpHelp("download.saveAs"),
    /overwrites[\s\S]*Returns undefined/,
  );
  assert.match(mcpHelp("page.fetch"), /overwriting[\s\S]*savedPath/);
  assert.match(mcpHelp("page.waitForSelector"), /Defaults to visible/);
  assert.doesNotMatch(mcpHelp("fileChooser.setFiles"), /popups/);
  assert.match(mcpHelp("page.cdp"), /permissions.*clearing-state/);
});

test("the same embedded helper and guards follow the calling turn", async () => {
  const { installPageContextGuard } =
    await import("../dist/src/page-context-guard.js");
  const printed = [];
  const { help, egoBrowser } = helperContext(
    {},
    { printHelp: (text) => printed.push(text) },
  );
  const scope = {};
  installPageContextGuard(scope);
  const mcp = Object.assign(new AbortController(), {
    mcpRequestId: "a".repeat(32),
  });
  const manual = new AbortController();
  const cli = () => {
    const text = help("Page.screenshot");
    assert.equal(text, printed.pop());
    assert.doesNotMatch(text, /emit\?|js_repl|PNG Buffer/);
    assert.throws(() => scope.document, /heredoc/);
    assert.throws(() => egoBrowser.helper, /ego-browser skill/);
  };
  sessionTurn.run(manual, cli);
  sessionTurn.run(mcp, () => {
    assert.equal(help("page.screenshot"), undefined);
    assert.match(printed.pop(), /emit\?/);
    assert.throws(
      () => scope.document,
      /page\.evaluate\(\).*help\("evaluate"\)/,
    );
    assert.throws(
      () => egoBrowser.helper,
      (err) => {
        assert.match(err.message, /help\(\).*js_repl\(\{ guide: 1 \}\)/);
        assert.doesNotMatch(err.message, /ego-browser skill|legacy|retry/);
        return true;
      },
    );
  });
  sessionTurn.run(manual, cli);
  assert.deepEqual(printed, []);
});
