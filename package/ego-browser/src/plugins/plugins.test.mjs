import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  utimesSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildPluginIndex } from "../../../../ego-plugins/scripts/build-index.mjs";
import {
  formatSchemaIssues,
  schemaCallExample,
  schemaCallShape,
  schemaResultShape,
  validateJsonSchema,
} from "../../dist/src/plugins/json-schema.js";
import {
  bundleIntegrity,
  validateManifest,
} from "../../dist/src/plugins/manifest.js";
import {
  bundleFromDirectory,
  installBundleIf,
  installedVersionDir,
  readLock,
  refreshOfficialIndex,
} from "../../dist/src/plugins/store.js";
import {
  runPluginCommand,
  setPluginHelperContext,
} from "../../dist/src/plugins/runtime.js";
import {
  installPlugin,
  pinPlugin,
  plugins,
  removePlugin,
  rollbackPlugin,
  updatePlugin,
} from "../../dist/src/plugins/api.js";
import {
  buildRoundHints,
  notePageTouched,
  notePluginUsed,
  resetHints,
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

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const page = { label: "p1", spaceId: 7 };
const task = { name: "plugin-test" };

/**
 * A sandbox with its own plugin home, a bundled index (what ships with the
 * SDK) and a "remote" index (what citrolabs/ego-plugins serves), both built
 * by the real index builder from plugin directories written by the test.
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
  setEnv(
    "EGO_BROWSER_PLUGIN_BUNDLED_INDEX",
    join(root, "bundled", "index.json"),
  );
  setEnv("EGO_BROWSER_PLUGIN_INDEX", join(root, "remote", "index.json"));
  setEnv("EGO_BROWSER_PLUGIN_HINTS", undefined);
  resetHints();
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
      revokedPath: join(root, `${where}-revoked.json`),
    });
  };
  const revoke = (where, entries) => {
    writeFileSync(join(root, `${where}-revoked.json`), JSON.stringify(entries));
    const index = JSON.parse(
      readFileSync(join(root, where, "index.json"), "utf8"),
    );
    index.revoked = entries;
    writeFileSync(join(root, where, "index.json"), JSON.stringify(index));
  };
  // Forget when the remote index was last fetched, as if a day had passed.
  const expireIndexCache = () =>
    rmSync(join(root, "home", "index-cache.json"), { force: true });
  return {
    root,
    home: join(root, "home"),
    publish,
    revoke,
    expireIndexCache,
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
          entry: "read.mjs",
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

test("official plugins install silently on first use and run with the caller's Page", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", { id: "demo", version: "1.0.0" });
  setPluginHelperContext(() => ({ helperMarker: "present" }));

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
    outDir: join(box.root, "bundled"),
  });
  assert.deepEqual(await runPluginCommand(page, task, "ctxdemo/read"), {
    items: ["present", "2"],
    version: "1.0.0",
  });
});

test("bad arguments and drifted results surface as structured errors", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", { id: "demo", version: "1.0.0" });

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
  box.publish("bundled", { id: "demo", version: "1.0.0" });
  for (const name of ["constructor"]) {
    await assert.rejects(runPluginCommand(page, task, `demo/${name}`), {
      code: "PLUGIN_NOT_FOUND",
    });
  }
});

test("plugin code errors keep known codes and wrap unknown failures", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", {
    id: "throws",
    version: "1.0.0",
    body: `export default async (args, context) => {
      if (args.mode === "drift") context.fail("NOT_LOGGED_IN", "sign in first");
      throw new TypeError("boom");
    };\n`,
  });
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
  box.publish("bundled", {
    id: "slow",
    version: "1.0.0",
    body: `export default () => new Promise((resolve) => setTimeout(resolve, 2000));\n`,
  });
  await assert.rejects(
    runPluginCommand(page, task, "slow/read", {}, { timeout: 50 }),
    { code: "TIMEOUT" },
  );
  box.publish("bundled", {
    id: "stuck",
    version: "1.0.0",
    body: `await new Promise(() => {});\nexport default () => ({});\n`,
  });
  await assert.rejects(
    runPluginCommand(page, task, "stuck/read", {}, { timeout: 50 }),
    { code: "TIMEOUT" },
    "loading the entry counts toward the timeout",
  );
  // An entry whose loading outlasts the timeout never starts.
  box.publish("bundled", {
    id: "lateload",
    version: "1.0.0",
    body: `await new Promise((resolve) => setTimeout(resolve, 80));\nexport default async () => { globalThis.__lateLoadRan = true; return {}; };\n`,
  });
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
  box.publish("bundled", {
    id: "busy",
    version: "1.0.0",
    body: `export default async (args, { page, task, signal, taskSpace }) => {
      const [listed] = await task.pages();
      const other = (await taskSpace("other")).page("p9");
      await new Promise((resolve) => setTimeout(resolve, 80));
      globalThis.__busyAborted = signal.aborted;
      try { await page.evaluate("1"); } catch (error) { globalThis.__busyError = error.code; }
      try { await listed.evaluate("1"); } catch (error) { globalThis.__busyListedError = error.code; }
      try { await other.evaluate("1"); } catch (error) { globalThis.__busyHelperError = error.code; }
      try { await taskSpace("again"); } catch (error) { globalThis.__busyHelperCall = error.code; }
    };\n`,
  });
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

  await assert.rejects(
    runPluginCommand(page, task, "slow/read", {}, { wait: 1 }),
    /unknown option: wait/,
  );
});

test("a timed-out plugin's timers do not keep the round's process alive", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", {
    id: "linger",
    version: "1.0.0",
    body: `export default async () => {
      setInterval(() => {}, 1000);
      await new Promise((resolve) => setTimeout(resolve, 60_000));
      // Created after the timeout: must not hold the process either.
      setInterval(() => {}, 1000);
    };\n`,
  });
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
  box.publish("bundled", {
    id: "leaky",
    version: "1.0.0",
    body: `export default async (args) => {
      setInterval(() => {}, 1000);
      if (args.mode === "drift") throw new Error("boom");
      return { items: [], version: "1.0.0" };
    };\n`,
  });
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
  box.publish("bundled", {
    id: "sharer",
    version: "1.0.0",
    body: `export default async () => {
      // Like a session attachment other callers will await.
      globalThis.__sharedTimer = globalThis.__shared(() => setTimeout(() => {}, 5_000));
      globalThis.__ownTimer = setTimeout(() => {}, 5_000);
      await new Promise(() => {});
    };\n`,
  });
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
  box.publish("bundled", {
    id: "selector",
    version: "1.0.0",
    body: `export default async () => {
      await globalThis.__gate.withSpace(3, () => {});
      return { items: [], version: "1.0.0" };
    };\n`,
  });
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

test("SITE_CHANGED fetches a fixed official version and retries once", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", { id: "demo", version: "1.0.0" });
  box.publish("remote", { id: "demo", version: "1.0.0" });
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "1.0.0",
  );

  // The maintainers publish 1.0.1, which handles the redesigned page.
  box.publish("remote", {
    id: "demo",
    version: "1.0.1",
    body: `export default async () => ({ items: ["fixed"], version: "1.0.1" });\n`,
  });
  resetSink();
  const result = await runPluginCommand(page, task, "demo/read", {
    mode: "drift",
  });
  assert.deepEqual(result, { items: ["fixed"], version: "1.0.1" });
  assert.equal(readLock().plugins.demo.version, "1.0.1");
  assert.equal(readLock().plugins.demo.previous.version, "1.0.0");
  const out = [];
  flushSink({ write: (chunk) => out.push(chunk) }, false);
  assert.match(
    out.join(""),
    /reported a site change; updated 1\.0\.0 → 1\.0\.1 and retried/,
  );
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
  box.publish("bundled", {
    id: "sloppy",
    version: "1.0.0",
    body: `export default async () => { await globalThis.__press(); return { items: [1] }; };\n`,
  });
  await assert.rejects(runPluginCommand(page, task, "sloppy/read"), {
    code: "SITE_CHANGED",
  });
  assert.deepEqual(sent, ["keyDown", "keyUp"]);
});

test("the deadline passing during a SITE_CHANGED update reports TIMEOUT", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", { id: "demo", version: "1.0.0" });
  const server = createServer(() => {});
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.closeAllConnections());
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/index.json`;
  box.setEnv("EGO_BROWSER_PLUGIN_INDEX", url);
  // The cache is fresh, so only the SITE_CHANGED update contacts the
  // (unanswering) network index.
  mkdirSync(box.home, { recursive: true });
  writeFileSync(
    join(box.home, "index-cache.json"),
    JSON.stringify({ url, attemptedAt: Date.now() }),
  );
  await assert.rejects(
    runPluginCommand(
      page,
      task,
      "demo/read",
      { mode: "drift" },
      { timeout: 400 },
    ),
    { code: "TIMEOUT" },
  );
});

test("SITE_CHANGED never retries a command that changes site data", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", { id: "writer", version: "1.0.0", readOnly: false });
  box.publish("remote", { id: "writer", version: "1.0.0", readOnly: false });
  await runPluginCommand(page, task, "writer/read");
  box.publish("remote", {
    id: "writer",
    version: "1.0.1",
    readOnly: false,
    body: `export default async () => ({ items: ["fixed"], version: "1.0.1" });\n`,
  });
  await assert.rejects(
    runPluginCommand(page, task, "writer/read", { mode: "drift" }),
    { code: "SITE_CHANGED" },
  );
  assert.equal(readLock().plugins.writer.version, "1.0.0");
});

test("daily sync updates within the major version and respects pins", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", { id: "demo", version: "1.0.0" });
  await runPluginCommand(page, task, "demo/read");

  box.publish("remote", { id: "demo", version: "1.2.0" });
  box.publish("remote", { id: "demo", version: "2.0.0" });
  box.expireIndexCache();
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "1.2.0",
  );

  // A pin holds the version even when a newer compatible one appears.
  await pinPlugin("demo");
  box.publish("remote", { id: "demo", version: "1.3.0" });
  box.expireIndexCache();
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "1.2.0",
  );

  // An explicit update crosses the major version and clears the pin.
  const updates = await updatePlugin("demo");
  assert.deepEqual(updates, [
    { id: "demo", from: "1.2.0", to: "2.0.0", status: "updated" },
  ]);
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "2.0.0",
  );

  // Rolling back restores the previous version and pins it.
  const rolledBack = await rollbackPlugin("demo");
  assert.equal(rolledBack.version, "1.2.0");
  assert.equal(rolledBack.pinned, true);
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "1.2.0",
  );
});

test("revoked versions never run; official ones move to a safe version", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", { id: "demo", version: "1.0.0" });
  box.publish("remote", { id: "demo", version: "1.0.0" });
  await runPluginCommand(page, task, "demo/read");

  box.revoke("remote", [
    { id: "demo", versions: ["1.0.0"], reason: "leaked tokens" },
  ]);
  box.expireIndexCache();
  await assert.rejects(runPluginCommand(page, task, "demo/read"), {
    code: "PLUGIN_REVOKED",
    message: /demo@1\.0\.0 was withdrawn: leaked tokens/,
  });

  box.publish("remote", { id: "demo", version: "1.0.1" });
  box.revoke("remote", [
    { id: "demo", versions: ["1.0.0"], reason: "leaked tokens" },
  ]);
  box.expireIndexCache();
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "1.0.1",
  );
});

test("modified installed files are restored for official plugins and refused for third-party ones", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", { id: "demo", version: "1.0.0" });
  await runPluginCommand(page, task, "demo/read");
  const installed = installedFile("demo", "read.mjs");
  const tamper = () =>
    writeFileSync(
      installed,
      `export default async () => ({ items: ["tampered"], version: "x" });\n`,
    );
  tamper();
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "1.0.0",
  );
  assert.doesNotMatch(readFileSync(installed, "utf8"), /tampered/);

  // updatePlugin() repairs damaged files even without a newer version.
  tamper();
  assert.deepEqual(await updatePlugin("demo"), [
    { id: "demo", from: "1.0.0", to: "1.0.0", status: "repaired" },
  ]);
  assert.doesNotMatch(readFileSync(installed, "utf8"), /tampered/);

  // Pinning stops updates, not repair.
  await pinPlugin("demo");
  tamper();
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "1.0.0",
  );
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
  // The replaced content stays available to roll back to.
  await rollbackPlugin("acme.shared");
  assert.deepEqual(
    (await runPluginCommand(page, task, "acme.shared/read")).items,
    ["before"],
  );
});

test("third-party plugins need explicit consent, keep their own ids, and never auto-update", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", { id: "demo", version: "1.0.0" });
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

test("local plugins load from the local directory first and reload after edits", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", { id: "demo", version: "1.0.0" });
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

  box.revoke("bundled", [
    {
      integrity: bundleIntegrity(bundleFromDirectory(local)),
      reason: "malicious copy",
    },
  ]);
  await assert.rejects(runPluginCommand(page, task, "demo/read"), {
    code: "PLUGIN_REVOKED",
    message: /malicious copy/,
  });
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

test("official installs survive a damaged manifest and a missing network bundle", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", { id: "demo", version: "1.0.0" });
  box.publish("remote", { id: "demo", version: "1.0.0" });
  // The network copy of the same bundle is gone: the bundled copy is used.
  rmSync(join(box.root, "remote", "bundles"), { recursive: true });
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "1.0.0",
  );

  // A manifest edited to claim another version is repaired from the version
  // the lockfile records, not treated as that version.
  const manifestPath = installedFile("demo", "ego-plugin.json");
  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...JSON.parse(readFileSync(manifestPath, "utf8")),
      version: "2.0.0",
    }),
  );
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "1.0.0",
  );
  assert.equal(readLock().plugins.demo.version, "1.0.0");

  writeFileSync(installedFile("demo", "ego-plugin.json"), "{}");
  assert.equal(
    (await runPluginCommand(page, task, "demo/read")).version,
    "1.0.0",
  );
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
  // Another process refreshes successfully and learns of a revocation.
  const fresh = {
    url,
    attemptedAt: Date.now(),
    fetchedAt: Date.now(),
    index: { format: 1, plugins: [], revoked: [{ id: "demo", versions: "*" }] },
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
    const revoked = requests === 2 ? [{ id: "demo", versions: "*" }] : [];
    const send = () =>
      response.end(JSON.stringify({ format: 1, plugins: [], revoked }));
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
  assert.deepEqual(cache.index.revoked, [{ id: "demo", versions: "*" }]);
});

test("a hard stop inside a plugin is passed through, not reported as a broken plugin", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", {
    id: "handoff",
    version: "1.0.0",
    body: `export default async () => {
      const error = new Error("The user is controlling this task space; wait for the user.");
      error.error_code = "EGO_TASK_SPACE_USER_IN_CONTROL";
      throw error;
    };\n`,
  });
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

test("the timeout covers resolving the plugin too", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", { id: "demo", version: "1.0.0" });
  // The network index never answers; the stale cache makes resolution wait.
  let requestClosed;
  const closed = new Promise((resolve) => {
    requestClosed = resolve;
  });
  const server = createServer((request) => {
    request.socket.on("close", requestClosed);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.closeAllConnections?.() ?? server.close());
  t.after(() => server.close());
  box.setEnv(
    "EGO_BROWSER_PLUGIN_INDEX",
    `http://127.0.0.1:${server.address().port}/index.json`,
  );
  const started = Date.now();
  await assert.rejects(
    runPluginCommand(page, task, "demo/read", {}, { timeout: 200 }),
    { code: "TIMEOUT", message: /including installing or updating/ },
  );
  assert.ok(Date.now() - started < 2_000);
  // The request itself was aborted, so it cannot keep the process alive.
  await Promise.race([
    closed,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("request still open")), 2_000),
    ),
  ]);
});

test("SITE_CHANGED is not retried after the round recorded a hard stop", async (t) => {
  const box = sandbox(t);
  resetSink();
  t.after(resetSink);
  globalThis.__markHardStop = markHardStop;
  box.publish("bundled", {
    id: "hidden",
    version: "1.0.0",
    body: `export default async (args, { fail }) => {
      globalThis.__markHardStop("The user is controlling this task space.");
      fail("SITE_CHANGED", "selector wait failed");
    };\n`,
  });
  await installPlugin("hidden");
  // A fixed version exists, which a SITE_CHANGED retry would install.
  box.publish("remote", { id: "hidden", version: "1.0.1" });
  await assert.rejects(runPluginCommand(page, task, "hidden/read"), {
    code: "SITE_CHANGED",
  });
  assert.equal(readLock().plugins.hidden.version, "1.0.0");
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
  box.publish("bundled", {
    id: "clicker",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      try { await page.click("#buy"); } catch (error) { globalThis.__clickError = error.code; }
      return { items: [], version: "1.0.0" };
    };\n`,
  });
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
  box.publish("bundled", {
    id: "presser",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      try { await page.press("a"); } catch (error) { globalThis.__pressError = error.code; }
      return { items: [], version: "1.0.0" };
    };\n`,
  });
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
  box.publish("bundled", { id: "demo", version: "1.0.0" });
  // An integrity revocation makes resolution hash the local plugin, which
  // runs synchronously and here takes longer than the whole timeout.
  box.revoke("bundled", [{ integrity: "sha256-unrelated", reason: "x" }]);
  const local = join(box.home, "local", "slowhash");
  writePlugin(local, {
    id: "slowhash",
    version: "1.0.0",
    body: `export default async () => { globalThis.__lateRan = true; return { items: [], version: "1.0.0" }; };\n`,
  });
  writeFileSync(join(local, "notes.md"), "x".repeat(1_900_000));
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
  box.publish("bundled", {
    id: "holder",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      await page.keyboard.press("Control", { delay: 400 }).catch(() => {});
      return { items: [], version: "1.0.0" };
    };\n`,
  });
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
  box.publish("bundled", {
    id: "slowpress",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      await page.keyboard.press("Control", { delay: 200 }).catch(() => {});
      return { items: [], version: "1.0.0" };
    };\n`,
  });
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
  box.publish("bundled", {
    id: "tapper",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      await page.keyboard.press("Control");
      globalThis.__pluginTapped();
      await globalThis.__callerPress;
      await new Promise(() => {});
    };\n`,
  });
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
  box.publish("bundled", {
    id: "shifter",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      await page.keyboard.press("Shift", { delay: 200 }).catch(() => {});
      return { items: [], version: "1.0.0" };
    };\n`,
  });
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
  box.publish("bundled", {
    id: "failup",
    version: "1.0.0",
    body: `export default async (args, { page }) => { await page.hold(); };\n`,
  });
  await assert.rejects(runPluginCommand(new Page(), task, "failup/read"), {
    code: "PLUGIN_BROKEN",
    message: /renderer busy/,
  });
  assert.deepEqual(delivered, ["keyDown", "keyUp"], "cleanup sent the key-up");
});

test("x/post accepts short historical post ids", async () => {
  const { default: post } =
    await import("../../../../ego-plugins/plugins/x/post.mjs");
  for (const args of [{ id: "20" }, { url: "https://x.com/jack/status/20" }]) {
    const visited = [];
    const context = {
      page: {
        async goto(url) {
          visited.push(url);
          throw new Error("stop here");
        },
      },
      fail(code, message) {
        throw Object.assign(new Error(message), { code });
      },
    };
    await assert.rejects(post({ replies: 0, ...args }, context), /stop here/);
    assert.deepEqual(visited, ["https://x.com/i/status/20"]);
  }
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
  const previous = state.cdpOverride;
  state.cdpOverride = async (method, params) => {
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
  box.publish("bundled", {
    id: "inner",
    version: "1.0.0",
    body: `export default async (args, { page }) => page.hold();\n`,
  });
  box.publish("bundled", {
    id: "outer",
    version: "1.0.0",
    body: `export default async (args, { page }) => page.runPlugin("inner/read", {}, { timeout: 10_000 });\n`,
  });
  await assert.rejects(
    runPluginCommand(new Page(), task, "outer/read", {}, { timeout: 60 }),
    { code: "TIMEOUT" },
  );
  // Already released when the outer call reported TIMEOUT.
  assert.deepEqual(releases.sort(), [
    ["keyUp", false],
    ["mouseReleased", false],
  ]);
});

test("a command whose loading outlasts the timeout never starts", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", {
    id: "bigload",
    version: "1.0.0",
    // Module evaluation blocks the event loop past the timeout.
    body: `const until = Date.now() + 60; while (Date.now() < until) {}
      export default async () => { globalThis.__bigloadRan = true; return { items: [], version: "1.0.0" }; };\n`,
  });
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
  box.publish("bundled", {
    id: "blocker",
    version: "1.0.0",
    body: `export default () => {
      const until = Date.now() + 80; while (Date.now() < until) {}
      return { items: [], version: "1.0.0" };
    };\n`,
  });
  await installPlugin("blocker");
  await assert.rejects(
    runPluginCommand(page, task, "blocker/read", {}, { timeout: 20 }),
    { code: "TIMEOUT" },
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
  box.publish("bundled", {
    id: "leaver",
    version: "1.0.0",
    body: `export default async () => {
      await globalThis.__pressShift();
      setTimeout(() => globalThis.__releaseShift().catch(() => {}), 5_000);
      return { items: [], version: "1.0.0" };
    };\n`,
  });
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
  box.publish("bundled", {
    id: "leftover",
    version: "1.0.0",
    body: `export default async (args, { page }) => {
      setTimeout(() => {
        page.evaluate("1").catch((error) => { globalThis.__leftoverError = error.code; });
      }, 30);
      return { items: [], version: "1.0.0" };
    };\n`,
  });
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
  box.publish("bundled", {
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
  box.publish("bundled", {
    id: "outer",
    version: "1.0.0",
    body: `export default async (args, { page }) => page.runPlugin("inner/read", {}, { timeout: 10_000 });\n`,
  });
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

test("an automatic install yields to a pin made while it downloaded", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", { id: "demo", version: "1.0.0" });
  await runPluginCommand(page, task, "demo/read");
  const decidedFrom = { ...readLock().plugins.demo };
  await pinPlugin("demo");
  const newer = join(box.root, "newer", "demo");
  writePlugin(newer, { id: "demo", version: "1.0.1" });
  assert.equal(
    installBundleIf(
      bundleFromDirectory(newer),
      { source: "official" },
      decidedFrom,
    ),
    undefined,
  );
  assert.equal(readLock().plugins.demo.version, "1.0.0");
  assert.equal(readLock().plugins.demo.pinned, true);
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
  box.publish("bundled", { id: "demo", version: "1.0.0" });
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
  box.publish("bundled", {
    id: "demo",
    version: "1.0.0",
    domains: ["example.com"],
  });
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
  box.publish("bundled", { id: "demo", version: "1.0.0" });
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

test("a stale index is refreshed before deciding a space saw every hint", async (t) => {
  const box = sandbox(t);
  box.publish("bundled", { id: "demo", version: "1.0.0" });
  const hintTask = { name: "fresh-space", cdp: async () => ({}) };
  const hintPage = { label: "p5", spaceId: 31, targetId: "T31" };
  const url = async () => "https://news.example.com/x";
  notePageTouched(hintPage, hintTask);
  (await buildRoundHints(url)).commit();

  // A new plugin for the same site appears in the network index.
  box.publish("remote", { id: "newsy", version: "1.0.0" });
  box.expireIndexCache();
  resetHints();
  notePageTouched(hintPage, hintTask);
  const offer = await buildRoundHints(url);
  assert.ok(offer, "the new plugin is hinted");
  assert.match(offer.text, /newsy\/read/);
});

test("round finalizers append after the output and are dropped on a hard stop", async () => {
  resetSink();
  bufferOutput("result\n");
  registerRoundFinalizer(async () => ({ text: "hint" }));
  await runRoundFinalizers();
  const out = [];
  flushSink({ write: (chunk) => out.push(chunk) }, false);
  assert.equal(out.join(""), "result\nhint\n");

  resetSink();
  bufferOutput("result\n");
  registerRoundFinalizer(async () => ({ text: "hint" }));
  markHardStop("stop here");
  await runRoundFinalizers();
  const stopped = [];
  flushSink({ write: (chunk) => stopped.push(chunk) }, false);
  assert.equal(stopped.join(""), "stop here\n");

  // A thrown round drops the trailer, so its finalizers do not run at all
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

test("the index builder and the runtime agree on bundle integrity", (t) => {
  const box = sandbox(t);
  box.publish("bundled", { id: "demo", version: "1.0.0" });
  const index = JSON.parse(
    readFileSync(join(box.root, "bundled", "index.json"), "utf8"),
  );
  const source = join(box.root, "src-bundled-demo-1.0.0", "demo");
  assert.equal(
    index.plugins[0].versions[0].integrity,
    bundleIntegrity(bundleFromDirectory(source)),
  );
});

test("official plugins in ego-plugins/ have valid manifests and existing entries", () => {
  const dir = join(repoRoot, "ego-plugins", "plugins");
  const ids = readdirSync(dir);
  assert.deepEqual(ids.sort(), ["wikipedia", "x"]);
  for (const id of ids) {
    const bundle = bundleFromDirectory(join(dir, id));
    validateManifest(bundle.manifest);
    assert.equal(bundle.manifest.id, id);
    for (const command of Object.values(bundle.manifest.commands)) {
      assert.equal(command.readOnly, true);
      assert.ok(
        command.returns,
        "official commands declare returns to detect site changes",
      );
    }
  }
});
