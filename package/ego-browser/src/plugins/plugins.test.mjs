import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  utimesSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildPluginIndex } from "../../scripts/plugin-index.mjs";
import { maintainPlugins } from "../../dist/src/plugins/maintenance.js";
import { runMain } from "../../dist/src/run.js";
import {
  __testing as backgroundTesting,
  installBackgroundMaintenance,
  pluginMaintenanceRequested,
  requestPluginMaintenance,
  resetPluginMaintenanceRequest,
  scheduleBackgroundMaintenance,
  windowsServerArgs,
} from "../../dist/src/plugins/background.js";
import {
  formatSchemaIssues,
  schemaCallExample,
  schemaCallShape,
  schemaResultShape,
  validateJsonSchema,
} from "../../dist/src/plugins/json-schema.js";
import {
  bundleIntegrity,
  siteMatches,
  validateManifest,
} from "../../dist/src/plugins/manifest.js";
import {
  bundleFromDirectory,
  installBundleIf,
  installedVersionDir,
  readLock,
  refreshOfficialIndex,
  writeJsonFile,
} from "../../dist/src/plugins/store.js";
import {
  runPluginCommand,
  setPluginHelperContext,
} from "../../dist/src/plugins/runtime.js";
import {
  installPlugin,
  pluginHelpers,
  plugins,
  removePlugin,
  updatePlugin,
} from "../../dist/src/plugins/api.js";
import { sitePluginsEnabled } from "../../dist/src/plugins/feature.js";
import { pluginRunner } from "../../dist/src/plugin-hooks.js";
import {
  buildRoundHints,
  notePageTouched,
  notePluginUsed,
  resetHints,
  siteFilter,
} from "../../dist/src/plugins/hints.js";
import {
  bufferOutput,
  finalizeRoundStatus,
  flushSink,
  markHardStop,
  registerRoundFinalizer,
  resetSink,
  runRoundFinalizers,
} from "../../dist/src/output-sink.js";

/** A file of the active installed version of a plugin. */
function installedFile(id, name) {
  const entry = readLock().plugins[id];
  return join(installedVersionDir(id, entry.version, entry.integrity), name);
}

const packageDir = join(dirname(fileURLToPath(import.meta.url)), "../..");
/** An ego runtime whose site plugins switch (ego.getFeatures()) is on. */
const pluginsOn = () => ({ getFeatures: async () => ({ sitePlugins: true }) });

/** Replace globalThis.ego for one test. */
function useEgo(t, ego) {
  const had = "ego" in globalThis;
  const previous = globalThis.ego;
  globalThis.ego = ego;
  t.after(() => {
    if (had) globalThis.ego = previous;
    else delete globalThis.ego;
  });
}

const page = { label: "p1", spaceId: 7 };
const task = { name: "plugin-test" };

/**
 * A sandbox with its own plugin home and an official index (what
 * citrolabs/ego-plugins serves), built from plugin directories written by the
 * test.
 */
function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "ego-plugins-test-"));
  const saved = {};
  const setEnv = (name, value) => {
    if (!(name in saved)) saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  setEnv("EGO_BROWSER_PLUGIN_HOME", join(root, "home"));
  setEnv("EGO_BROWSER_PLUGIN_INDEX", join(root, "remote", "index.json"));
  setEnv("EGO_BROWSER_PLUGIN_HINTS", undefined);
  resetHints();
  resetPluginMaintenanceRequest();
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  const publish = (where, plugin) => {
    const source = join(root, `src-${where}-${plugin.id}-${plugin.version}`);
    writePlugin(join(source, plugin.id), plugin);
    buildPluginIndex({
      sourceDir: source,
      outDir: join(root, where),
    });
  };
  // Drop a plugin from the published index, as deleting its directory from
  // citrolabs/ego-plugins does; publish() lists it again.
  const delist = (where, id) => {
    const path = join(root, where, "index.json");
    const index = JSON.parse(readFileSync(path, "utf8"));
    index.plugins = index.plugins.filter((plugin) => plugin.id !== id);
    writeFileSync(path, JSON.stringify(index));
  };
  // Forget when the remote index was last fetched, as if a day had passed.
  const expireIndexCache = () =>
    rmSync(join(root, "home", "index-cache.json"), { force: true });
  // What the background round does: fetch the index, install and update.
  const maintain = () => maintainPlugins();
  return {
    root,
    home: join(root, "home"),
    publish,
    delist,
    expireIndexCache,
    maintain,
    setEnv,
  };
}

function writePlugin(
  dir,
  {
    id,
    version,
    body,
    domains = ["example.com"],
    returns,
    api = 1,
    readOnly = true,
    entry = "read.mjs",
  },
) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "ego-plugin.json"),
    JSON.stringify({
      id,
      version,
      description: `${id} test plugin`,
      engines: { egoPluginApi: api },
      domains,
      commands: {
        read: {
          entry,
          description: "Read things.",
          readOnly,
          args: {
            type: "object",
            additionalProperties: false,
            properties: {
              limit: { type: "integer", minimum: 1, default: 2 },
              mode: { enum: ["ok", "drift"], default: "ok" },
            },
          },
          returns: returns || {
            type: "object",
            required: ["items", "version"],
            properties: {
              items: { type: "array", items: { type: "string" } },
              version: { type: "string" },
            },
          },
        },
      },
    }),
  );
  writeFileSync(
    join(dir, "read.mjs"),
    body ||
      `export default async function read(args, context) {
        if (args.mode === "drift") return { items: [1, 2], version: "${version}" };
        return { items: Array.from({ length: args.limit }, (_, i) => context.page.label + i), version: "${version}" };
      }\n`,
  );
}

test("JSON Schema subset validates, fills defaults and describes shapes", () => {
  const schema = {
    type: "object",
    required: ["query"],
    additionalProperties: false,
    properties: {
      query: { type: "string", minLength: 1 },
      limit: { type: "integer", minimum: 1, maximum: 10, default: 5 },
      tab: { enum: ["top", "latest"] },
      quote: {
        anyOf: [{ type: "null" }, { type: "object", required: ["text"] }],
      },
    },
  };
  const ok = validateJsonSchema(
    schema,
    { query: "a" },
    { applyDefaults: true },
  );
  assert.deepEqual(ok, { value: { query: "a", limit: 5 }, issues: [] });

  const bad = validateJsonSchema(schema, {
    limit: 11,
    tab: "x",
    extra: 1,
    quote: {},
  });
  assert.match(formatSchemaIssues(bad.issues, 10), /\$\.query: is required/);
  assert.match(formatSchemaIssues(bad.issues, 10), /\$\.limit: must be <= 10/);
  assert.match(
    formatSchemaIssues(bad.issues, 10),
    /\$\.tab: must be one of "top", "latest"/,
  );
  assert.match(formatSchemaIssues(bad.issues, 10), /\$\.extra: is not allowed/);
  assert.match(
    formatSchemaIssues(bad.issues, 10),
    /\$\.quote: does not match any allowed shape/,
  );

  assert.equal(schemaCallShape(schema), "{ query, limit?, tab?, quote? }");
  assert.equal(
    schemaResultShape({
      type: "object",
      properties: { user: { type: "string" }, posts: { type: "array" } },
    }),
    "{ user, posts[] }",
  );
  // Nested fields are listed at every level.
  const author = {
    type: "object",
    properties: { name: { type: "string" }, handle: { type: "string" } },
  };
  const post = {
    type: "object",
    properties: {
      id: { type: "string" },
      author,
      tags: { type: "array", items: { type: "string" } },
      quote: {
        anyOf: [
          { type: "null" },
          { type: "object", properties: { id: { type: "string" }, author } },
        ],
      },
    },
  };
  assert.equal(
    schemaResultShape({
      type: "object",
      properties: {
        user: { type: "string" },
        posts: { type: "array", items: post },
      },
    }),
    "{ user, posts[]: { id, author: { name, handle }, tags[], quote: { id, author: { name, handle } } } }",
  );
  assert.equal(
    schemaResultShape({ type: "array", items: author }),
    "{ name, handle }[]",
  );
});

test("string lengths count characters, not UTF-16 units", () => {
  const schema = { type: "string", minLength: 2, maxLength: 2 };
  assert.deepEqual(validateJsonSchema(schema, "😀😀").issues, []);
  assert.equal(validateJsonSchema(schema, "😀").issues.length, 1);
  assert.equal(validateJsonSchema(schema, "😀😀😀").issues.length, 1);
});

test("removing an official plugin before the index was ever fetched sticks", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  // A fresh home: no index fetched, nothing installed.
  assert.equal(await removePlugin("demo"), false);
  assert.deepEqual(readLock().removed, ["demo"]);
  assert.deepEqual(await box.maintain(), [], "maintenance leaves it out");
  assert.equal(readLock().plugins.demo, undefined);
});

test("a third-party plugin cannot replace an installed official one, even with the index off", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();
  box.setEnv("EGO_BROWSER_PLUGIN_INDEX", "off");
  const impostor = join(box.root, "third", "demo");
  writePlugin(impostor, { id: "demo", version: "9.0.0" });
  await assert.rejects(installPlugin(impostor, { allowThirdParty: true }), {
    code: "PLUGIN_INSTALL_FAILED",
    message: /installed official plugin/,
  });
  assert.equal(readLock().plugins.demo.source, "official");
  assert.equal(readLock().plugins.demo.version, "1.0.0");
});

test("anyOf keeps sibling keywords and required defaults only count when applied", () => {
  assert.deepEqual(
    validateJsonSchema({ enum: [{ a: 1, b: [1, 2] }] }, { b: [1, 2], a: 1 })
      .issues,
    [],
    "object key order does not matter",
  );
  assert.equal(
    validateJsonSchema({ const: { a: [1, 2] } }, { a: [2, 1] }).issues.length,
    1,
    "array order does",
  );

  const strict = {
    type: "object",
    additionalProperties: false,
    properties: { a: { type: "string" } },
  };
  for (const key of ["constructor", "toString", "__proto__"]) {
    assert.equal(
      validateJsonSchema(strict, JSON.parse(`{"${key}": 1}`)).issues.length,
      1,
      `${key} is not a declared property`,
    );
  }

  assert.match(
    formatSchemaIssues(
      validateJsonSchema(
        {
          type: "object",
          properties: { n: { type: "integer", minimum: 1, default: 0 } },
        },
        {},
        { applyDefaults: true },
      ).issues,
    ),
    /\$\.n \(default\): must be >= 1/,
    "defaults are validated",
  );
  const example = schemaCallExample("x/search", {
    type: "object",
    required: ["query", "tab", "limit"],
    properties: {
      query: { type: "string" },
      tab: { enum: ["top", "latest"] },
      limit: { type: "integer", minimum: 1 },
      lang: { type: "string", default: "en" },
    },
  });
  assert.equal(
    example,
    'await page.runPlugin("x/search", { query: "<query>", tab: "top", limit: 1 })',
  );
  const eitherSchema = {
    type: "object",
    properties: { url: { type: "string" }, id: { type: "string" } },
    anyOf: [{ required: ["url"] }, { required: ["id"] }],
  };
  assert.equal(
    schemaCallExample("x/post", eitherSchema),
    'await page.runPlugin("x/post", { url: "<url>" })',
  );
  assert.match(
    formatSchemaIssues(validateJsonSchema(eitherSchema, {}).issues),
    /\$: needs url or id/,
  );
  assert.equal(validateJsonSchema(eitherSchema, { id: "1" }).issues.length, 0);

  assert.doesNotThrow(
    () => new Function(`return async (page) => { ${example}; }`),
    "the example is valid JavaScript",
  );

  assert.equal(
    validateJsonSchema({ type: "object", required: ["constructor"] }, {}).issues
      .length,
    1,
    "an inherited property does not satisfy required",
  );

  assert.deepEqual(
    validateJsonSchema(
      {
        type: "object",
        properties: { mode: { type: "string", default: "ok" } },
        anyOf: [{ required: ["mode"] }],
      },
      {},
      { applyDefaults: true },
    ),
    { value: { mode: "ok" }, issues: [] },
    "sibling defaults count for anyOf",
  );

  const anyOfSchema = { type: "string", anyOf: [{ enum: [1, "a"] }] };
  assert.equal(validateJsonSchema(anyOfSchema, "a").issues.length, 0);
  assert.match(
    formatSchemaIssues(validateJsonSchema(anyOfSchema, 1).issues),
    /expected string/,
  );

  const withDefault = {
    type: "object",
    required: ["mode"],
    properties: { mode: { type: "string", default: "ok" } },
  };
  assert.deepEqual(
    validateJsonSchema(withDefault, {}, { applyDefaults: true }),
    { value: { mode: "ok" }, issues: [] },
  );
  assert.match(
    formatSchemaIssues(validateJsonSchema(withDefault, {}).issues),
    /\.mode: is required/,
  );

  const frozen = Object.freeze({
    mode: "ok",
    extra: Object.freeze({ n: 1 }),
  });
  assert.deepEqual(
    validateJsonSchema(
      {
        type: "object",
        properties: { mode: { type: "string" } },
        additionalProperties: { type: "object" },
      },
      frozen,
    ).issues,
    [],
    "validating a result never writes to it",
  );
});

test("official plugins download in the background and run with the caller's Page", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  setPluginHelperContext(() => ({ helperMarker: "present" }));

  // A round never downloads: before maintenance it runs without the plugin.
  await assert.rejects(runPluginCommand(page, task, "demo/read"), {
    code: "PLUGIN_NOT_FOUND",
    message:
      /index has not been fetched yet[\s\S]*Next: Ego downloads official plugins in the background/,
  });
  assert.equal(existsSync(join(box.home, "index-cache.json")), false);
  assert.deepEqual(await box.maintain(), [
    { id: "demo", from: undefined, to: "1.0.0", status: "installed" },
  ]);

  const result = await runPluginCommand(page, task, "demo/read", { limit: 3 });
  assert.deepEqual(result, { items: ["p10", "p11", "p12"], version: "1.0.0" });
  const lock = readLock();
  assert.equal(lock.plugins.demo.version, "1.0.0");
  assert.equal(lock.plugins.demo.source, "official");

  // Defaults are applied, and the helper context reaches the plugin.
  writePlugin(join(box.root, "ctx", "ctxdemo"), {
    id: "ctxdemo",
    version: "1.0.0",
    body: `export default async (args, context) => ({ items: [context.helperMarker, String(args.limit)], version: context.plugin.version });\n`,
  });
  buildPluginIndex({
    sourceDir: join(box.root, "ctx"),
    outDir: join(box.root, "remote"),
  });
  // Published after the last index fetch: unknown until maintenance runs.
  await assert.rejects(runPluginCommand(page, task, "ctxdemo/read"), {
    code: "PLUGIN_NOT_FOUND",
    message: /no plugin with id "ctxdemo" is installed or published/,
  });
  await box.maintain();
  assert.deepEqual(await runPluginCommand(page, task, "ctxdemo/read"), {
    items: ["present", "2"],
    version: "1.0.0",
  });
});

test("bad arguments and drifted results surface as structured errors", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();

  await assert.rejects(
    runPluginCommand(page, task, "demo/read", { limit: 0 }),
    (error) => {
      assert.equal(error.code, "INVALID_ARGS");
      assert.match(error.message, /\$\.limit: must be >= 1/);
      assert.match(
        error.message,
        /Expected: await page\.runPlugin\("demo\/read"\);/,
      );
      assert.match(error.message, /limit\?: integer \(default 2, 1\.\.\)/);
      return true;
    },
  );
  await assert.rejects(
    runPluginCommand(page, task, "demo/read", { mode: "drift" }),
    (error) => {
      assert.equal(error.code, "SITE_CHANGED");
      assert.match(error.message, /no longer matches/);
      assert.match(error.message, /Next: .*page\.snapshot\(\)/);
      return true;
    },
  );
  await assert.rejects(runPluginCommand(page, task, "nothing/read"), {
    code: "PLUGIN_NOT_FOUND",
  });
  await assert.rejects(runPluginCommand(page, task, "demo/write"), {
    code: "PLUGIN_NOT_FOUND",
    message: /Commands: read \{ limit\?, mode\? \}/,
  });
  await assert.rejects(runPluginCommand(page, task, "no-slash"), TypeError);
});

test("inherited object properties are not plugin commands", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();
  for (const name of ["constructor"]) {
    await assert.rejects(runPluginCommand(page, task, `demo/${name}`), {
      code: "PLUGIN_NOT_FOUND",
    });
  }
});

test("plugin code errors keep known codes and wrap unknown failures", async (t) => {
  const box = sandbox(t);
  box.publish("remote", {
    id: "throws",
    version: "1.0.0",
    body: `export default async (args, context) => {
      if (args.mode === "drift") context.fail("NOT_LOGGED_IN", "sign in first");
      throw new TypeError("boom");
    };\n`,
  });
  await box.maintain();
  await assert.rejects(
    runPluginCommand(page, task, "throws/read", { mode: "drift" }),
    (error) => {
      assert.equal(error.code, "NOT_LOGGED_IN");
      assert.match(
        error.message,
        /^\[throws\/read\] NOT_LOGGED_IN: sign in first\nNext: Ask the user to sign in/,
      );
      return true;
    },
  );
  await assert.rejects(runPluginCommand(page, task, "throws/read"), {
    code: "PLUGIN_BROKEN",
    message: /TypeError: boom/,
  });
});

test("a plugin that exceeds its timeout fails with TIMEOUT", async (t) => {
  const box = sandbox(t);
  box.publish("remote", {
    id: "slow",
    version: "1.0.0",
    body: `export default () => new Promise((resolve) => setTimeout(resolve, 2000));\n`,
  });
  await box.maintain();
  await assert.rejects(
    runPluginCommand(page, task, "slow/read", {}, { timeout: 50 }),
    { code: "TIMEOUT" },
  );
  box.publish("remote", {
    id: "stuck",
    version: "1.0.0",
    body: `await new Promise(() => {});\nexport default () => ({});\n`,
  });
  await box.maintain();
  await assert.rejects(
    runPluginCommand(page, task, "stuck/read", {}, { timeout: 50 }),
    { code: "TIMEOUT" },
    "loading the entry counts toward the timeout",
  );
  // An entry whose loading outlasts the timeout never starts.
  box.publish("remote", {
    id: "lateload",
    version: "1.0.0",
    body: `await new Promise((resolve) => setTimeout(resolve, 80));\nexport default async () => { globalThis.__lateLoadRan = true; return {}; };\n`,
  });
  await box.maintain();
  await assert.rejects(
    runPluginCommand(page, task, "lateload/read", {}, { timeout: 20 }),
    { code: "TIMEOUT" },
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(globalThis.__lateLoadRan, undefined);

  // After a timeout the plugin keeps running, but its Page calls fail.
  const calls = [];
  class Page {
    label = "p1";
    spaceId = 7;
    async evaluate() {
      calls.push("evaluate");
      return 1;
    }
    // Returns a promise without being declared async, like the real one.
    waitForEvent() {
      calls.push("waitForEvent");
      return Promise.resolve({});
    }
  }
  const watched = new Page();
  const watchedTask = {
    name: "plugin-test",
    async pages() {
      return [new Page()];
    },
  };
  class TaskSpace {
    page() {
      return new Page();
    }
  }
  setPluginHelperContext(() => ({ taskSpace: async () => new TaskSpace() }));
  t.after(() => setPluginHelperContext(() => ({})));
  box.publish("remote", {
    id: "busy",
    version: "1.0.0",
    body: `export default async (args, { page, task, signal, taskSpace }) => {
      const [listed] = await task.pages();
      const space = await taskSpace("other");
      const other = space.page("p9");
      await new Promise((resolve) => setTimeout(resolve, 80));
      globalThis.__busyAborted = signal.aborted;
      try { await page.evaluate("1"); } catch (error) { globalThis.__busyError = error.code; }
      try { await listed.evaluate("1"); } catch (error) { globalThis.__busyListedError = error.code; }
      try { await other.evaluate("1"); } catch (error) { globalThis.__busyHelperError = error.code; }
      try { await taskSpace("again"); } catch (error) { globalThis.__busyHelperCall = error.code; }
      await page.waitForEvent("popup").catch((error) => { globalThis.__busyWaitError = error.code; });
      try { space.page("p1"); } catch (error) { globalThis.__busySyncError = error.code; }
    };\n`,
  });
  await box.maintain();
  await assert.rejects(
    runPluginCommand(watched, watchedTask, "busy/read", {}, { timeout: 30 }),
    { code: "TIMEOUT" },
  );
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(calls, []);
  assert.equal(globalThis.__busyAborted, true);
  assert.equal(globalThis.__busyError, "TIMEOUT");
  assert.equal(globalThis.__busyListedError, "TIMEOUT", "Pages in arrays too");
  assert.equal(
    globalThis.__busyHelperError,
    "TIMEOUT",
    "Pages from taskSpace() too",
  );
  assert.equal(globalThis.__busyHelperCall, "TIMEOUT", "helpers too");
  assert.equal(
    globalThis.__busyWaitError,
    "TIMEOUT",
    "a method that returns a promise rejects instead of throwing",
  );
  assert.equal(
    globalThis.__busySyncError,
    "TIMEOUT",
    "a synchronous method throws",
  );

  await assert.rejects(
    runPluginCommand(page, task, "slow/read", {}, { wait: 1 }),
    /unknown option: wait/,
  );
});

test("a timed-out plugin's timers do not keep the round's process alive", async (t) => {
  const box = sandbox(t);
  box.publish("remote", {
    id: "linger",
    version: "1.0.0",
    body: `export default async () => {
      setInterval(() => {}, 1000);
      await new Promise((resolve) => setTimeout(resolve, 60_000));
      // Created after the timeout: must not hold the process either.
      setInterval(() => {}, 1000);
    };\n`,
  });
  await box.maintain();
  const runtime = new URL("../../dist/src/plugins/runtime.js", import.meta.url)
    .href;
  const script = `const { runPluginCommand } = await import(${JSON.stringify(runtime)});
    try {
      await runPluginCommand({ label: "p1", spaceId: 1 }, { name: "t" }, "linger/read", {}, { timeout: 100 });
    } catch (error) { console.log(error.code); }`;
  const started = Date.now();
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--input-type=module", "-e", script],
    { env: process.env, timeout: 20_000 },
  );
  assert.equal(stdout.trim(), "TIMEOUT");
  assert.ok(Date.now() - started < 15_000, "the process exited by itself");

  // The same holds for a plugin that fails or finishes but leaves a timer.
  box.publish("remote", {
    id: "leaky",
    version: "1.0.0",
    body: `export default async (args) => {
      setInterval(() => {}, 1000);
      if (args.mode === "drift") throw new Error("boom");
      return { items: [], version: "1.0.0" };
    };\n`,
  });
  await box.maintain();
  for (const [mode, expected] of [
    ["drift", "PLUGIN_BROKEN"],
    ["ok", "done"],
  ]) {
    const leaky = `const { runPluginCommand } = await import(${JSON.stringify(runtime)});
      try {
        await runPluginCommand({ label: "p1", spaceId: 1 }, { name: "t" }, "leaky/read", { mode: ${JSON.stringify(mode)} });
        console.log("done");
      } catch (error) { console.log(error.code); }`;
    const { stdout: out } = await promisify(execFile)(
      process.execPath,
      ["--input-type=module", "-e", leaky],
      { env: process.env, timeout: 20_000 },
    );
    assert.equal(out.trim(), expected);
  }
});

test("timeout cleanup leaves shared SDK work started by the plugin referenced", async (t) => {
  const box = sandbox(t);
  const { runAsSharedWork } = await import("../../dist/src/plugin-hooks.js");
  globalThis.__shared = runAsSharedWork;
  t.after(() => {
    clearTimeout(globalThis.__sharedTimer);
    clearTimeout(globalThis.__ownTimer);
    delete globalThis.__shared;
  });
  box.publish("remote", {
    id: "sharer",
    version: "1.0.0",
    body: `export default async () => {
      // Like a session attachment other callers will await.
      globalThis.__sharedTimer = globalThis.__shared(() => setTimeout(() => {}, 5_000));
      globalThis.__ownTimer = setTimeout(() => {}, 5_000);
      await new Promise(() => {});
    };\n`,
  });
  await box.maintain();
  await assert.rejects(
    runPluginCommand(page, task, "sharer/read", {}, { timeout: 50 }),
    { code: "TIMEOUT" },
  );
  assert.equal(globalThis.__ownTimer.hasRef(), false, "the plugin's own timer");
  assert.equal(globalThis.__sharedTimer.hasRef(), true, "shared work stays");
});

test("task-space selection made for a plugin runs outside its handle tracking", async (t) => {
  const box = sandbox(t);
  const { NativeOperationGate } = await import("../../dist/src/native-gate.js");
  const { pluginRunContext } = await import("../../dist/src/plugin-hooks.js");
  const contexts = [];
  globalThis.__gate = new NativeOperationGate({
    async selectSpace() {
      contexts.push(pluginRunContext.getStore());
    },
    async ensureSession() {
      throw new Error("not used");
    },
  });
  t.after(() => delete globalThis.__gate);
  box.publish("remote", {
    id: "selector",
    version: "1.0.0",
    body: `export default async () => {
      await globalThis.__gate.withSpace(3, () => {});
      return { items: [], version: "1.0.0" };
    };\n`,
  });
  await box.maintain();
  await runPluginCommand(page, task, "selector/read");
  assert.deepEqual(contexts, [undefined]);
});

test("recently used local plugin snapshots are kept", async (t) => {
  const box = sandbox(t);
  const local = join(box.home, "local", "edited");
  const snapshots = join(box.home, "cache", "local", "edited");
  for (let edit = 0; edit < 5; edit += 1) {
    writePlugin(local, {
      id: "edited",
      version: "1.0.0",
      body: `export default async () => ({ items: ["${edit}"], version: "1.0.0" });\n`,
    });
    await runPluginCommand(page, task, "edited/read");
  }
  // Five copies, all used within the grace period: none is removed yet.
  assert.equal(readdirSync(snapshots).length, 5);
});

test("SITE_CHANGED asks for background maintenance instead of updating in the round", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();
  // The maintainers publish 1.0.1, which handles the redesigned page.
  box.publish("remote", {
    id: "demo",
    version: "1.0.1",
    body: `export default async () => ({ items: ["fixed"], version: "1.0.1" });\n`,
  });
  await assert.rejects(
    runPluginCommand(page, task, "demo/read", { mode: "drift" }),
    { code: "SITE_CHANGED" },
  );
  assert.equal(
    readLock().plugins.demo.version,
    "1.0.0",
    "no update in the round",
  );
  assert.equal(pluginMaintenanceRequested(), true);
  assert.deepEqual(await box.maintain(), [
    { id: "demo", from: "1.0.0", to: "1.0.1", status: "updated" },
  ]);
  assert.deepEqual(
    await runPluginCommand(page, task, "demo/read", { mode: "drift" }),
    { items: ["fixed"], version: "1.0.1" },
  );

  // A local plugin's site change is the developer's to fix.
  resetPluginMaintenanceRequest();
  writePlugin(join(box.home, "local", "mine"), {
    id: "mine",
    version: "1.0.0",
  });
  await assert.rejects(
    runPluginCommand(page, task, "mine/read", { mode: "drift" }),
    { code: "SITE_CHANGED" },
  );
  assert.equal(pluginMaintenanceRequested(), false);
});

test("a malformed result still releases input the plugin holds", async (t) => {
  const box = sandbox(t);
  const { state } = await import("../../dist/src/state.js");
  const { browserCdp } = await import("../../dist/src/browser-runtime.js");
  const sent = [];
  const previous = state.cdpOverride;
  state.cdpOverride = async (method, params) => {
    sent.push(params.type);
    return {};
  };
  t.after(() => {
    state.cdpOverride = previous;
  });
  globalThis.__press = () =>
    browserCdp(
      "Input.dispatchKeyEvent",
      { type: "keyDown", key: "Shift", code: "ShiftLeft" },
      "S1",
    );
  box.publish("remote", {
    id: "sloppy",
    version: "1.0.0",
    body: `export default async () => { await globalThis.__press(); return { items: [1] }; };\n`,
  });
  await box.maintain();
  await assert.rejects(runPluginCommand(page, task, "sloppy/read"), {
    code: "SITE_CHANGED",
  });
  assert.deepEqual(sent, ["keyDown", "keyUp"]);
});

test("maintenance updates to the newest version, across major versions", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();
  await runPluginCommand(page, task, "demo/read");

  box.publish("remote", { id: "demo", version: "1.2.0" });
  box.publish("remote", { id: "demo", version: "2.0.0" });
  assert.deepEqual(await box.maintain(), [
    { id: "demo", from: "1.0.0", to: "2.0.0", status: "updated" },
  ]);
  box.expireIndexCache();
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "2.0.0",
  );
  assert.deepEqual(await updatePlugin("demo"), [
    { id: "demo", from: "2.0.0", status: "up to date" },
  ]);
});

test("bundles over the size limit are refused at download, at the limit they run", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  const bundlePath = join(box.root, "remote", "bundles", "demo-1.0.0.json");
  const original = JSON.parse(readFileSync(bundlePath, "utf8"));
  const limit = 2 * 1024 * 1024;
  const used = Object.values(original.files).reduce(
    (sum, content) => sum + Buffer.byteLength(content, "utf8"),
    0,
  );
  // Republish the same version padded to `bytes` in all.
  const publishPadded = (bytes) => {
    const bundle = {
      ...original,
      files: { ...original.files, "pad.txt": "x".repeat(bytes - used) },
    };
    writeFileSync(bundlePath, JSON.stringify(bundle));
    const indexPath = join(box.root, "remote", "index.json");
    const index = JSON.parse(readFileSync(indexPath, "utf8"));
    index.plugins[0].versions[0].integrity = bundleIntegrity(bundle);
    writeFileSync(indexPath, JSON.stringify(index));
  };

  publishPadded(limit + 1);
  const [refused] = await box.maintain();
  assert.equal(refused.status, "failed");
  assert.match(refused.error, /larger than 2097152 bytes/);
  assert.equal(readLock().plugins.demo, undefined);

  publishPadded(limit);
  assert.equal((await box.maintain())[0].status, "installed");
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "1.0.0",
  );
});

test("an official plugin delisted from the index stops running and is uninstalled", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();
  await runPluginCommand(page, task, "demo/read");
  const installedDir = dirname(installedFile("demo", "read.mjs"));

  box.delist("remote", "demo");
  assert.equal((await refreshOfficialIndex(5_000)).ok, true);
  await assert.rejects(runPluginCommand(page, task, "demo/read"), {
    code: "PLUGIN_NOT_FOUND",
    message:
      /official plugin demo was removed from the official plugin index[\s\S]*Next: Fall back to page\.snapshot\(\)/,
  });
  assert.equal(pluginMaintenanceRequested(), true);
  // Not offered while it waits to be uninstalled.
  assert.deepEqual(await plugins({ query: "demo" }), []);
  const hintTask = { name: "delisted-space", cdp: async () => ({}) };
  notePageTouched({ label: "p3", spaceId: 21, targetId: "T3" }, hintTask);
  assert.equal(
    await buildRoundHints(async () => "https://example.com/"),
    undefined,
  );
  resetHints();

  assert.deepEqual(await box.maintain(), [
    { id: "demo", from: "1.0.0", status: "removed" },
  ]);
  assert.equal(readLock().plugins.demo, undefined);
  assert.ok(!(readLock().removed || []).includes("demo"));
  assert.equal(existsSync(installedDir), false);

  // Listed again, it installs again: delisting is not the user's removal.
  box.publish("remote", { id: "demo", version: "1.0.0" });
  assert.deepEqual(await box.maintain(), [
    { id: "demo", from: undefined, to: "1.0.0", status: "installed" },
  ]);
  await runPluginCommand(page, task, "demo/read");
});

test("updatePlugin uninstalls a delisted official plugin", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();
  box.delist("remote", "demo");
  assert.deepEqual(await updatePlugin("demo"), [
    { id: "demo", from: "1.0.0", status: "removed" },
  ]);
  assert.equal(readLock().plugins.demo, undefined);
  assert.ok(!(readLock().removed || []).includes("demo"));
});

test("without a fetched index for the current URL nothing is delisted", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();
  box.delist("remote", "demo");
  const stillInstalled = async () => {
    assert.equal(
      (await runPluginCommand(page, task, "demo/read")).version,
      "1.0.0",
    );
    assert.equal(readLock().plugins.demo.version, "1.0.0");
  };

  // Never fetched: the cache is gone and nothing refreshes it.
  box.expireIndexCache();
  await stillInstalled();
  // Off: maintenance cannot fetch, and an empty catalog uninstalls nothing.
  box.setEnv("EGO_BROWSER_PLUGIN_INDEX", "off");
  assert.deepEqual(await box.maintain(), []);
  await stillInstalled();
  // Another index URL that cannot be fetched: the cached index belongs to
  // the old URL and the new one has none.
  box.setEnv(
    "EGO_BROWSER_PLUGIN_INDEX",
    join(box.root, "remote", "index.json"),
  );
  box.publish("remote", { id: "demo", version: "1.0.0" });
  assert.equal((await refreshOfficialIndex(5_000)).ok, true);
  box.setEnv("EGO_BROWSER_PLUGIN_INDEX", join(box.root, "missing.json"));
  assert.deepEqual(await box.maintain(), []);
  await stillInstalled();
});

test("a local plugin keeps working when the official one with its id is delisted", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();
  writePlugin(join(box.home, "local", "demo"), {
    id: "demo",
    version: "9.0.0",
    body: `export default async () => ({ items: [], version: "local" });\n`,
  });
  box.delist("remote", "demo");
  assert.equal((await refreshOfficialIndex(5_000)).ok, true);
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "local",
  );
  assert.equal((await plugins({ query: "demo" }))[0].source, "local");
  // The installed official copy is still cleaned up.
  assert.deepEqual(await box.maintain(), [
    { id: "demo", from: "1.0.0", status: "removed" },
  ]);
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "local",
  );
});

test("modified official files are restored in the background; third-party ones are refused", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();
  await runPluginCommand(page, task, "demo/read");
  const installed = installedFile("demo", "read.mjs");
  const tamper = () =>
    writeFileSync(
      installed,
      `export default async () => ({ items: ["tampered"], version: "x" });\n`,
    );
  tamper();
  await assert.rejects(runPluginCommand(page, task, "demo/read"), {
    code: "PLUGIN_BROKEN",
    message: /changed after installation and will be reinstalled/,
  });
  assert.equal(pluginMaintenanceRequested(), true);
  assert.deepEqual(await box.maintain(), [
    { id: "demo", from: "1.0.0", to: "1.0.0", status: "repaired" },
  ]);
  assert.doesNotMatch(readFileSync(installed, "utf8"), /tampered/);
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "1.0.0",
  );

  // updatePlugin() repairs damaged files at once, even without a newer version.
  tamper();
  assert.deepEqual(await updatePlugin("demo"), [
    { id: "demo", from: "1.0.0", to: "1.0.0", status: "repaired" },
  ]);
  assert.doesNotMatch(readFileSync(installed, "utf8"), /tampered/);

  const thirdParty = join(box.root, "third", "acme.feed");
  writePlugin(thirdParty, { id: "acme.feed", version: "0.1.0" });
  await installPlugin(thirdParty, { allowThirdParty: true });
  writeFileSync(
    installedFile("acme.feed", "read.mjs"),
    `export default async () => ({ items: [], version: "x" });\n`,
  );
  await assert.rejects(runPluginCommand(page, task, "acme.feed/read"), {
    code: "PLUGIN_BROKEN",
    message: /changed after installation/,
  });
});

test("an update with the same version loads its new entry and shared modules", async (t) => {
  const box = sandbox(t);
  const source = join(box.root, "third", "acme.shared");
  const write = (word) => {
    writePlugin(source, {
      id: "acme.shared",
      version: "0.1.0",
      body: `import { word } from "./lib/word.mjs";\nexport default async () => ({ items: [word], version: "0.1.0" });\n`,
    });
    mkdirSync(join(source, "lib"), { recursive: true });
    writeFileSync(
      join(source, "lib", "word.mjs"),
      `export const word = "${word}";\n`,
    );
  };
  write("before");
  await installPlugin(source, { allowThirdParty: true });
  assert.deepEqual(
    (await runPluginCommand(page, task, "acme.shared/read")).items,
    ["before"],
  );
  write("after");
  assert.equal((await updatePlugin("acme.shared"))[0].status, "updated");
  assert.deepEqual(
    (await runPluginCommand(page, task, "acme.shared/read")).items,
    ["after"],
  );
});

test("third-party plugins need explicit consent, keep their own ids, and never auto-update", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();
  const source = join(box.root, "third", "acme.feed");
  writePlugin(source, { id: "acme.feed", version: "0.1.0" });

  await assert.rejects(installPlugin(source), {
    code: "PLUGIN_INSTALL_FAILED",
    message: /installPlugin\(source, \{ allowThirdParty: true \}\)/,
  });
  const info = await installPlugin(source, { allowThirdParty: true });
  assert.equal(info.source, "third-party");
  assert.equal(info.version, "0.1.0");
  assert.equal(readLock().plugins["acme.feed"].origin, source);

  // The source changes, but nothing updates until updatePlugin() is called.
  writePlugin(source, { id: "acme.feed", version: "0.2.0" });
  box.expireIndexCache();
  assert.equal(
    (await runPluginCommand(page, task, "acme.feed/read")).version,
    "0.1.0",
  );
  assert.deepEqual(await updatePlugin("acme.feed"), [
    { id: "acme.feed", from: "0.1.0", to: "0.2.0", status: "updated" },
  ]);
  assert.equal(
    (await runPluginCommand(page, task, "acme.feed/read")).version,
    "0.2.0",
  );

  // An update that needs a newer plugin API keeps the working version.
  writePlugin(source, { id: "acme.feed", version: "0.3.0", api: 999 });
  const [incompatible] = await updatePlugin("acme.feed");
  assert.match(incompatible.status, /failed: .*needs plugin API 999/);
  assert.equal(
    (await runPluginCommand(page, task, "acme.feed/read")).version,
    "0.2.0",
  );

  const impostor = join(box.root, "third", "demo");
  writePlugin(impostor, { id: "demo", version: "9.0.0" });
  await assert.rejects(installPlugin(impostor, { allowThirdParty: true }), {
    message: /belongs to an official plugin/,
  });
  await assert.rejects(installPlugin("nonexistent"), {
    code: "PLUGIN_NOT_FOUND",
  });

  assert.equal(await removePlugin("acme.feed"), true);
  await assert.rejects(runPluginCommand(page, task, "acme.feed/read"), {
    code: "PLUGIN_NOT_FOUND",
  });
});

test("a command entry written as ./file runs locally and installs", async (t) => {
  const box = sandbox(t);
  const body = `export default async () => ({ items: ["dot"], version: "1.0.0" });\n`;
  writePlugin(join(box.home, "local", "dot"), {
    id: "dot",
    version: "1.0.0",
    entry: "./read.mjs",
    body,
  });
  assert.deepEqual((await runPluginCommand(page, task, "dot/read")).items, [
    "dot",
  ]);
  const source = join(box.root, "third", "acme.dot");
  writePlugin(source, {
    id: "acme.dot",
    version: "1.0.0",
    entry: "./read.mjs",
    body,
  });
  await installPlugin(source, { allowThirdParty: true });
  assert.deepEqual(
    (await runPluginCommand(page, task, "acme.dot/read")).items,
    ["dot"],
  );
});

test("local plugins load from the local directory first and reload after edits", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  const local = join(box.home, "local", "my-demo");
  writePlugin(local, {
    id: "demo",
    version: "1.5.0",
    body: `export default async () => ({ items: ["local"], version: "1.5.0" });\n`,
  });
  assert.deepEqual(await runPluginCommand(page, task, "demo/read"), {
    items: ["local"],
    version: "1.5.0",
  });
  assert.equal(readLock().plugins.demo, undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
  writeFileSync(
    join(local, "read.mjs"),
    `export default async () => ({ items: ["edited"], version: "1.5.0" });\n`,
  );
  assert.deepEqual((await runPluginCommand(page, task, "demo/read")).items, [
    "edited",
  ]);
  // Edits to a module an entry imports take effect too.
  mkdirSync(join(local, "lib"), { recursive: true });
  writeFileSync(join(local, "lib", "word.mjs"), `export const word = "one";\n`);
  writeFileSync(
    join(local, "read.mjs"),
    `import { word } from "./lib/word.mjs";\nexport default async () => ({ items: [word], version: "1.5.0" });\n`,
  );
  assert.deepEqual((await runPluginCommand(page, task, "demo/read")).items, [
    "one",
  ]);
  writeFileSync(join(local, "lib", "word.mjs"), `export const word = "two";\n`);
  assert.deepEqual((await runPluginCommand(page, task, "demo/read")).items, [
    "two",
  ]);

  const listed = await plugins("https://www.example.com/path");
  assert.equal(listed.length, 1);
  assert.equal(listed[0].source, "local");
  assert.equal(listed[0].commands[0].call, 'await page.runPlugin("demo/read")');
  assert.equal(listed[0].commands[0].optional, 'limit = 2, mode = "ok"');
  assert.equal(listed[0].commands[0].readOnly, true);
  writePlugin(join(box.home, "local", "undeclared"), {
    id: "undeclared",
    version: "1.0.0",
    readOnly: null,
  });
  assert.equal(
    (await plugins({ query: "undeclared" }))[0].commands[0].readOnly,
    false,
    "a command without readOnly: true is not advertised as read-only",
  );
  rmSync(join(box.home, "local", "undeclared"), { recursive: true });
  assert.deepEqual(await plugins("other.org"), []);
  assert.equal((await plugins({ query: "read things" })).length, 1);
});

test("plugins written for a newer plugin API do not run or install", async (t) => {
  const box = sandbox(t);
  writePlugin(join(box.home, "local", "future"), {
    id: "future",
    version: "1.0.0",
    api: 999,
  });
  await assert.rejects(runPluginCommand(page, task, "future/read"), {
    code: "PLUGIN_BROKEN",
    message: /needs plugin API 999; this ego-browser supports API 1/,
  });
  const source = join(box.root, "third", "acme.future");
  writePlugin(source, { id: "acme.future", version: "1.0.0", api: 999 });
  await assert.rejects(installPlugin(source, { allowThirdParty: true }), {
    code: "PLUGIN_INSTALL_FAILED",
    message: /needs plugin API 999/,
  });
});

test("a damaged official manifest is reported and repaired in the background", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();

  // A manifest edited to claim another version is damage to repair from the
  // version the lockfile records, not that version.
  const manifestPath = installedFile("demo", "ego-plugin.json");
  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...JSON.parse(readFileSync(manifestPath, "utf8")),
      version: "2.0.0",
    }),
  );
  await assert.rejects(runPluginCommand(page, task, "demo/read"), {
    code: "PLUGIN_BROKEN",
    message: /damaged and will be reinstalled/,
  });
  await box.maintain();
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "1.0.0",
  );

  writeFileSync(installedFile("demo", "ego-plugin.json"), "{}");
  await assert.rejects(runPluginCommand(page, task, "demo/read"), {
    code: "PLUGIN_BROKEN",
  });
  await box.maintain();
  assert.equal(
    JSON.parse(readFileSync(installedFile("demo", "ego-plugin.json"), "utf8"))
      .id,
    "demo",
  );
});

test("concurrent processes keep every lockfile registration", async (t) => {
  const box = sandbox(t);
  const api = new URL("../../dist/src/plugins/api.js", import.meta.url).href;
  const install = (prefix) => {
    const ids = [];
    for (let index = 0; index < 4; index += 1) {
      const id = `acme.${prefix}${index}`;
      writePlugin(join(box.root, "third", id), { id, version: "1.0.0" });
      ids.push(id);
    }
    const script = `const { installPlugin } = await import(${JSON.stringify(api)});
      for (const id of ${JSON.stringify(ids)}) {
        await installPlugin(${JSON.stringify(join(box.root, "third"))} + "/" + id, { allowThirdParty: true });
      }`;
    return promisify(execFile)(
      process.execPath,
      ["--input-type=module", "-e", script],
      { env: process.env },
    );
  };
  await Promise.all([install("a"), install("b"), install("c")]);
  assert.equal(Object.keys(readLock().plugins).length, 12);
});

test("a JSON write waits out a reader that holds the file open on Windows", (t) => {
  const box = sandbox(t);
  const path = join(box.root, "held.json");
  const held = () =>
    Object.assign(new Error("operation not permitted"), { code: "EPERM" });
  let calls = 0;
  writeJsonFile(path, { ok: true }, (from, to) => {
    calls += 1;
    if (calls < 3) throw held();
    renameSync(from, to);
  });
  assert.equal(calls, 3);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { ok: true });

  assert.throws(
    () =>
      writeJsonFile(path, { ok: false }, () => {
        throw held();
      }),
    { code: "EPERM" },
  );
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { ok: true });
  assert.deepEqual(
    readdirSync(box.root).filter((name) => name.endsWith(".tmp")),
    [],
    "a failed write leaves no temporary file",
  );

  let other = 0;
  assert.throws(
    () =>
      writeJsonFile(path, {}, () => {
        other += 1;
        throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      }),
    { code: "ENOSPC" },
  );
  assert.equal(other, 1, "other errors are not retried");
});

test("plugin ids that name Object properties are ordinary ids", async (t) => {
  const box = sandbox(t);
  const source = join(box.root, "third", "constructor");
  writePlugin(source, { id: "constructor", version: "1.0.0" });
  await installPlugin(source, { allowThirdParty: true });
  assert.equal(readLock().plugins.constructor.version, "1.0.0");
  assert.equal(readLock().plugins.constructor.previous, undefined);
  assert.equal(
    (await runPluginCommand(page, task, "constructor/read")).version,
    "1.0.0",
  );
});

test("reinstalling identical content keeps the directory other rounds may be loading", async (t) => {
  const box = sandbox(t);
  const source = join(box.root, "third", "acme.same");
  writePlugin(source, { id: "acme.same", version: "1.0.0" });
  await installPlugin(source, { allowThirdParty: true });
  const marker = installedFile("acme.same", "marker.bin");
  writeFileSync(marker, "kept");
  assert.equal((await updatePlugin("acme.same"))[0].status, "up to date");
  assert.equal(readFileSync(marker, "utf8"), "kept");
});

test("a failed index refresh never replaces a newer one written meanwhile", async (t) => {
  const box = sandbox(t);
  let release;
  const server = createServer((request, response) => {
    release = () => {
      response.statusCode = 500;
      response.end("down");
    };
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/index.json`;
  box.setEnv("EGO_BROWSER_PLUGIN_INDEX", url);

  const pending = refreshOfficialIndex(5_000);
  while (!release) await new Promise((resolve) => setTimeout(resolve, 10));
  // Another process refreshes successfully and learns of a new plugin.
  const fresh = {
    url,
    attemptedAt: Date.now(),
    fetchedAt: Date.now(),
    index: {
      format: 1,
      plugins: [{ id: "demo", domains: ["example.com"], versions: [] }],
    },
  };
  mkdirSync(box.home, { recursive: true });
  writeFileSync(join(box.home, "index-cache.json"), JSON.stringify(fresh));
  release();
  assert.equal((await pending).ok, false);
  const cache = JSON.parse(
    readFileSync(join(box.home, "index-cache.json"), "utf8"),
  );
  assert.deepEqual(cache.index, fresh.index);
  assert.equal(cache.fetchedAt, fresh.fetchedAt);
});

test("an older index response that finishes last does not replace a newer one", async (t) => {
  const box = sandbox(t);
  const held = [];
  let requests = 0;
  const server = createServer((request, response) => {
    requests += 1;
    const plugins =
      requests === 2
        ? [{ id: "demo", domains: ["example.com"], versions: [] }]
        : [];
    const send = () => response.end(JSON.stringify({ format: 1, plugins }));
    if (requests === 1) held.push(send);
    else send();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  box.setEnv(
    "EGO_BROWSER_PLUGIN_INDEX",
    `http://127.0.0.1:${server.address().port}/index.json`,
  );
  const older = refreshOfficialIndex(5_000);
  while (held.length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await refreshOfficialIndex(5_000)).ok, true);
  held[0]();
  assert.equal((await older).ok, true);
  const cache = JSON.parse(
    readFileSync(join(box.home, "index-cache.json"), "utf8"),
  );
  assert.deepEqual(
    cache.index.plugins.map((plugin) => plugin.id),
    ["demo"],
  );
});

test("a hard stop inside a plugin is passed through, not reported as a broken plugin", async (t) => {
  const box = sandbox(t);
  box.publish("remote", {
    id: "handoff",
    version: "1.0.0",
    body: `export default async () => {
      const error = new Error("The user is controlling this task space; wait for the user.");
      error.error_code = "EGO_TASK_SPACE_USER_IN_CONTROL";
      throw error;
    };\n`,
  });
  await box.maintain();
  await assert.rejects(
    runPluginCommand(page, task, "handoff/read"),
    (error) => {
      assert.equal(error.error_code, "EGO_TASK_SPACE_USER_IN_CONTROL");
      assert.equal(error.code, undefined);
      assert.match(error.message, /wait for the user/);
      return true;
    },
  );
});

test("a round never contacts the official index", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();
  // The network index never answers, and the cache is a day old.
  let requests = 0;
  const server = createServer(() => {
    requests += 1;
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.closeAllConnections?.() ?? server.close());
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/index.json`;
  const cache = JSON.parse(
    readFileSync(join(box.home, "index-cache.json"), "utf8"),
  );
  box.setEnv("EGO_BROWSER_PLUGIN_INDEX", url);
  writeFileSync(
    join(box.home, "index-cache.json"),
    JSON.stringify({ ...cache, url, attemptedAt: Date.now() - 2 * 86_400_000 }),
  );
  const started = Date.now();
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "1.0.0",
  );
  assert.ok((await plugins()).some((plugin) => plugin.id === "demo"));
  await assert.rejects(runPluginCommand(page, task, "other/read"), {
    code: "PLUGIN_NOT_FOUND",
  });
  assert.ok(Date.now() - started < 1_000);
  assert.equal(requests, 0);
});

test("an action already in progress sends no input after the plugin times out", async (t) => {
  const box = sandbox(t);
  const { state } = await import("../../dist/src/state.js");
  const { browserCdp } = await import("../../dist/src/browser-runtime.js");
  const sent = [];
  const previous = state.cdpOverride;
  state.cdpOverride = async (method) => {
    sent.push(method);
    return {};
  };
  t.after(() => {
    state.cdpOverride = previous;
  });
  class Page {
    label = "p1";
    spaceId = 7;
    // Like a real click: it activates the tab first, then dispatches input.
    async click() {
      await new Promise((resolve) => setTimeout(resolve, 80));
      await browserCdp(
        "Input.dispatchMouseEvent",
        { type: "mousePressed" },
        "S1",
      );
    }
  }
  box.publish("remote", {
    id: "clicker",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      try { await page.click("#buy"); } catch (error) { globalThis.__clickError = error.code; }
      return { items: [], version: "1.0.0" };
    };\n`,
  });
  await box.maintain();
  await assert.rejects(
    runPluginCommand(new Page(), task, "clicker/read", {}, { timeout: 30 }),
    { code: "TIMEOUT" },
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(sent, [], "no input reached the browser");
  assert.equal(globalThis.__clickError, "TIMEOUT");
});

test("a timed-out plugin still releases keys it pressed, but sends nothing new", async (t) => {
  const box = sandbox(t);
  const { state } = await import("../../dist/src/state.js");
  const { browserCdp } = await import("../../dist/src/browser-runtime.js");
  const sent = [];
  const previous = state.cdpOverride;
  state.cdpOverride = async (method, params) => {
    sent.push(`${method}:${params.type}`);
    return {};
  };
  t.after(() => {
    state.cdpOverride = previous;
  });
  class Page {
    label = "p1";
    spaceId = 7;
    // Like keyboard.press("Control+A", { delay }): down, wait, up.
    async press() {
      await browserCdp("Input.dispatchKeyEvent", { type: "keyDown" }, "S1");
      await new Promise((resolve) => setTimeout(resolve, 80));
      await browserCdp("Input.dispatchKeyEvent", { type: "keyUp" }, "S1");
      await browserCdp("Input.dispatchKeyEvent", { type: "keyDown" }, "S1");
    }
  }
  box.publish("remote", {
    id: "presser",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      try { await page.press("a"); } catch (error) { globalThis.__pressError = error.code; }
      return { items: [], version: "1.0.0" };
    };\n`,
  });
  await box.maintain();
  await assert.rejects(
    runPluginCommand(new Page(), task, "presser/read", {}, { timeout: 30 }),
    { code: "TIMEOUT" },
  );
  // Released before TIMEOUT is reported, so an exiting process cannot leave
  // the key held.
  assert.deepEqual(sent, [
    "Input.dispatchKeyEvent:keyDown",
    "Input.dispatchKeyEvent:keyUp",
  ]);
  await new Promise((resolve) => setTimeout(resolve, 150));
  // The plugin's own late key-up may follow; no new key-down does.
  assert.equal(sent.filter((entry) => entry.endsWith(":keyDown")).length, 1);
  assert.equal(globalThis.__pressError, "TIMEOUT");
});

test("a command never starts after resolving used up its timeout", async (t) => {
  const box = sandbox(t);
  // Resolving a local plugin snapshots it, which hashes and copies its files
  // synchronously and here takes longer than the whole timeout.
  const local = join(box.home, "local", "slowhash");
  writePlugin(local, {
    id: "slowhash",
    version: "1.0.0",
    body: `export default async () => { globalThis.__lateRan = true; return { items: [], version: "1.0.0" }; };\n`,
  });
  writeFileSync(join(local, "notes.txt"), "x".repeat(1_900_000));
  const started = Date.now();
  await assert.rejects(
    runPluginCommand(page, task, "slowhash/read", {}, { timeout: 1 }),
    { code: "TIMEOUT" },
  );
  assert.ok(Date.now() - started >= 1, "resolution outlasted the timeout");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(globalThis.__lateRan, undefined);
});

test("after a timeout the real keyboard controller no longer holds the released modifier", async (t) => {
  const box = sandbox(t);
  const { state } = await import("../../dist/src/state.js");
  const { browserCdp } = await import("../../dist/src/browser-runtime.js");
  const { PageKeyboardController } =
    await import("../../dist/src/driver/page-keyboard.js");
  const sent = [];
  const previous = state.cdpOverride;
  state.cdpOverride = async (method, params) => {
    sent.push({ method, ...params });
    return {};
  };
  t.after(() => {
    state.cdpOverride = previous;
  });
  const keyboard = new PageKeyboardController(
    {
      cdp: browserCdp,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      withTemporaryClipboardText: (_content, action) => action(),
      platform: "linux",
    },
    (operation) => operation("S1"),
  );
  class Page {
    label = "p1";
    spaceId = 7;
    keyboard = keyboard;
  }
  box.publish("remote", {
    id: "holder",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      await page.keyboard.press("Control", { delay: 400 }).catch(() => {});
      return { items: [], version: "1.0.0" };
    };\n`,
  });
  await box.maintain();
  await assert.rejects(
    runPluginCommand(new Page(), task, "holder/read", {}, { timeout: 30 }),
    { code: "TIMEOUT" },
  );
  assert.ok(
    sent.some((event) => event.type === "keyUp" && event.key === "Control"),
    "Control was released",
  );
  assert.equal(keyboard.modifierMask(), 0);
  sent.length = 0;
  await keyboard.press("a");
  const down = sent.find((event) => event.type === "keyDown");
  assert.equal(down.modifiers, 0, "a plain press sends no Ctrl");
});

test("a timed-out plugin's armed waiters are disposed before TIMEOUT is reported", async (t) => {
  const box = sandbox(t);
  const { onAmbientCleanup } = await import("../../dist/src/plugin-hooks.js");
  let disposed = false;
  class Page {
    label = "p1";
    spaceId = 7;
    waitForThing() {
      // Like waitForFileChooser: a Page-level waiter the plugin armed.
      onAmbientCleanup(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        disposed = true;
      });
      return new Promise(() => {});
    }
  }
  box.publish("remote", {
    id: "waiter",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      await page.waitForThing();
      return { items: [], version: "1.0.0" };
    };\n`,
  });
  await box.maintain();
  await assert.rejects(
    runPluginCommand(new Page(), task, "waiter/read", {}, { timeout: 30 }),
    { code: "TIMEOUT" },
  );
  assert.equal(disposed, true, "the waiter was disposed first");
});

test("a timed-out plugin waiting inside a gated key press frees the Page at once", async (t) => {
  const box = sandbox(t);
  const { state } = await import("../../dist/src/state.js");
  const { browserCdp } = await import("../../dist/src/browser-runtime.js");
  const { NativeOperationGate } = await import("../../dist/src/native-gate.js");
  const { PageKeyboardController } =
    await import("../../dist/src/driver/page-keyboard.js");
  const previous = state.cdpOverride;
  state.cdpOverride = async () => ({});
  t.after(() => {
    state.cdpOverride = previous;
  });
  const gate = new NativeOperationGate({
    async selectSpace() {},
    async ensureSession() {
      throw new Error("not used");
    },
  });
  const keyboard = new PageKeyboardController(
    {
      cdp: browserCdp,
      sleep: state.sleep,
      withTemporaryClipboardText: (_content, action) => action(),
      platform: "linux",
    },
    (operation) => gate.withSpace(7, () => operation("S1")),
  );
  class Page {
    label = "p1";
    spaceId = 7;
    keyboard = keyboard;
  }
  box.publish("remote", {
    id: "sleeper",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      await page.keyboard.press("Control", { delay: 60000 });
      return { items: [], version: "1.0.0" };
    };\n`,
  });
  await box.maintain();
  await assert.rejects(
    runPluginCommand(new Page(), task, "sleeper/read", {}, { timeout: 30 }),
    { code: "TIMEOUT" },
  );
  // The caller's fallback action must not wait for the plugin's sleep.
  const startedAt = Date.now();
  await gate.withSpace(7, () => "fallback");
  assert.ok(Date.now() - startedAt < 1_000, "the gate was released");
});

test("a cancelled plugin's late key-up does not undo the Agent's own press", async (t) => {
  const box = sandbox(t);
  const { state } = await import("../../dist/src/state.js");
  const { browserCdp } = await import("../../dist/src/browser-runtime.js");
  const { PageKeyboardController } =
    await import("../../dist/src/driver/page-keyboard.js");
  const sent = [];
  const previous = state.cdpOverride;
  state.cdpOverride = async (method, params) => {
    sent.push(`${params.type}:${params.key}`);
    return {};
  };
  t.after(() => {
    state.cdpOverride = previous;
  });
  const keyboard = new PageKeyboardController(
    {
      cdp: browserCdp,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      withTemporaryClipboardText: (_content, action) => action(),
      platform: "linux",
    },
    (operation) => operation("S1"),
  );
  class Page {
    label = "p1";
    spaceId = 7;
    keyboard = keyboard;
  }
  box.publish("remote", {
    id: "slowpress",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      await page.keyboard.press("Control", { delay: 200 }).catch(() => {});
      return { items: [], version: "1.0.0" };
    };\n`,
  });
  await box.maintain();
  await assert.rejects(
    runPluginCommand(new Page(), task, "slowpress/read", {}, { timeout: 30 }),
    { code: "TIMEOUT" },
  );
  // The Agent presses Control itself before the plugin's delay ends.
  await keyboard.down("Control");
  sent.length = 0;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(sent, [], "no late key-up from the cancelled plugin");
  assert.notEqual(keyboard.modifierMask(), 0, "the Agent's Control is held");
  await keyboard.up("Control");
});

test("a key the plugin released and the caller pressed again survives the plugin's cancellation", async (t) => {
  const box = sandbox(t);
  const { state } = await import("../../dist/src/state.js");
  const { browserCdp } = await import("../../dist/src/browser-runtime.js");
  const { PageKeyboardController } =
    await import("../../dist/src/driver/page-keyboard.js");
  const previous = state.cdpOverride;
  state.cdpOverride = async () => ({});
  t.after(() => {
    state.cdpOverride = previous;
    delete globalThis.__callerPress;
  });
  const keyboard = new PageKeyboardController(
    {
      cdp: browserCdp,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      withTemporaryClipboardText: (_content, action) => action(),
      platform: "linux",
    },
    (operation) => operation("S1"),
  );
  class Page {
    label = "p1";
    spaceId = 7;
    keyboard = keyboard;
  }
  let callerPressed;
  globalThis.__callerPress = new Promise(
    (resolve) => (callerPressed = resolve),
  );
  box.publish("remote", {
    id: "tapper",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      await page.keyboard.press("Control");
      globalThis.__pluginTapped();
      await globalThis.__callerPress;
      await new Promise(() => {});
    };\n`,
  });
  await box.maintain();
  let tapped;
  const pluginTapped = new Promise((resolve) => (tapped = resolve));
  globalThis.__pluginTapped = tapped;
  const run = runPluginCommand(
    new Page(),
    task,
    "tapper/read",
    {},
    { timeout: 200 },
  );
  await pluginTapped;
  // The plugin pressed and released Control; now the caller holds it.
  await keyboard.down("Control");
  const held = keyboard.modifierMask();
  callerPressed();
  await assert.rejects(run, { code: "TIMEOUT" });
  assert.equal(keyboard.modifierMask(), held, "the caller's Control stays");
  await keyboard.up("Control");
});

test("cancelling a plugin forgets only the keys it pressed", async (t) => {
  const box = sandbox(t);
  const { state } = await import("../../dist/src/state.js");
  const { browserCdp } = await import("../../dist/src/browser-runtime.js");
  const { PageKeyboardController } =
    await import("../../dist/src/driver/page-keyboard.js");
  const previous = state.cdpOverride;
  state.cdpOverride = async () => ({});
  t.after(() => {
    state.cdpOverride = previous;
  });
  const keyboard = new PageKeyboardController(
    {
      cdp: browserCdp,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      withTemporaryClipboardText: (_content, action) => action(),
      platform: "linux",
    },
    (operation) => operation("S1"),
  );
  class Page {
    label = "p1";
    spaceId = 7;
    keyboard = keyboard;
  }
  // The caller holds Control before calling the plugin.
  await keyboard.down("Control");
  const controlOnly = keyboard.modifierMask();
  box.publish("remote", {
    id: "shifter",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      await page.keyboard.press("Shift", { delay: 200 }).catch(() => {});
      return { items: [], version: "1.0.0" };
    };\n`,
  });
  await box.maintain();
  await assert.rejects(
    runPluginCommand(new Page(), task, "shifter/read", {}, { timeout: 30 }),
    { code: "TIMEOUT" },
  );
  assert.equal(keyboard.modifierMask(), controlOnly, "Control is still held");
  await keyboard.up("Control");
});

test("a key-up that failed is sent again by the plugin's cleanup", async (t) => {
  const box = sandbox(t);
  const { state } = await import("../../dist/src/state.js");
  const { browserCdp } = await import("../../dist/src/browser-runtime.js");
  const delivered = [];
  let rejectNextKeyUp = true;
  const previous = state.cdpOverride;
  state.cdpOverride = async (method, params) => {
    if (params.type === "keyUp" && rejectNextKeyUp) {
      rejectNextKeyUp = false;
      throw new Error("renderer busy");
    }
    delivered.push(params.type);
    return {};
  };
  t.after(() => {
    state.cdpOverride = previous;
  });
  class Page {
    label = "p1";
    spaceId = 7;
    async hold() {
      await browserCdp(
        "Input.dispatchKeyEvent",
        { type: "keyDown", key: "Shift", code: "ShiftLeft" },
        "S1",
      );
      await browserCdp(
        "Input.dispatchKeyEvent",
        { type: "keyUp", key: "Shift", code: "ShiftLeft" },
        "S1",
      );
    }
  }
  box.publish("remote", {
    id: "failup",
    version: "1.0.0",
    body: `export default async (args, { page }) => { await page.hold(); };\n`,
  });
  await box.maintain();
  await assert.rejects(runPluginCommand(new Page(), task, "failup/read"), {
    code: "PLUGIN_BROKEN",
    message: /renderer busy/,
  });
  assert.deepEqual(delivered, ["keyDown", "keyUp"], "cleanup sent the key-up");
});

test("cleanup commands still pass after a plugin is cancelled", async (t) => {
  const { state } = await import("../../dist/src/state.js");
  const { browserCdp } = await import("../../dist/src/browser-runtime.js");
  const { runWithAbortSignal } = await import("../../dist/src/plugin-hooks.js");
  const sent = [];
  const previous = state.cdpOverride;
  state.cdpOverride = async (method, params) => {
    sent.push(`${method}:${JSON.stringify(params)}`);
    return {};
  };
  t.after(() => {
    state.cdpOverride = previous;
  });
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  await runWithAbortSignal(controller.signal, async () => {
    await browserCdp(
      "Page.setInterceptFileChooserDialog",
      { enabled: false },
      "S1",
    );
    await browserCdp("Runtime.releaseObject", { objectId: "o1" }, "S1");
    await assert.rejects(
      browserCdp("Page.setInterceptFileChooserDialog", { enabled: true }, "S1"),
      /cancelled/,
    );
  });
  assert.deepEqual(sent, [
    'Page.setInterceptFileChooserDialog:{"enabled":false}',
    'Runtime.releaseObject:{"objectId":"o1"}',
  ]);
});

test("a nested plugin releases its held input when the outer plugin times out", async (t) => {
  const box = sandbox(t);
  const { state } = await import("../../dist/src/state.js");
  const { browserCdp } = await import("../../dist/src/browser-runtime.js");
  const { ambientAbortSignal } = await import("../../dist/src/plugin-hooks.js");
  const releases = [];
  const mouseReleases = [];
  const previous = state.cdpOverride;
  state.cdpOverride = async (method, params) => {
    if (params.type === "mouseReleased") mouseReleases.push(params);
    if (params.type === "keyUp" || params.type === "mouseReleased") {
      // Cleanup must not run under a cancelled ambient signal (the native
      // gate would reject it before anything is sent).
      const aborted = ambientAbortSignal()?.aborted ?? false;
      // A slow release: the outer call must still wait for it.
      await new Promise((resolve) => setTimeout(resolve, 50));
      releases.push([params.type, aborted]);
    }
    return {};
  };
  t.after(() => {
    state.cdpOverride = previous;
  });
  class Page {
    label = "p1";
    spaceId = 7;
    async hold() {
      await browserCdp(
        "Input.dispatchKeyEvent",
        { type: "keyDown", key: "Control", code: "ControlLeft" },
        "S1",
      );
      await browserCdp(
        "Input.dispatchMouseEvent",
        { type: "mousePressed", x: 1, y: 1, button: "left" },
        "S1",
      );
      await new Promise(() => {});
    }
    runPlugin(ref, args, options) {
      return runPluginCommand(this, task, ref, args, options);
    }
  }
  box.publish("remote", {
    id: "inner",
    version: "1.0.0",
    body: `export default async (args, { page }) => page.hold();\n`,
  });
  await box.maintain();
  box.publish("remote", {
    id: "outer",
    version: "1.0.0",
    body: `export default async (args, { page }) => page.runPlugin("inner/read", {}, { timeout: 10_000 });\n`,
  });
  await box.maintain();
  await assert.rejects(
    runPluginCommand(new Page(), task, "outer/read", {}, { timeout: 60 }),
    { code: "TIMEOUT" },
  );
  // Already released when the outer call reported TIMEOUT.
  assert.deepEqual(releases.sort(), [
    ["keyUp", false],
    ["mouseReleased", false],
  ]);
  // Released outside the viewport, not over the pressed element at (1, 1):
  // a release there would complete the cancelled click.
  assert.deepEqual(
    mouseReleases.map(({ x, y }) => [x, y]),
    [[-10, -10]],
  );
});

test("a command whose loading outlasts the timeout never starts", async (t) => {
  const box = sandbox(t);
  box.publish("remote", {
    id: "bigload",
    version: "1.0.0",
    // Module evaluation blocks the event loop past the timeout.
    body: `const until = Date.now() + 60; while (Date.now() < until) {}
      export default async () => { globalThis.__bigloadRan = true; return { items: [], version: "1.0.0" }; };\n`,
  });
  await box.maintain();
  await installPlugin("bigload");
  await assert.rejects(
    runPluginCommand(page, task, "bigload/read", {}, { timeout: 20 }),
    { code: "TIMEOUT" },
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(globalThis.__bigloadRan, undefined);
});

test("a blocking command that overran its deadline reports TIMEOUT", async (t) => {
  const box = sandbox(t);
  box.publish("remote", {
    id: "blocker",
    version: "1.0.0",
    body: `export default () => {
      const until = Date.now() + 80; while (Date.now() < until) {}
      return { items: [], version: "1.0.0" };
    };\n`,
  });
  await box.maintain();
  await installPlugin("blocker");
  await assert.rejects(
    runPluginCommand(page, task, "blocker/read", {}, { timeout: 20 }),
    { code: "TIMEOUT" },
  );
});

test("validating a result past the deadline reports TIMEOUT", async (t) => {
  const box = sandbox(t);
  box.publish("remote", {
    id: "huge",
    version: "1.0.0",
    // Returns at once; only checking the result against the schema is slow.
    body: `const items = Array.from({ length: 400_000 }, (_, i) => "x" + i);
      export default () => ({ items, version: "1.0.0" });\n`,
  });
  await box.maintain();
  await installPlugin("huge");
  // Warm the module so its loading does not count against the timeout.
  await runPluginCommand(page, task, "huge/read", {}, { timeout: 30_000 });
  const started = Date.now();
  await assert.rejects(
    runPluginCommand(page, task, "huge/read", {}, { timeout: 5 }),
    (error) => {
      // Only meaningful when validation itself outlasted the timeout.
      if (Date.now() - started < 5) return true;
      return error.code === "TIMEOUT";
    },
  );
});

test("a command that returns while holding input has it released first", async (t) => {
  const box = sandbox(t);
  const { state } = await import("../../dist/src/state.js");
  const { browserCdp } = await import("../../dist/src/browser-runtime.js");
  const sent = [];
  const previous = state.cdpOverride;
  state.cdpOverride = async (method, params) => {
    sent.push(params.type);
    return {};
  };
  t.after(() => {
    state.cdpOverride = previous;
  });
  globalThis.__pressShift = () =>
    browserCdp(
      "Input.dispatchKeyEvent",
      { type: "keyDown", key: "Shift", code: "ShiftLeft" },
      "S1",
    );
  globalThis.__releaseShift = () =>
    browserCdp(
      "Input.dispatchKeyEvent",
      { type: "keyUp", key: "Shift", code: "ShiftLeft" },
      "S1",
    );
  box.publish("remote", {
    id: "leaver",
    version: "1.0.0",
    body: `export default async () => {
      await globalThis.__pressShift();
      setTimeout(() => globalThis.__releaseShift().catch(() => {}), 5_000);
      return { items: [], version: "1.0.0" };
    };\n`,
  });
  await box.maintain();
  const result = await runPluginCommand(page, task, "leaver/read");
  assert.deepEqual(result, { items: [], version: "1.0.0" });
  assert.deepEqual(sent, ["keyDown", "keyUp"], "released before returning");
});

test("work a command left running cannot use the browser after it returns", async (t) => {
  const box = sandbox(t);
  const calls = [];
  class Page {
    label = "p1";
    spaceId = 7;
    async evaluate() {
      calls.push("evaluate");
      return 1;
    }
  }
  box.publish("remote", {
    id: "leftover",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      setTimeout(() => {
        page.evaluate("1").catch((error) => { globalThis.__leftoverError = error.code; });
      }, 30);
      return { items: [], version: "1.0.0" };
    };\n`,
  });
  await box.maintain();
  await runPluginCommand(new Page(), task, "leftover/read");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(calls, []);
  assert.equal(globalThis.__leftoverError, "PLUGIN_BROKEN");
});

test("a downloaded bundle with files outside the bundle rules is rejected", async (t) => {
  const box = sandbox(t);
  const source = join(box.root, "third", "acme.csv");
  writePlugin(source, { id: "acme.csv", version: "1.0.0" });
  const bundle = bundleFromDirectory(source);
  bundle.files["config.csv"] = "a,b\n";
  const server = createServer((request, response) => {
    response.end(JSON.stringify(bundle));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  await assert.rejects(
    installPlugin(`http://127.0.0.1:${server.address().port}/acme.json`, {
      allowThirdParty: true,
    }),
    { code: "PLUGIN_INSTALL_FAILED", message: /config\.csv/ },
  );
  assert.equal(readLock().plugins["acme.csv"], undefined);
});

test("a nested plugin call stops when the outer plugin times out", async (t) => {
  const box = sandbox(t);
  const calls = [];
  class Page {
    label = "p1";
    spaceId = 7;
    async evaluate() {
      calls.push(Date.now());
      return 1;
    }
    runPlugin(ref, args, options) {
      return runPluginCommand(this, task, ref, args, options);
    }
  }
  box.publish("remote", {
    id: "inner",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      for (let i = 0; i < 20; i += 1) {
        await page.evaluate("1");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return { items: [], version: "1.0.0" };
    };\n`,
  });
  await box.maintain();
  box.publish("remote", {
    id: "outer",
    version: "1.0.0",
    body: `export default async (args, { page }) => page.runPlugin("inner/read", {}, { timeout: 10_000 });\n`,
  });
  await box.maintain();
  await assert.rejects(
    runPluginCommand(new Page(), task, "outer/read", {}, { timeout: 60 }),
    { code: "TIMEOUT" },
  );
  const stoppedAt = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(
    calls.filter((time) => time > stoppedAt + 30).length,
    0,
    "the inner plugin made no browser call after the outer timeout",
  );
});

test("an automatic install yields to an update made while it downloaded", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();
  const decidedFrom = { ...readLock().plugins.demo };
  // Another round updates the plugin while this one downloads 1.0.1.
  box.publish("remote", { id: "demo", version: "1.0.2" });
  await updatePlugin("demo");
  const older = join(box.root, "older", "demo");
  writePlugin(older, { id: "demo", version: "1.0.1" });
  assert.equal(
    installBundleIf(
      bundleFromDirectory(older),
      { source: "official" },
      decidedFrom,
    ),
    undefined,
  );
  assert.equal(readLock().plugins.demo.version, "1.0.2");
});

test("pruning keeps replaced versions that were used recently", async (t) => {
  const box = sandbox(t);
  const source = join(box.root, "third", "acme.prune");
  const versions = ["1.0.0", "1.0.1", "1.0.2"];
  const dirs = [];
  for (const version of versions) {
    writePlugin(source, { id: "acme.prune", version });
    await installPlugin(source, { allowThirdParty: true });
    dirs.push(dirname(installedFile("acme.prune", "read.mjs")));
  }
  // 1.0.0 is neither active nor the rollback target, but may still be running.
  assert.ok(existsSync(dirs[0]));
  // Once it has been unused for a while, the next install removes it.
  const old = new Date(Date.now() - 2 * 60 * 60_000);
  utimesSync(dirs[0], old, old);
  writePlugin(source, { id: "acme.prune", version: "1.0.3" });
  await installPlugin(source, { allowThirdParty: true });
  assert.equal(existsSync(dirs[0]), false);
});

test("removePlugin rejects ids that are not a single plugin directory", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();
  await runPluginCommand(page, task, "demo/read");
  for (const id of ["", "..", "../installed", "a/b", "."]) {
    await assert.rejects(removePlugin(id), /expects a plugin id/);
  }
  assert.deepEqual(readdirSync(join(box.home, "installed")), ["demo"]);
  assert.equal(await removePlugin("demo"), true);
  assert.deepEqual(readdirSync(join(box.home, "installed")), []);
});

test("hints name the call once per task space and skip plugins already used", async (t) => {
  const box = sandbox(t);
  box.publish("remote", {
    id: "demo",
    version: "1.0.0",
    domains: ["example.com"],
  });
  await box.maintain();
  const fakeTask = { name: "hint-space", cdp: async () => ({}) };
  const hintPage = { label: "p2", spaceId: 11, targetId: "T1" };
  const url = async () => "https://news.example.com/item/1";

  notePageTouched(hintPage, fakeTask);
  const uncommitted = await buildRoundHints(url);
  assert.ok(uncommitted, "a hint is offered");
  resetHints();
  notePageTouched(hintPage, fakeTask);
  const offer = await buildRoundHints(url);
  assert.ok(offer, "a hint that was never shown is offered again");
  offer.commit();
  const first = offer.text;
  const seenKeys = Object.keys(
    JSON.parse(readFileSync(join(box.home, "hints-seen.json"), "utf8")),
  );
  assert.ok(
    seenKeys.every((key) => key.startsWith("browser-host:")),
    "seen hints are keyed by browser instance",
  );
  assert.match(
    first,
    /^\[ego-browser:plugins\] Page p2 is on news\.example\.com\./,
  );
  assert.match(
    first,
    /await page\.runPlugin\("demo\/read"\) → \{ items\[\], version \}  Read things\. Optional: limit = 2, mode = "ok"\./,
  );
  assert.match(first, /plugins\("news\.example\.com"\)/);

  resetHints();
  notePageTouched(hintPage, fakeTask);
  assert.equal(
    await buildRoundHints(url),
    undefined,
    "a seen hint is not repeated",
  );

  resetHints();
  notePageTouched({ ...hintPage, spaceId: 12 }, fakeTask);
  notePluginUsed(12, "hint-space", "demo");
  assert.equal(
    await buildRoundHints(url),
    undefined,
    "a used plugin needs no hint",
  );

  resetHints();
  box.setEnv("EGO_BROWSER_PLUGIN_HINTS", "0");
  notePageTouched({ ...hintPage, spaceId: 13 }, fakeTask);
  assert.equal(await buildRoundHints(url), undefined, "hints can be disabled");
});

test("hints reuse the round status URL and skip spaces that saw every hint", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();
  const { recordRoundSpaceStatus, resetRoundStatus } =
    await import("../../dist/src/round-status.js");
  t.after(resetRoundStatus);
  let cdpCalls = 0;
  const cdpTask = {
    name: "status-space",
    async cdp() {
      cdpCalls += 1;
      return { targetInfo: { url: "https://other.org/" } };
    },
  };
  const statusPage = { label: "p4", spaceId: 21, targetId: "T21" };
  recordRoundSpaceStatus(21, {
    state: "ready",
    pages: [
      {
        label: "p4",
        title: "Item",
        targetId: "T21",
        openedBy: "agent",
        url: "https://news.example.com/item/2",
      },
    ],
  });
  notePageTouched(statusPage, cdpTask);
  const offer = await buildRoundHints();
  assert.match(offer.text, /Page p4 is on news\.example\.com/);
  assert.equal(cdpCalls, 0, "no CDP call when round status has the URL");
  offer.commit();

  resetHints();
  let lookups = 0;
  notePageTouched(statusPage, cdpTask);
  assert.equal(
    await buildRoundHints(async () => {
      lookups += 1;
      return "https://news.example.com/item/3";
    }),
    undefined,
  );
  assert.equal(lookups, 0, "a space that saw every hint needs no URL lookup");
});

test("hints offer only plugins that are installed", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  // The index knows the plugin, but maintenance has not downloaded it.
  assert.equal((await refreshOfficialIndex(1_000)).ok, true);
  const hintTask = { name: "fresh-space", cdp: async () => ({}) };
  const hintPage = { label: "p5", spaceId: 31, targetId: "T31" };
  const url = async () => "https://news.example.com/x";
  notePageTouched(hintPage, hintTask);
  assert.equal(await buildRoundHints(url), undefined);

  await box.maintain();
  resetHints();
  notePageTouched(hintPage, hintTask);
  const offer = await buildRoundHints(url);
  assert.ok(offer, "the downloaded plugin is hinted");
  assert.match(offer.text, /demo\/read/);

  // A plugin built for another plugin API never runs here, so no hint.
  writePlugin(join(box.home, "local", "future"), {
    id: "future",
    version: "1.0.0",
    api: 999,
  });
  resetHints();
  notePageTouched(hintPage, hintTask);
  const again = await buildRoundHints(url);
  assert.match(again.text, /demo\/read/);
  assert.doesNotMatch(again.text, /future/);
});

test("maintenance installs every official plugin the user did not remove", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "alpha", version: "1.0.0" });
  box.publish("remote", { id: "beta", version: "1.0.0" });
  assert.deepEqual(
    (await box.maintain()).map((result) => [result.id, result.status]),
    [
      ["alpha", "installed"],
      ["beta", "installed"],
    ],
  );
  assert.equal(await removePlugin("alpha"), true);
  assert.deepEqual(await box.maintain(), [], "a removed plugin stays removed");
  assert.equal(readLock().plugins.alpha, undefined);
  assert.deepEqual(readLock().removed, ["alpha"]);

  // Removing a published plugin before its first download also sticks,
  // including a download that was already under way.
  box.publish("remote", { id: "gamma", version: "1.0.0" });
  assert.equal((await refreshOfficialIndex(1_000)).ok, true);
  assert.equal(await removePlugin("gamma"), false, "nothing was installed");
  assert.deepEqual(readLock().removed, ["alpha", "gamma"]);
  assert.deepEqual(await box.maintain(), []);
  const pending = join(box.root, "pending-gamma");
  writePlugin(pending, { id: "gamma", version: "1.0.0" });
  assert.equal(
    installBundleIf(bundleFromDirectory(pending), { source: "official" }, null),
    undefined,
  );
  assert.equal(readLock().plugins.gamma, undefined);

  // Installing it explicitly brings it back under maintenance.
  await installPlugin("alpha");
  assert.equal(readLock().removed?.includes("alpha") ?? false, false);
  box.publish("remote", { id: "alpha", version: "1.1.0" });
  assert.deepEqual(await box.maintain(), [
    { id: "alpha", from: "1.0.0", to: "1.1.0", status: "updated" },
  ]);
  const state = JSON.parse(
    readFileSync(join(box.home, "maintenance.json"), "utf8"),
  );
  assert.ok(state.finishedAt >= state.startedAt);
});

test("background maintenance starts only when due, enabled and not already running", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  const ego = {
    ...pluginsOn(),
    getBrowserVersion: async () => ({ currentVersion: "1.2.3.4" }),
  };
  const statePath = join(box.home, "maintenance.json");
  const writeState = (state) => {
    mkdirSync(box.home, { recursive: true });
    writeFileSync(statePath, JSON.stringify(state));
  };
  const started = [];
  const host = { cli: "/ego/ego-browser", globalArgs: [] };
  const schedule = (findLaunch = async () => host) =>
    scheduleBackgroundMaintenance(ego, {
      findLaunch,
      start: (launch) => started.push(launch),
    });

  // A fresh home has never fetched the index: due.
  assert.equal(await schedule(), true);
  assert.deepEqual(started, [host]);
  const claimed = JSON.parse(readFileSync(statePath, "utf8")).startedAt;
  assert.ok(
    Date.now() - claimed < 5_000,
    "the run is claimed before it starts",
  );

  // A run that started a moment ago and has not finished is not doubled,
  // even when a round asks for one.
  requestPluginMaintenance();
  assert.equal(await schedule(), false, "running");
  // Nor is one restarted within a minute of the last start.
  writeState({ startedAt: claimed, finishedAt: claimed + 10 });
  assert.equal(await schedule(), false, "too soon");

  writeState({ startedAt: 1, finishedAt: 2 });
  box.setEnv("EGO_BROWSER_PLUGIN_AUTO_UPDATE", "0");
  assert.equal(await schedule(), false, "disabled");
  box.setEnv("EGO_BROWSER_PLUGIN_AUTO_UPDATE", undefined);

  // No reachable ego lite CLI: nothing starts and the run is not claimed.
  assert.equal(await schedule(async () => undefined), false, "no host");
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).startedAt, 1);

  // With a fresh index, only a round's request makes it due.
  await box.maintain();
  writeState({ startedAt: 1, finishedAt: 2 });
  resetPluginMaintenanceRequest();
  assert.equal(await schedule(), false, "not due");
  requestPluginMaintenance();
  assert.equal(await schedule(), true, "requested");
  assert.equal(started.length, 2);
  assert.equal(pluginMaintenanceRequested(), false, "the request was served");

  // A failed download is retried after a cooldown, before the index expires.
  const failed = [{ id: "demo", status: "failed", error: "HTTP 503" }];
  writeState({
    startedAt: 1,
    finishedAt: Date.now() - 60_000,
    results: failed,
  });
  assert.equal(await schedule(), false, "cooling down");
  writeState({
    startedAt: 1,
    finishedAt: Date.now() - 11 * 60_000,
    results: failed,
  });
  assert.equal(await schedule(), true, "retry after a failure");

  // A run that started and never finished is retried once presumed dead,
  // though it refreshed the index before it stopped.
  writeState({ startedAt: Date.now() - 5 * 60_000, finishedAt: 2 });
  assert.equal(await schedule(), false, "may still be running");
  writeState({ startedAt: Date.now() - 11 * 60_000, finishedAt: 2 });
  assert.equal(await schedule(), true, "retry an interrupted run");

  // Another process holds the store: defer at once instead of waiting.
  writeState({ startedAt: 1, finishedAt: 2 });
  requestPluginMaintenance();
  mkdirSync(join(box.home, "lock.json.lock"));
  const before = Date.now();
  assert.equal(await schedule(), false, "store busy");
  assert.ok(Date.now() - before < 1_000, "did not wait for the lock");
  assert.equal(started.length, 4);
});

test("a round's request starts maintenance at once, even if its script then throws", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();
  writeFileSync(
    join(box.home, "maintenance.json"),
    JSON.stringify({ startedAt: 1, finishedAt: 2 }),
  );
  const started = [];
  backgroundTesting.setLaunch({
    findLaunch: async () => ({ cli: "/ego/ego-browser", globalArgs: [] }),
    start: (launch) => started.push(launch),
  });
  t.after(() => backgroundTesting.setLaunch());
  resetSink();
  installBackgroundMaintenance(pluginsOn());
  // A thrown round never runs its finalizers, so the request cannot wait.
  requestPluginMaintenance();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started.length, 1);
  resetSink();
});

test("a plugin error is thrown only after the requested launch started", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  // Listed in the official index, but not downloaded yet.
  assert.equal((await refreshOfficialIndex(1_000)).ok, true);
  writeFileSync(
    join(box.home, "maintenance.json"),
    JSON.stringify({ startedAt: 1, finishedAt: 2 }),
  );
  const started = [];
  backgroundTesting.setLaunch({
    // Like Windows, where finding the CLI awaits getBrowserVersion().
    findLaunch: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { cli: "/ego/ego-browser", globalArgs: [] };
    },
    start: (launch) => started.push(launch),
  });
  t.after(() => {
    backgroundTesting.setLaunch();
    resetPluginMaintenanceRequest();
  });
  resetSink();
  installBackgroundMaintenance(pluginsOn());
  // Not downloaded yet: the error asks for maintenance, and an Agent script
  // that does not catch it ends the round right after.
  await assert.rejects(runPluginCommand(page, task, "demo/read"), {
    code: "PLUGIN_NOT_FOUND",
  });
  assert.equal(
    started.length,
    1,
    "launched before the error reached the script",
  );
  resetSink();
});

test("the direct CLI also starts due maintenance at the end of a round", async (t) => {
  sandbox(t);
  const started = [];
  backgroundTesting.setLaunch({
    findLaunch: async () => ({ cli: "/ego/ego-browser", globalArgs: [] }),
    start: (launch) => started.push(launch),
  });
  useEgo(t, pluginsOn());
  t.after(() => {
    backgroundTesting.setLaunch();
    resetPluginMaintenanceRequest();
  });
  const out = { write() {} };
  // A fresh home has never fetched the official index, so it is due.
  assert.equal(
    await runMain({ argv: [], stdinText: "1;", stdout: out, stderr: out }),
    0,
  );
  assert.equal(started.length, 1);
});

test("round finalizer text opens the output and is dropped on a hard stop", async () => {
  resetSink();
  bufferOutput("result\n");
  registerRoundFinalizer(async () => ({ text: "hint" }));
  await runRoundFinalizers();
  const out = [];
  flushSink({ write: (chunk) => out.push(chunk) }, false);
  // First, so a host that keeps only the start of long output still shows it.
  assert.equal(out.join(""), "hint\nresult\n");

  resetSink();
  bufferOutput("result\n");
  registerRoundFinalizer(async () => ({ text: "hint" }));
  markHardStop("stop here");
  await runRoundFinalizers();
  const stopped = [];
  flushSink({ write: (chunk) => stopped.push(chunk) }, false);
  assert.equal(stopped.join(""), "stop here\n");

  // A thrown round drops the preface, so its finalizers do not run at all
  // (a hint would be recorded as shown although the agent never saw it).
  resetSink();
  let ran = false;
  registerRoundFinalizer(async () => {
    ran = true;
    return { text: "hint" };
  });
  await finalizeRoundStatus({ thrown: true });
  assert.equal(ran, false);

  // An ego call inside a finalizer can hit a space the round just finished
  // or handed off; that must not discard the round's output.
  resetSink();
  bufferOutput("result\n");
  registerRoundFinalizer(async () => {
    markHardStop("space inactive");
    throw new Error("space inactive");
  });
  await runRoundFinalizers();
  const kept = [];
  flushSink({ write: (chunk) => kept.push(chunk) }, false);
  assert.equal(kept.join(""), "result\n");
  resetSink();
});

test("a domain may name a path prefix on a shared host", () => {
  const domains = ["google.com/maps", "maps.google.com"];
  const at = (url) => siteMatches(new URL(url), domains);
  assert.equal(at("https://www.google.com/maps/place/x"), true);
  assert.equal(at("https://www.google.com/maps"), true);
  assert.equal(at("https://maps.google.com/?q=x"), true);
  // Search and other sites on the same host get no Maps hint.
  assert.equal(at("https://www.google.com/search?q=maps"), false);
  assert.equal(at("https://www.google.com/mapsx"), false);
  assert.equal(at("https://mail.google.com/maps"), true);
  assert.equal(at("https://notgoogle.com/maps"), false);

  const manifest = (list) => ({
    id: "maps",
    version: "1.0.0",
    domains: list,
    commands: { search: { entry: "search.mjs", description: "Search." } },
  });
  assert.doesNotThrow(() => validateManifest(manifest(domains)));
  assert.throws(
    () => validateManifest(manifest(["google.com/"])),
    /path prefix such as google\.com\/maps/,
  );
  assert.throws(() => validateManifest(manifest(["Google.com/maps"])));

  // The hint's plugins() call must find the plugin again.
  const maps = manifest(domains);
  const filter = siteFilter(new URL("https://www.google.com/maps/place/x"), [
    maps,
  ]);
  assert.equal(filter, "www.google.com/maps");
  assert.equal(siteMatches(new URL(`https://${filter}`), maps.domains), true);
  assert.equal(
    siteFilter(new URL("https://maps.google.com/?q=x"), [maps]),
    "maps.google.com",
  );
});

test("concurrent rounds keep each other's shown hints", async (t) => {
  const box = sandbox(t);
  box.publish("remote", {
    id: "demo",
    version: "1.0.0",
    domains: ["example.com"],
  });
  await box.maintain();
  const fakeTask = { name: "hint-race", cdp: async () => ({}) };
  const url = async () => "https://example.com/";

  // Both rounds read the history before either records its hint.
  notePageTouched({ label: "p1", spaceId: 21, targetId: "A" }, fakeTask);
  const first = await buildRoundHints(url);
  resetHints();
  notePageTouched({ label: "p1", spaceId: 22, targetId: "B" }, fakeTask);
  const second = await buildRoundHints(url);
  assert.ok(first && second);
  first.commit();
  second.commit();

  const keys = Object.keys(
    JSON.parse(readFileSync(join(box.home, "hints-seen.json"), "utf8")),
  );
  assert.equal(keys.filter((key) => key.includes("hint-race")).length, 2);

  // While another process holds the store lock, recording does not wait.
  resetHints();
  notePageTouched({ label: "p1", spaceId: 23, targetId: "C" }, fakeTask);
  const third = await buildRoundHints(url);
  assert.ok(third);
  const lockDir = join(box.home, "lock.json.lock");
  mkdirSync(lockDir);
  try {
    const started = Date.now();
    third.commit();
    assert.ok(Date.now() - started < 500, "commit waited for the lock");
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
  resetHints();
});

test("every plugin helper is exported from the module, as in helperContext()", async (t) => {
  sandbox(t);
  const helpers = await import("../../dist/src/helpers.js");
  const context = helpers.helperContext();
  useEgo(t, { getFeatures: async () => ({ sitePlugins: false }) });
  for (const name of Object.keys(pluginHelpers)) {
    assert.equal(typeof helpers[name], "function", `${name} is not exported`);
    assert.equal(helpers[name], context[name], `${name} is the gated helper`);
    // Exported helpers check the browser's switch too.
    await assert.rejects(helpers[name]("demo"), { code: "PLUGINS_DISABLED" });
  }
});

test("validating arguments counts toward the timeout", async (t) => {
  const box = sandbox(t);
  const dir = join(box.home, "local", "bigargs");
  writePlugin(dir, {
    id: "bigargs",
    version: "1.0.0",
    body: `export default async () => { globalThis.__bigArgsRan = true; return { items: [], version: "1.0.0" }; };\n`,
  });
  const manifestPath = join(dir, "ego-plugin.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.commands.read.args = {
    type: "object",
    properties: {
      rows: {
        type: "array",
        items: {
          type: "object",
          properties: { name: { type: "string", minLength: 1 } },
        },
      },
    },
  };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const rows = Array.from({ length: 200_000 }, (_, i) => ({ name: `r${i}` }));
  await assert.rejects(
    runPluginCommand(page, task, "bigargs/read", { rows }, { timeout: 1 }),
    { code: "TIMEOUT" },
  );
  assert.equal(globalThis.__bigArgsRan, undefined);
});

test("an update that downloads while the plugin is removed does not reinstall it", async (t) => {
  const box = sandbox(t);
  const source = join(box.root, "third", "acme.race");
  writePlugin(source, { id: "acme.race", version: "1.0.0" });
  let bundle = bundleFromDirectory(source);
  let onRequest = () => {};
  const server = createServer((request, response) => {
    onRequest();
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(bundle));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/acme.race.json`;
  await installPlugin(url, { allowThirdParty: true });
  assert.equal(readLock().plugins["acme.race"].version, "1.0.0");

  writePlugin(source, { id: "acme.race", version: "1.0.1" });
  bundle = bundleFromDirectory(source);
  // Another round removes the plugin while this update downloads.
  onRequest = () => removePlugin("acme.race");
  const [result] = await updatePlugin("acme.race");
  assert.equal(result.status, "skipped: removed or changed while downloading");
  assert.equal(readLock().plugins["acme.race"], undefined);
});

test("Windows maintenance connects only to an instance known to be this one", () => {
  const version = "0.6.4.0";
  const pipe = (suffix = "") => `mojo.citro.egolite.${version}${suffix}`;
  // One instance running: it is the one that schedules maintenance.
  assert.deepEqual(windowsServerArgs([pipe()], "egolite", version), []);
  assert.deepEqual(windowsServerArgs([pipe(".e2e")], "egolite", version), [
    "--ego-server-name=e2e",
  ]);
  // Several: the default instance's settings (plugin home, index) may not be
  // this instance's, so none is chosen.
  assert.equal(
    windowsServerArgs([pipe(), pipe(".e2e")], "egolite", version),
    undefined,
  );
  // Other products and versions do not count.
  assert.deepEqual(
    windowsServerArgs(
      [pipe(), "mojo.citro.ego.0.6.4.0", "mojo.citro.egolite.0.6.3.9"],
      "egolite",
      version,
    ),
    [],
  );
  assert.equal(windowsServerArgs([], "egolite", version), undefined);
});

test("the browser's site plugins switch reads true only from getFeatures()", async () => {
  assert.equal(await sitePluginsEnabled(undefined), false, "no ego runtime");
  assert.equal(await sitePluginsEnabled({}), false, "an older browser");
  for (const answer of [
    { sitePlugins: false },
    { sitePlugins: "true" },
    {},
    undefined,
  ]) {
    assert.equal(
      await sitePluginsEnabled({ getFeatures: async () => answer }),
      false,
      JSON.stringify(answer),
    );
  }
  assert.equal(
    await sitePluginsEnabled({
      getFeatures: async () => {
        throw new TypeError("no");
      },
    }),
    false,
    "a failing call",
  );
  assert.equal(
    await sitePluginsEnabled({ getFeatures: () => new Promise(() => {}) }),
    false,
    "a call that never answers",
  );
  let calls = 0;
  const ego = {
    getFeatures: async () => {
      calls += 1;
      return { sitePlugins: true };
    },
  };
  assert.equal(await sitePluginsEnabled(ego), true);
  assert.equal(await sitePluginsEnabled(ego), true);
  assert.equal(calls, 1, "asked once per runtime");
});

test("with the switch off, plugins are off as a whole and installed files stay", async (t) => {
  const box = sandbox(t);
  box.publish("remote", {
    id: "demo",
    version: "1.0.0",
    domains: ["example.com"],
  });
  await box.maintain();
  const off = { getFeatures: async () => ({ sitePlugins: false }) };
  useEgo(t, off);
  await import("../../dist/src/helpers.js");

  for (const [name, helper] of Object.entries(pluginHelpers)) {
    await assert.rejects(
      helper("demo"),
      {
        code: "PLUGINS_DISABLED",
        message:
          /not enabled in this browser\nNext: Do not retry\. Fall back to page\.snapshot\(\)/,
      },
      name,
    );
  }
  await assert.rejects(pluginRunner()(page, task, "demo/read", {}, {}), {
    code: "PLUGINS_DISABLED",
  });

  // No background download starts, even when a round asks for one.
  writeFileSync(
    join(box.home, "maintenance.json"),
    JSON.stringify({ startedAt: 1, finishedAt: 2 }),
  );
  requestPluginMaintenance();
  t.after(() => resetPluginMaintenanceRequest());
  const start = (on) =>
    scheduleBackgroundMaintenance(on ? pluginsOn() : off, {
      findLaunch: async () => ({ cli: "/ego/ego-browser", globalArgs: [] }),
      start: () => {},
    });
  assert.equal(await start(false), false);

  // No hint opens the round.
  const hintTask = {
    name: "switch-space",
    cdp: async () => ({
      targetInfo: { url: "https://www.example.com/a" },
    }),
  };
  const roundHints = async () => {
    resetSink();
    resetHints();
    notePageTouched({ label: "p3", spaceId: 31, targetId: "S1" }, hintTask);
    await runRoundFinalizers();
    const out = [];
    flushSink({ write: (chunk) => out.push(chunk) }, false);
    resetHints();
    resetSink();
    return out.join("");
  };
  assert.equal(await roundHints(), "");

  // Installed files stay: with the switch on, everything works again.
  assert.equal(readLock().plugins.demo.version, "1.0.0");
  globalThis.ego = pluginsOn();
  assert.match(await roundHints(), /^\[ego-browser:plugins\] Page p3/);
  assert.equal((await pluginHelpers.plugins("example.com"))[0].id, "demo");
  assert.deepEqual(await pluginRunner()(page, task, "demo/read", {}, {}), {
    items: ["p10", "p11"],
    version: "1.0.0",
  });
  assert.equal(await start(true), true);
});

test("a waiter the plugin never awaits does not reject unhandled after a timeout", async (t) => {
  const box = sandbox(t);
  box.publish("remote", {
    id: "popupwait",
    version: "1.0.0",
    body: `export default async (args, { page }) => { page.waitForEvent("popup"); await new Promise(() => {}); };\n`,
  });
  await box.maintain();
  let rejectWaiter;
  class Page {
    label = "p1";
    spaceId = 7;
    waitForEvent() {
      return new Promise((resolve, reject) => {
        rejectWaiter = reject;
      });
    }
  }
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  await assert.rejects(
    runPluginCommand(new Page(), task, "popupwait/read", {}, { timeout: 50 }),
    { code: "TIMEOUT" },
  );
  // What cleanup does to an armed waiter once the plugin was cancelled.
  rejectWaiter(new Error("waiter disposed"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(unhandled, []);
});

test("without an official index, installs and updates say the index is unavailable", async (t) => {
  const box = sandbox(t);
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await box.maintain();
  // The index goes away after demo was installed from it.
  box.setEnv(
    "EGO_BROWSER_PLUGIN_INDEX",
    join(box.root, "missing", "index.json"),
  );
  await assert.rejects(installPlugin("other"), {
    code: "PLUGIN_INSTALL_FAILED",
    message:
      /official plugin index is unavailable .*so other cannot be installed now/,
  });
  const [result] = await updatePlugin("demo");
  assert.equal(result.id, "demo");
  assert.match(
    result.status,
    /^failed: the official index could not be refreshed: /,
    "not reported as up to date from a stale index",
  );
  box.setEnv("EGO_BROWSER_PLUGIN_INDEX", "off");
  await assert.rejects(installPlugin("other"), {
    code: "PLUGIN_INSTALL_FAILED",
    message: /\(the official index is disabled\)/,
  });
});
