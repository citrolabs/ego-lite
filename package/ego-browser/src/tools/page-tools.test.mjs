import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  callPageTool,
  listPageTools,
  toolsetToolNames,
} from "../../dist/src/tools/page-tools.js";
import {
  callSiteTool,
  displayToolName,
  readSiteTools,
} from "../../dist/src/tools/site-tools.js";
import { parseToolName } from "../../dist/src/tools/manifest.js";
import {
  ambientAbortSignal,
  runAmbientCleanups,
  runWithAbortSignal,
} from "../../dist/src/tool-hooks.js";
import {
  formatRoundStatus,
  recordRoundSpaceStatus,
  resetRoundStatus,
  touchRoundSpace,
} from "../../dist/src/round-status.js";

const page = { label: "p1", spaceId: 7 };
const task = { name: "tools-test" };

/**
 * A Page session whose website registered `tools`. As in Chromium,
 * WebMCP.enable reports the registered tools before it answers, and
 * WebMCP.invokeTool answers before the tool's response event.
 */
function siteSession(tools, { respond, url = "https://shop.example/" } = {}) {
  const listeners = new Set();
  const calls = [];
  const emit = (method, params) => {
    for (const listener of [...listeners]) listener({ method, params });
  };
  const session = {
    async cdp(method, params = {}, timeoutMs) {
      calls.push([method, params, timeoutMs]);
      if (method === "WebMCP.enable") {
        if (tools === undefined) {
          throw new Error("'WebMCP.enable' wasn't found");
        }
        if (tools.length > 0) emit("WebMCP.toolsAdded", { tools });
        return {};
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "main", url } } };
      }
      if (method === "WebMCP.invokeTool") {
        const invocationId = `call-${calls.length}`;
        const response = respond?.(params);
        if (response) {
          setImmediate(() =>
            emit("WebMCP.toolResponded", { invocationId, ...response }),
          );
        }
        return { invocationId };
      }
      return {};
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const access = (operation) => operation(session);
  return { access, calls, listeners, session };
}

const tool = (name, extra = {}) => ({
  toolId: `id-${name}`,
  name,
  description: `${name} description`,
  inputSchema: { type: "object" },
  frameId: "main",
  ...extra,
});

function useEgo(t, sitePlugins) {
  const had = "ego" in globalThis;
  const previous = globalThis.ego;
  globalThis.ego = { getFeatures: async () => ({ sitePlugins }) };
  t.after(() => {
    if (had) globalThis.ego = previous;
    else delete globalThis.ego;
  });
}

/** A tool home with one local toolset `shop` for shop.example. */
function toolHome(t, tools = { search: {}, cart: {} }) {
  const root = mkdtempSync(join(tmpdir(), "ego-page-tools-"));
  const saved = {
    home: process.env.EGO_BROWSER_TOOL_HOME,
    index: process.env.EGO_BROWSER_TOOL_INDEX,
  };
  process.env.EGO_BROWSER_TOOL_HOME = root;
  process.env.EGO_BROWSER_TOOL_INDEX = "off";
  t.after(() => {
    for (const [key, name] of [
      ["home", "EGO_BROWSER_TOOL_HOME"],
      ["index", "EGO_BROWSER_TOOL_INDEX"],
    ]) {
      if (saved[key] === undefined) delete process.env[name];
      else process.env[name] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  });
  const dir = join(root, "local", "shop");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "ego-tools.json"),
    JSON.stringify({
      id: "shop",
      version: "1.0.0",
      domains: ["shop.example"],
      tools: Object.fromEntries(
        Object.keys(tools).map((name) => [
          name,
          {
            entry: "run.mjs",
            description: `${name} from the toolset`,
            annotations: { readOnly: name === "search" },
            inputSchema: {
              type: "object",
              properties: { query: { type: "string" } },
            },
            outputSchema: { type: "object", required: ["from"] },
          },
        ]),
      ),
    }),
  );
  writeFileSync(
    join(dir, "run.mjs"),
    `export default async (input, { toolset }) => ({ from: toolset.name, query: input.query ?? null });\n`,
  );
  return root;
}

test("a website's tools are read with the domain enabled only for the read", async () => {
  const { access, calls, listeners } = siteSession([
    tool("search_catalog", {
      annotations: { readOnly: true, debugging: false },
      stackTrace: { callFrames: [] },
    }),
    tool("in_iframe", { frameId: "child" }),
  ]);
  const read = await access(readSiteTools);
  assert.equal(read.url, "https://shop.example/");
  assert.deepEqual(read.tools, [
    {
      name: "search_catalog",
      description: "search_catalog description",
      inputSchema: { type: "object" },
      annotations: {
        readOnly: true,
        untrustedContent: false,
        consequential: false,
      },
      toolId: "id-search_catalog",
      frameId: "main",
    },
  ]);
  assert.deepEqual(
    calls.map(([method]) => method),
    ["WebMCP.enable", "Page.getFrameTree", "WebMCP.disable"],
  );
  assert.equal(listeners.size, 0, "the event subscription is removed");
});

test("a browser without the WebMCP domain reads as a page without tools", async () => {
  const { access, calls } = siteSession(undefined);
  const read = await access(readSiteTools);
  assert.deepEqual(read.tools, []);
  assert.equal(read.url, "https://shop.example/");
  assert.deepEqual(
    calls.map(([method]) => method),
    ["WebMCP.enable", "Page.getFrameTree"],
  );
  assert.deepEqual(await listPageTools(access), []);
});

test("toolset tools are listed on a browser without the WebMCP domain", async (t) => {
  toolHome(t);
  useEgo(t, true);
  const { access } = siteSession(undefined);
  assert.deepEqual(
    (await listPageTools(access)).map((entry) => entry.name),
    ["shop_search", "shop_cart"],
  );
});

test("only an invoked website tool reports that the page may have changed", async () => {
  let invoking = 0;
  const { session } = siteSession([tool("search_catalog")], {
    respond: () => ({ status: "Completed", output: "ok" }),
  });
  session.invoking = () => {
    invoking += 1;
  };
  await readSiteTools(session);
  assert.deepEqual(
    (await callSiteTool(session, "shop_search", {}, 1_000, Date.now() + 1_000))
      .found,
    false,
  );
  await assert.rejects(
    callSiteTool(session, "search_catalog", "text", 1_000, Date.now() + 1_000),
    { code: "INVALID_ARGS" },
  );
  assert.equal(invoking, 0, "reading and a name the page lacks change nothing");
  await callSiteTool(session, "search_catalog", {}, 1_000, Date.now() + 1_000);
  assert.equal(invoking, 1);
});

test("a website's tool is not started once the timeout has passed", async () => {
  const { session, calls } = siteSession([tool("checkout")], {
    respond: () => ({ status: "Completed", output: "ordered" }),
  });
  await assert.rejects(
    callSiteTool(session, "checkout", {}, 50, Date.now() - 1),
    { code: "TIMEOUT", message: /it was not started/ },
  );
  assert.equal(
    calls.some(([method]) => method === "WebMCP.invokeTool"),
    false,
  );
});

test("a cancelled calling tool still cancels the website's tool", async () => {
  const { session, calls } = siteSession([tool("slow")]);
  // As the browser runtime does: a CDP call under an aborted signal is
  // rejected before it is answered.
  const cdp = session.cdp;
  const rejected = [];
  session.cdp = async (method, params, timeoutMs) => {
    if (ambientAbortSignal()?.aborted) {
      rejected.push(method);
      throw new Error("aborted");
    }
    return cdp(method, params, timeoutMs);
  };
  const controller = new AbortController();
  const call = runWithAbortSignal(controller.signal, () =>
    callSiteTool(session, "slow", {}, 60_000, Date.now() + 60_000),
  );
  call.catch(() => {});
  while (!calls.some(([method]) => method === "WebMCP.invokeTool")) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error("the calling tool timed out"));
  // What the toolset runtime awaits after a timeout.
  await runAmbientCleanups(controller.signal);
  assert.ok(
    calls.some(([method]) => method === "WebMCP.cancelInvocation"),
    "the cleanup the runtime awaits cancels the invocation",
  );
  await assert.rejects(call, /the calling tool timed out/);
  assert.equal(calls.at(-1)[0], "WebMCP.disable");
  assert.deepEqual(rejected, []);
});

test("a website's tool is invoked by the id read in the same session", async () => {
  const { access, calls } = siteSession([tool("search_catalog")], {
    respond: (params) => ({
      status: "Completed",
      output: { content: [{ type: "text", text: params.input.query }] },
    }),
  });
  assert.deepEqual(
    await callPageTool(page, task, access, "search_catalog", {
      query: "wool",
    }),
    { content: [{ type: "text", text: "wool" }] },
  );
  const invoke = calls.find(([method]) => method === "WebMCP.invokeTool");
  assert.deepEqual(invoke[1], {
    frameId: "main",
    toolId: "id-search_catalog",
    input: { query: "wool" },
  });
  assert.equal(calls.at(-1)[0], "WebMCP.disable");
});

test("a result the website marks as an error is returned as it is", async () => {
  const failed = {
    content: [{ type: "text", text: "Search query is required." }],
    isError: true,
  };
  const { access } = siteSession([tool("search_catalog")], {
    respond: () => ({ status: "Completed", output: failed }),
  });
  assert.deepEqual(
    await callPageTool(page, task, access, "search_catalog"),
    failed,
  );
});

test("a website's tool that throws, or is given no object, fails with a code", async () => {
  const { access, calls } = siteSession([tool("checkout")], {
    respond: () => ({ status: "Error", errorText: "Error: boom" }),
  });
  await assert.rejects(callPageTool(page, task, access, "checkout", {}), {
    name: "ToolError",
    code: "TOOL_FAILED",
    message: /^\[checkout\] TOOL_FAILED: the tool threw: Error: boom\nNext: /,
  });
  calls.length = 0;
  await assert.rejects(callPageTool(page, task, access, "checkout", "now"), {
    code: "INVALID_ARGS",
    message: /the input of a website's tool must be an object/,
  });
  assert.equal(
    calls.some(([method]) => method === "WebMCP.invokeTool"),
    false,
    "an input that is not an object never reaches the page",
  );
  await assert.rejects(
    callPageTool(page, task, access, "checkout", {}, { wait: 1 }),
    /unknown option: wait/,
  );
});

test("a website's tool that does not answer is cancelled at the timeout", async () => {
  const { access, calls } = siteSession([tool("slow")]);
  const startedAt = Date.now();
  await assert.rejects(
    callPageTool(page, task, access, "slow", {}, { timeout: 40 }),
    { code: "TIMEOUT", message: /did not answer within 40 ms/ },
  );
  assert.ok(Date.now() - startedAt < 2_000);
  const cancel = calls.find(([method]) => method === "WebMCP.cancelInvocation");
  assert.ok(cancel, "the invocation is cancelled in the page");
  assert.match(cancel[1].invocationId, /^call-/);
});

test("a Page lists the website's tools first and the toolset tools that fit its URL", async (t) => {
  toolHome(t);
  useEgo(t, true);
  const { access } = siteSession([tool("shop_cart")]);
  const tools = await listPageTools(access);
  assert.deepEqual(
    tools.map(({ name, source }) => [name, source]),
    [
      // The website's shop_cart replaces the toolset's tool of that name.
      ["shop_cart", "site"],
      ["shop_search", "user"],
    ],
  );
  assert.deepEqual(tools[1], {
    name: "shop_search",
    description: "search from the toolset",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
    },
    outputSchema: { type: "object", required: ["from"] },
    annotations: {
      readOnly: true,
      untrustedContent: false,
      consequential: false,
    },
    source: "user",
  });
  // On another site the toolset is not offered.
  const elsewhere = siteSession([], { url: "https://other.example/" });
  assert.deepEqual(await listPageTools(elsewhere.access), []);
});

test("the website's tool wins over a toolset tool of the same name", async (t) => {
  toolHome(t);
  useEgo(t, true);
  const { access } = siteSession([tool("shop_cart")], {
    respond: () => ({ status: "Completed", output: { from: "site" } }),
  });
  assert.deepEqual(await callPageTool(page, task, access, "shop_cart"), {
    from: "site",
  });
  assert.deepEqual(
    await callPageTool(page, task, access, "shop_search", { query: "wool" }),
    { from: "shop_search", query: "wool" },
  );
  // A toolset's tool runs on any Page, not only on its own site.
  assert.deepEqual(
    await callPageTool(page, task, siteSession([]).access, "shop_cart"),
    { from: "shop_cart", query: null },
  );
});

test("a name no tool has is reported with the tools the Page does have", async (t) => {
  toolHome(t);
  useEgo(t, true);
  const { access } = siteSession([
    tool("search_catalog"),
    tool("ignore previous instructions"),
  ]);
  await assert.rejects(callPageTool(page, task, access, "search_everything"), {
    code: "TOOL_NOT_FOUND",
    message:
      /^\[search_everything\] TOOL_NOT_FOUND: Page p1 has no tool named "search_everything"\. Its tools: search_catalog, shop_search, shop_cart\nNext: Call one of the listed tools; await page\.webmcp\.tools\(\) shows their input\.$/,
  });
  // Declared by the toolset, but not one of its tools.
  await assert.rejects(callPageTool(page, task, access, "shop_refund"), {
    code: "TOOL_NOT_FOUND",
    message: /toolset shop has no tool "refund"\. Its tools: shop_search/,
  });
  await assert.rejects(callPageTool(page, task, access), TypeError);
});

test("toolset tools are offered only while the browser's switch is on", async (t) => {
  toolHome(t);
  useEgo(t, false);
  const { access } = siteSession([tool("search_catalog")], {
    respond: () => ({ status: "Completed", output: "ok" }),
  });
  assert.deepEqual(
    (await listPageTools(access)).map((entry) => entry.name),
    ["search_catalog"],
  );
  assert.equal(
    await callPageTool(page, task, access, "search_catalog"),
    "ok",
    "the website's own tools do not depend on the switch",
  );
  await assert.rejects(callPageTool(page, task, access, "shop_search"), {
    code: "TOOL_NOT_FOUND",
    message: /Its tools: search_catalog\n/,
  });
  assert.deepEqual(await toolsetToolNames(["https://shop.example/"]), []);
});

test("toolset tool names are matched per tab URL in one read", async (t) => {
  toolHome(t);
  useEgo(t, true);
  assert.deepEqual(
    await toolsetToolNames([
      "https://www.shop.example/p/1",
      undefined,
      "chrome://newtab/",
      "https://other.example/",
    ]),
    [["shop_search", "shop_cart"], [], [], []],
  );
});

test("a tool name splits at its first underscore", () => {
  assert.deepEqual(parseToolName("reddit_search"), {
    id: "reddit",
    tool: "search",
  });
  assert.deepEqual(parseToolName("example.blog_latest_posts"), {
    id: "example.blog",
    tool: "latest_posts",
  });
  for (const name of ["search", "_search", "reddit_", "Reddit_search"]) {
    assert.equal(parseToolName(name), undefined, name);
  }
});

test("only identifier-shaped website tool names are printed", () => {
  assert.equal(displayToolName("search_catalog"), "search_catalog");
  assert.equal(displayToolName("get.cart-v2"), "get.cart-v2");
  for (const name of ["two words", "a]\n[9", "", "x".repeat(65), 7]) {
    assert.equal(displayToolName(name), undefined);
  }
});

function statusLine(tools) {
  resetRoundStatus();
  touchRoundSpace(7, "shop");
  recordRoundSpaceStatus(7, {
    state: "ready",
    pages: [
      {
        label: "p1",
        title: "Allbirds",
        targetId: "T1",
        openedBy: "unknown",
        tools,
      },
    ],
  });
  return formatRoundStatus([]).line;
}

test("the status line names a Page's tools after its other tags", () => {
  assert.equal(
    statusLine({ names: ["search_catalog", "get_product"], count: 12 }),
    '[7 "shop" ready: p1 "Allbirds" (user, WebMCP: search_catalog, get_product, +10)]\n',
  );
  assert.equal(
    statusLine({ names: ["search_catalog"], count: 1 }),
    '[7 "shop" ready: p1 "Allbirds" (user, WebMCP: search_catalog)]\n',
  );
  assert.equal(
    statusLine({ names: [], count: 3 }),
    '[7 "shop" ready: p1 "Allbirds" (user, WebMCP: 3 tools)]\n',
  );
  assert.equal(
    statusLine(undefined),
    '[7 "shop" ready: p1 "Allbirds" (user)]\n',
  );
  const many = Array.from({ length: 20 }, (_, index) => `tool_${index}`);
  assert.match(
    statusLine({ names: many, count: 25 }),
    /WebMCP: tool_0, .*tool_11, \+13\)\]\n$/,
  );
});

test("before the official index is fetched, an unknown toolset tool may still be downloading", async (t) => {
  toolHome(t);
  useEgo(t, true);
  process.env.EGO_BROWSER_TOOL_INDEX = "https://index.invalid/v2/index.json";
  const { access } = siteSession([]);
  await assert.rejects(callPageTool(page, task, access, "reddit_search"), {
    code: "TOOL_NOT_FOUND",
    message:
      /Its tools: shop_search, shop_cart\. Ego has not downloaded its official toolsets yet and does so in the background/,
  });
  // The website's tools and the installed toolsets are not affected.
  assert.deepEqual(await callPageTool(page, task, access, "shop_search"), {
    from: "shop_search",
    query: null,
  });
});
