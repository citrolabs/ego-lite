import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each embedded SDK runs once in its own Node context. Run each case in a new
// context too, including its global console, native hooks and module caches.
function check(scenario, option, runtimeFlags = () => []) {
  const root = mkdtempSync(join(tmpdir(), "ego-mcp-session-"));
  try {
    const child = spawnSync(
      process.execPath,
      [...runtimeFlags(root), "--input-type=module"],
      {
        input: `await (${embedded.toString()})(${scenario.toString()},${JSON.stringify(new URL("../dist/src/", import.meta.url).href)},${JSON.stringify(option)})`,
        encoding: "utf8",
        timeout: 15000,
        env: {
          ...process.env,
          EGO_BROWSER_STATE_DIR: root,
          EGO_BROWSER_PLUGIN_HOME: join(root, "plugins"),
          EGO_BROWSER_PLUGIN_AUTO_UPDATE: "0",
          EGO_BROWSER_PLUGIN_HINTS: "0",
        },
      },
    );
    assert.equal(child.status, 0, child.stderr + (child.error ?? ""));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function embedded(scenario, modules, option) {
  const assert = (await import("node:assert/strict")).default;
  const fs = await import("node:fs");
  const { join } = await import("node:path");
  const { runInThisContext } = await import("node:vm");
  const { createHash } = await import("node:crypto");
  const root = process.env.EGO_BROWSER_STATE_DIR;
  const dir = (name) => fs.mkdirSync(join(root, name), { recursive: true });
  const opts = { version: 2, generation: "g_test" };
  const paths = {
    upload_dir: dir("upload"),
    download_dir: dir("download"),
    screenshot_dir: dir("screenshots"),
  };
  const directory_ids = Object.values(paths).map((path) => {
    const { dev, ino } = fs.lstatSync(path, { bigint: true });
    return [String(dev), String(ino)];
  });
  const control_dir = dir("control");
  const read = (name) =>
    JSON.parse(fs.readFileSync(join(control_dir, name + ".json"), "utf8"));
  const calls = [];
  const spaces = [
    { id: 2, name: "Unrelated", ownership: "agent", profileId: "Default" },
  ];
  const tabs = [
    { targetId: "A", title: "Home", url: "chrome://newtab/", active: true },
  ];
  let startPageError;
  function blockStartPage(
    message = "ego-browser blocks CDP access to all extensions by default. If an extension replaces your homepage or New Tab page, use `const page = await task.newPage()`. For extension development, enable ego://flags/#allow-ego-node-cdp-extension-targets",
  ) {
    // An extension can replace the page without changing its virtual URL.
    tabs[0].url = "chrome://newtab/";
    startPageError = { code: -32000, message };
  }
  let shot = 0;
  const input = [];
  const notify = (method, params, sessionId) =>
    ego.onCDPMessage(JSON.stringify({ method, params, sessionId }));
  globalThis.ego = {
    getFeatures: () => ({ sitePlugins: true }),
    createTaskSpace(name, profileId = "Default") {
      calls.push(["create", name, profileId]);
      if (spaces.some((space) => space.name === name))
        return { error: "duplicate", error_code: "EGO_TASK_SPACE_NAME_IN_USE" };
      spaces.push({ id: 12, name, profileId, ownership: "agent" });
      return { id: 12, name };
    },
    listTaskSpaces() {
      return { taskSpaces: spaces };
    },
    useTaskSpace(id) {
      assert.equal(id, 12);
      calls.push(["use", id]);
      return id;
    },
    listTabs() {
      calls.push(["tabs"]);
      return { tabs };
    },
    createTab(url) {
      const targetId = "B";
      tabs.push({ targetId, title: "Next", url });
      return { targetId };
    },
    handOffTaskSpace() {
      spaces.at(-1).ownership = "agentDelegatedToUser";
      return {};
    },
    closeTaskSpace() {
      calls.push(["close"]);
      spaces.pop();
      return {};
    },
    completeTaskSpace() {
      spaces.at(-1).ownership = "user";
      return {};
    },
    sendCDPMessage(...args) {
      const payload = args.pop();
      const { id, method, params, sessionId } = JSON.parse(payload);
      if (args.length) assert.deepEqual(args, [12]);
      calls.push([method, params, sessionId]);
      let result = {};
      if (method === "Target.attachToTarget") {
        if (params.targetId === "A" && startPageError)
          return queueMicrotask(() =>
            this.onCDPMessage(JSON.stringify({ id, error: startPageError })),
          );
        result = { sessionId: "s_" + params.targetId };
      }
      if (method === "Target.getTargetInfo")
        result = { targetInfo: { browserContextId: "shared", targetId: "A" } };
      if (method === "Target.getTargets")
        result = { targetInfos: [...tabs, { targetId: "foreign" }] };
      if (method === "Target.closeTarget") {
        const index = tabs.findIndex((tab) => tab.targetId === params.targetId);
        if (index >= 0) tabs.splice(index, 1);
        result = { success: index >= 0 };
      }
      if (method === "Runtime.evaluate")
        result = {
          result: {
            value:
              params.expression === "window.devicePixelRatio"
                ? 1
                : { sx: 0, sy: 0, w: 1, h: 1 },
          },
        };
      if (
        method === "Runtime.evaluate" &&
        params.expression === "document.readyState"
      )
        result = { result: { value: "complete" } };
      if (
        method === "Runtime.evaluate" &&
        params.expression.includes("window.fetch")
      )
        result = {
          result: {
            value: {
              status: 200,
              bodyBase64: Buffer.from("reply").toString("base64"),
            },
          },
        };
      if (method === "Page.captureScreenshot") {
        const bytes = Buffer.from(
          "89504e470d0a1a0a0000000d494844520000000100000001",
          "hex",
        );
        bytes.writeUInt32BE(++shot, 16);
        result = { data: option?.png ?? bytes.toString("base64") };
      }
      if (method.startsWith("Input.")) input.push(params.type);
      queueMicrotask(() =>
        this.onCDPMessage(JSON.stringify({ id, result, sessionId })),
      );
    },
  };
  await import(modules + "index.js");
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  let id = 0,
    task = null;
  async function run(body, override = {}) {
    const current = ++id;
    let out = "",
      err = "",
      error;
    globalThis.__egoNodeOutputCapture = {
      take() {
        const result = { stdout: out, stderr: err };
        this.clear();
        return result;
      },
      clear() {
        out = err = "";
      },
    };
    process.stdout.write = (s) => {
      out += s;
      return true;
    };
    process.stderr.write = (s) => {
      err += s;
      return true;
    };
    try {
      process.emit("ego:script-start", { id: current });
      const input = {
        ...opts,
        ...paths,
        task,
        run_id: "r_" + current,
        directory_ids,
        file_limits: {
          max_artifacts: 128,
          capture_files_left: 384,
          capture_bytes_left: 1024 ** 3,
          max_file_bytes: 1024 ** 3,
          max_space_bytes: 1024 ** 3,
          max_space_files: 512,
          used_bytes: 0,
          used_files: 0,
        },
        ...override,
      };
      const begin = "void __egoMcp.begin(" + JSON.stringify(input) + ");\n";
      try {
        if (typeof body === "function") {
          if (current >= 3) __egoMcp.begin(input);
          await body();
        } else await runInThisContext((current >= 3 ? begin : "") + body);
      } catch (e) {
        error = e;
      }
      await Promise.all(
        process
          .listeners("ego:script-end")
          .map((listener) => listener({ id: current, thrown: !!error, error })),
      );
      const result = read(
        current === 1 ? "init" : current === 2 ? "probe" : current + ".ended",
      );
      if (result.task) task = result.task;
      // Test view of published files. The raw wire record has one list of saves.
      const files = result.file_saves
        ?.filter((save) => save.artifact)
        .map(({ artifact, name, operation, target }) => ({
          ...artifact,
          name,
          source: target,
          kind: operation === "fetch" ? "download" : operation,
        }));
      return { out, err, error, ...result, files };
    } finally {
      process.stdout.write = stdout;
      process.stderr.write = stderr;
    }
  }
  try {
    const init = await run(
      "const generation = 'g_test'; void __egoMcp.init(" +
        JSON.stringify({ ...opts, control_dir }) +
        ")",
    );
    const probe = await run("void __egoMcp.probe({version:2,generation})");
    assert.equal(init.phase, "init");
    assert.equal(probe.phase, "probe");
    assert.equal(init.browser_instance, probe.browser_instance);
    assert.equal(init.version, 2);
    assert.equal(probe.version, __egoMcp.version);
    assert.ok(!("capabilities" in probe));
    assert.equal(init.out + probe.out, "");
    await scenario(
      {
        assert,
        run,
        verify: (waitMs = 0) =>
          run(() => globalThis.__egoMcp.verifyTask(waitMs), {
            file_limits: undefined,
            directory_ids: undefined,
          }),
        fs,
        join,
        read,
        control_dir,
        calls,
        spaces,
        tabs,
        blockStartPage,
        notify,
        input,
        paths,
        createHash,
        modules,
      },
      option,
    );
  } catch (error) {
    stderr(error.stack + "\n");
    process.exitCode = 1;
  }
}

test("round cancellation before begin blocks user code and does not poison later runs", () =>
  check(async ({ assert, fs, join, run, control_dir, calls }) => {
    fs.writeFileSync(join(control_dir, "3.cancel"), "");
    const early = await run(() => assert.fail("cancelled script ran"));
    assert.equal(early.error.code, "EGO_MCP_CANCELLED");
    assert.equal(early.execution.entered, false);
    assert.equal(early.err, "[ego-mcp-v2]\n");
    assert.match(early.error.message, /script did not start/);
    assert.equal(early.run_id, "r_3");
    assert.equal(fs.existsSync(join(control_dir, "3.entered.json")), false);
    assert.equal(early.execution.status, "failed");
    assert.equal(early.task, null);
    assert.equal(calls.length, 0);
    const live = await run(() => createTaskSpace("test"));
    assert.equal(live.task.state, "active");
    assert.equal(live.execution.status, "completed");
  }));

test("round cancellation aborts SDK waits, preserves the task and releases the next round", () =>
  check(async ({ assert, fs, join, run, control_dir, modules, input }) => {
    const { abortableSleep } = await import(modules + "plugin-hooks.js");
    const created = await run(() => createTaskSpace("test"));
    const cancelled = await run(async () => {
      const task = await useTaskSpace();
      fs.writeFileSync(join(control_dir, "4.cancel"), "");
      await abortableSleep(5000);
      await task.page("p1").keyboard.press("Enter");
    });
    assert.equal(cancelled.error.code, "EGO_MCP_CANCELLED");
    assert.equal(cancelled.execution.entered, true);
    assert.equal(cancelled.execution.status, "failed");
    assert.deepEqual(cancelled.task, created.task);
    assert.deepEqual(input, []);
    const done = await run(async () => {
      const task = await useTaskSpace();
      await task.finish({ keep: [] });
    });
    assert.equal(done.task.state, "finished");
  }));

for (const replies of [true, false]) {
  test(`cancelled browser commands require their replies (reply = ${replies})`, () => {
    const scenario = async ({ assert, fs, join, run, control_dir }, reply) => {
      const native = ego.sendCDPMessage.bind(ego);
      let acknowledged = false;
      ego.sendCDPMessage = (payload) => {
        const { id, method, params } = JSON.parse(payload);
        if (
          method !== "Runtime.evaluate" ||
          !params.expression?.includes("pendingEvaluation")
        )
          return native(payload);
        fs.writeFileSync(join(control_dir, "4.cancel"), "");
        if (reply)
          setTimeout(() => {
            acknowledged = true;
            ego.onCDPMessage(
              JSON.stringify({ id, result: { result: { value: 1 } } }),
            );
          }, 250);
      };
      const created = await run(() => createTaskSpace("test"));
      const interrupted = await run(async () => {
        const page = (await useTaskSpace()).page("p1");
        await page.evaluate("pendingEvaluation()");
      });
      if (reply) {
        assert.equal(acknowledged, true);
        assert.equal(interrupted.error.code, "EGO_MCP_CANCELLED");
        assert.deepEqual(interrupted.task, created.task);
        assert.equal(
          (await run(() => useTaskSpace())).execution.status,
          "completed",
        );
      } else {
        assert.equal(interrupted.error.code, "EGO_MCP_OUTCOME_UNKNOWN");
        assert.deepEqual(interrupted.files, []);
      }
    };
    check(scenario, replies);
  });
}

for (const [release, reply] of [
  ["keyUp", "success"],
  ["mouseReleased", "success"],
  ["keyUp", "missing"],
  ["mouseReleased", "error"],
]) {
  test(`cancellation does not send a second ${release} (reply = ${reply})`, () =>
    check(
      async ({ assert, fs, join, run, control_dir }, [release, reply]) => {
        const native = ego.sendCDPMessage.bind(ego);
        let sent = 0,
          acknowledged = false;
        ego.sendCDPMessage = (payload) => {
          const { id, method, params } = JSON.parse(payload);
          if (
            !method.startsWith("Input.") ||
            params.type !== release ||
            ++sent > 1
          )
            return native(payload);
          fs.writeFileSync(join(control_dir, "4.cancel"), "");
          if (reply !== "missing") {
            setTimeout(() => {
              acknowledged = true;
              const response =
                reply === "success"
                  ? { result: {} }
                  : { error: { message: "release failed" } };
              ego.onCDPMessage(JSON.stringify({ id, ...response }));
            }, 250);
          }
        };
        await run(() => createTaskSpace("test"));
        const result = await run(async () => {
          const page = (await useTaskSpace()).page("p1");
          if (release === "keyUp") await page.keyboard.press("Enter");
          else await page.mouse.click(12, 12);
        });
        assert.equal(sent, 1);
        assert.equal(acknowledged, reply !== "missing");
        if (reply === "success") {
          assert.equal(result.error.code, "EGO_MCP_CANCELLED");
          assert.equal(
            (await run(() => useTaskSpace())).execution.status,
            "completed",
          );
        } else {
          assert.equal(result.error.code, "EGO_MCP_OUTCOME_UNKNOWN");
        }
      },
      [release, reply],
    ));
}

test("host cancellation still waits for a command that timed out locally", () =>
  check(async ({ assert, fs, join, run, control_dir, modules }) => {
    const { abortableSleep } = await import(modules + "plugin-hooks.js");
    process.env.EGO_BROWSER_RESPONSE_TIMEOUT_MS = "100";
    const native = ego.sendCDPMessage.bind(ego);
    ego.sendCDPMessage = (payload) => {
      const { method, params } = JSON.parse(payload);
      if (
        method === "Runtime.evaluate" &&
        params.expression?.includes("silentEvaluation")
      )
        return;
      return native(payload);
    };
    await run(() => createTaskSpace("test"));
    const interrupted = await run(async () => {
      const page = (await useTaskSpace()).page("p1");
      await assert.rejects(page.evaluate("silentEvaluation()"), /timed out/);
      fs.writeFileSync(join(control_dir, "4.cancel"), "");
      await abortableSleep(5000);
    });
    assert.equal(
      interrupted.error.code,
      "EGO_MCP_OUTCOME_UNKNOWN",
      interrupted.error.message,
    );
    assert.deepEqual(interrupted.files, []);
  }));

test("a failed directory preflight does not enter JS or change the bound task", () =>
  check(async ({ assert, run, calls }) => {
    const initial = await run(() => createTaskSpace("original"));
    const before = calls.length;
    for (const directory_ids of [
      undefined,
      [
        ["0", "0"],
        ["0", "0"],
        ["0", "0"],
      ],
    ]) {
      const refused = await run(() => assert.fail("script ran"), {
        directory_ids,
      });
      assert.equal(refused.error.code, "EGO_MCP_FILE_UNAVAILABLE");
      assert.equal(refused.execution.entered, false);
      assert.equal(refused.run_id, "r_" + refused.round_id);
      assert.equal(refused.task, null);
      assert.equal(calls.length, before);
    }
    assert.equal((await run(() => useTaskSpace())).task.id, initial.task.id);
  }));

test("invalid and expired round deadlines never reach user statements", () =>
  check(async ({ assert, run, calls }) => {
    for (const deadline_ms of [
      null,
      "123",
      -1,
      0,
      1.25,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const result = await run(() => createTaskSpace("test"), { deadline_ms });
      assert.equal(result.execution.entered, false);
      assert.match(result.error.message, /deadline_ms/);
    }
    const expired = await run(() => createTaskSpace("test"), {
      deadline_ms: Date.now() - 1,
    });
    assert.equal(expired.error.code, "EGO_MCP_TIMEOUT");
    assert.equal(expired.execution.entered, false);
    assert.match(expired.error.message, /script did not start/);
    assert.equal(expired.run_id, "r_" + expired.round_id);
    assert.equal(expired.execution.status, "failed");
    assert.equal(expired.task, null);
    assert.deepEqual(calls, []);
    assert.equal(
      (await run(() => createTaskSpace("test"))).task.state,
      "active",
    );
  }));

test("an overdue timer cannot let the next SDK command through", () =>
  check(async ({ assert, run, modules, input }) => {
    const { browserCdp } = await import(modules + "browser-runtime.js");
    const now = Date.now;
    let result;
    try {
      const deadline_ms = now() + 1000;
      result = await run(
        async () => {
          // No event-loop turn before this send. The native timer is still pending.
          Date.now = () => deadline_ms - 50;
          await browserCdp(
            "Input.dispatchKeyEvent",
            { type: "rawKeyDown", code: "Enter" },
            "s_A",
          );
        },
        { deadline_ms },
      );
    } finally {
      Date.now = now;
    }
    assert.equal(result.error?.code, "EGO_MCP_TIMEOUT");
    assert.deepEqual(input, []);
  }));

test("short round budgets stop SDK waits, disarm them and allow follow-ups", () =>
  check(async ({ assert, run, calls, input }) => {
    let page;
    const initial = await run(async () => {
      page = (await createTaskSpace("test")).page("p1");
    });
    for (const wait of [
      () => page.waitForTimeout(5000),
      () => page.waitForEvent("popup"),
      () => page.waitForEvent("download"),
      () => page.waitForFileChooser(),
      () => page.keyboard.press("Shift", { delay: 5000 }),
    ]) {
      const deadline_ms = Date.now() + 350;
      const result = await run(wait, { deadline_ms });
      assert.equal(
        result.error?.code,
        "EGO_MCP_TIMEOUT",
        result.error?.message,
      );
      assert.equal(result.execution.status, "failed");
      assert.deepEqual(result.task, initial.task);
      assert.ok(Date.now() < deadline_ms);
    }
    assert.deepEqual(input, ["rawKeyDown", "keyUp"]);
    assert.equal(
      calls.filter(
        ([m, p]) =>
          m === "Page.setDownloadBehavior" && p.behavior === "default",
      ).length,
      1,
    );
    // The explicit wait and the keyboard action each arm a chooser.
    assert.deepEqual(
      calls
        .filter(([m]) => m === "Page.setInterceptFileChooserDialog")
        .map(([, p]) => p.enabled),
      [true, false, true, false],
    );
    assert.equal(
      (await run(() => page.waitForTimeout(1))).execution.status,
      "completed",
    );
  }));

test("a caught interruption stops SDK work without claiming that user JS exited", () =>
  check(async ({ assert, run, fs, join, control_dir, input }) => {
    let continued = false;
    const result = await run(async () => {
      const page = (await createTaskSpace("test")).page("p1");
      fs.writeFileSync(join(control_dir, "3.cancel"), "");
      await assert.rejects(page.waitForEvent("popup"), {
        code: "EGO_MCP_CANCELLED",
      });
      await assert.rejects(page.keyboard.press("x"), {
        code: "EGO_MCP_CANCELLED",
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(fs.existsSync(join(control_dir, "3.ended.json")), false);
      continued = true;
    });
    assert.equal(continued, true, result.error?.message);
    assert.equal(result.execution.status, "completed");
    assert.deepEqual(input, []);
  }));

for (const exit of [
  "return",
  "throw",
  "cancel before next poll",
  "concurrent rejection",
]) {
  test("unconfirmed CDP freezes and withholds output after " + exit, () =>
    check(async ({ assert, run, modules, fs, control_dir, join }, exit) => {
      const { browserCdp } = await import(modules + "browser-runtime.js");
      const native = ego.sendCDPMessage.bind(ego);
      let sends = 0;
      ego.sendCDPMessage = (payload) => {
        const { method, params } = JSON.parse(payload);
        if (
          method !== "Runtime.evaluate" ||
          params.expression !== "submitOrder()"
        )
          return native(payload);
        sends++;
      };
      const result = await run(
        async () => {
          await (await createTaskSpace("test")).page("p1").screenshot();
          console.log("withhold this");
          const command = browserCdp(
            "Runtime.evaluate",
            { expression: "submitOrder()" },
            "s_A",
            10,
          );
          if (exit === "concurrent rejection")
            return Promise.all([
              command,
              Promise.reject(new Error("sibling rejected")),
            ]);
          if (exit === "throw") return command;
          await assert.rejects(command, /timed out/);
          if (exit === "cancel before next poll")
            fs.writeFileSync(join(control_dir, "3.cancel"), "");
        },
        { deadline_ms: Date.now() + 350 },
      );
      assert.equal(result.execution.status, "stopped");
      assert.equal(result.error?.code, "EGO_MCP_OUTCOME_UNKNOWN");
      assert.equal(result.out, "[ego-mcp-v2]\n");
      for (const key of ["pages", "file_saves", "notices"])
        assert.deepEqual(result[key], []);
      const later = await run(() => useTaskSpace());
      assert.equal(later.execution.entered, false);
      assert.equal(sends, 1);
    }, exit),
  );
}

test("a rejected sibling waits for every original CDP reply including replies after cancellation", () =>
  check(async ({ assert, run, modules }) => {
    const { browserCdp } = await import(modules + "browser-runtime.js");
    const native = ego.sendCDPMessage.bind(ego);
    const replies = [];
    ego.sendCDPMessage = (payload) => {
      const { method, id, params } = JSON.parse(payload);
      if (method !== "Runtime.evaluate") return native(payload);
      setTimeout(
        () => {
          replies.push(params.expression);
          ego.onCDPMessage(JSON.stringify({ id, result: {} }));
        },
        params.expression === "first()" ? 95 : 20,
      );
    };
    const result = await run(async () =>
      Promise.all([
        browserCdp("Runtime.evaluate", { expression: "first()" }, "s_A"),
        browserCdp("Runtime.evaluate", { expression: "second()" }, "s_B"),
        Promise.reject(new Error("sibling rejected")),
      ]),
    );
    assert.deepEqual(replies, ["second()", "first()"]);
    assert.equal(result.execution.status, "failed");
    assert.equal(result.error.message, "sibling rejected");
    assert.equal((await run(() => {})).execution.status, "completed");
  }));

test("a late release ACK after local timeout is never replaced by another release", () =>
  check(async ({ assert, run, modules }) => {
    const { browserCdp } = await import(modules + "browser-runtime.js");
    const native = ego.sendCDPMessage.bind(ego);
    const sent = [];
    let replies = 0;
    ego.sendCDPMessage = (payload) => {
      const { id, params } = JSON.parse(payload);
      if (!["keyUp", "mouseReleased"].includes(params.type))
        return native(payload);
      sent.push(params.type);
      setTimeout(() => {
        replies++;
        ego.onCDPMessage(JSON.stringify({ id, result: {} }));
      }, 60);
    };
    for (const [method, press, release, extra] of [
      ["Input.dispatchKeyEvent", "rawKeyDown", "keyUp", { code: "Enter" }],
      [
        "Input.dispatchMouseEvent",
        "mousePressed",
        "mouseReleased",
        { button: "left" },
      ],
    ]) {
      const result = await run(async () => {
        await browserCdp(method, { type: press, ...extra }, "s_A");
        await assert.rejects(
          browserCdp(method, { type: release, ...extra }, "s_A", 10),
          /timed out/,
        );
        if (release === "keyUp")
          await new Promise((resolve) => setTimeout(resolve, 100));
      });
      assert.equal(result.execution.status, "completed");
      assert.equal(replies, sent.length);
    }
    assert.deepEqual(sent, ["keyUp", "mouseReleased"]);
  }));

test("late cleanup releases use the original ACK even after their local timer expires", () =>
  check(async ({ assert, run }) => {
    const native = ego.sendCDPMessage.bind(ego);
    let sends = 0,
      replies = 0;
    ego.sendCDPMessage = (payload) => {
      const { id, params } = JSON.parse(payload);
      if (!["keyUp", "mouseReleased"].includes(params.type))
        return native(payload);
      sends++;
      setTimeout(() => {
        replies++;
        ego.onCDPMessage(JSON.stringify({ id, result: {} }));
      }, 1050);
    };
    const result = await run(async () => {
      const page = (await createTaskSpace("test")).page("p1");
      await page.keyboard.down("Shift");
      await page.mouse.down();
    });
    assert.equal(result.execution.status, "completed", result.error?.message);
    assert.equal(sends, 2);
    assert.equal(replies, 2);
  }));

test("a cancelled read-only probe does not turn a stopped wait into an uncertain action", () =>
  check(async ({ assert, run, modules, fs, join, control_dir }) => {
    const { browserCdp } = await import(modules + "browser-runtime.js");
    const native = ego.sendCDPMessage.bind(ego);
    ego.sendCDPMessage = (payload) => {
      if (JSON.parse(payload).method !== "Page.getFrameTree")
        return native(payload);
      fs.writeFileSync(join(control_dir, "3.cancel"), "");
    };
    const result = await run(() => browserCdp("Page.getFrameTree", {}, "s_A"));
    assert.equal(result.error.code, "EGO_MCP_CANCELLED");
    assert.equal(
      (await run(() => createTaskSpace("test"))).task.state,
      "active",
    );
  }));

test("an id-less native send error cannot settle concurrent browser commands", () =>
  check(async ({ assert, run, modules }) => {
    const { browserCdp } = await import(modules + "browser-runtime.js");
    let rejected = false;
    ego.sendCDPMessage = () => {
      if (rejected) return;
      rejected = true;
      queueMicrotask(() =>
        ego.onSendCDPMessageError("denied", "EGO_CDP_SEND_FAILED"),
      );
    };
    const result = await run(
      () =>
        Promise.all([
          browserCdp("Runtime.evaluate", { expression: "first()" }, "s_A"),
          browserCdp("Runtime.evaluate", { expression: "second()" }, "s_B"),
        ]),
      { deadline_ms: Date.now() + 350 },
    );
    assert.equal(result.error?.code, "EGO_MCP_OUTCOME_UNKNOWN");
  }));

test("a finalizer cannot hide an unconfirmed command or publish its own output", () =>
  check(async ({ assert, run, modules }) => {
    const { browserCdp } = await import(modules + "browser-runtime.js");
    const { registerRoundFinalizer } = await import(modules + "output-sink.js");
    ego.sendCDPMessage = (payload) => {
      const { id } = JSON.parse(payload);
      queueMicrotask(() =>
        ego.onCDPMessage(JSON.stringify({ id, error: null })),
      );
    };
    const result = await run(async () => {
      console.log("withhold this");
      registerRoundFinalizer(async () => {
        await browserCdp(
          "Runtime.evaluate",
          { expression: "late()" },
          "s_A",
          10,
        ).catch(() => {});
        return { text: "late result" };
      });
    });
    assert.equal(result.error?.code, "EGO_MCP_OUTCOME_UNKNOWN");
    assert.equal(result.out, "[ego-mcp-v2]\n");
    assert.deepEqual(result.notices, []);
  }));

for (const failure of [
  "transient",
  "persistent",
  "takeover",
  "profile",
  "first",
  "pending",
]) {
  test("final inventory failure: " + failure, () =>
    check(async ({ assert, run, spaces, modules }, mode) => {
      let count = 0;
      const original = ego.listTabs;
      const initial =
        mode === "first" ? null : await run(() => createTaskSpace("inventory"));
      const result = await run(async () => {
        if (!initial) await createTaskSpace("inventory");
        if (mode === "pending") {
          ego.createTab = () => new Promise(() => {});
          const { invokeEgo } = await import(modules + "ego-errors.js");
          void invokeEgo("task.newPage", () => ego.createTab());
        }
        console.log("private inventory");
        cliLog("private CLI log");
        ego.listTabs = () => {
          count++;
          if (mode === "transient" && count > 1) return original();
          if (mode === "takeover")
            spaces.at(-1).ownership = "agentDelegatedToUser";
          if (mode === "profile") spaces.at(-1).profileId = "other";
          throw Error("tab inventory failed");
        };
      });
      if (mode === "transient") {
        assert.equal(count, 2);
        assert.equal(result.execution.status, "completed");
        assert.equal(result.pages[0].title, "Home");
        assert.match(result.out, /private inventory/);
        return;
      }
      assert.equal(result.out, "[ego-mcp-v2]\n");
      assert.doesNotMatch(result.err, /private/);
      assert.deepEqual(result.pages, []);
      assert.deepEqual(result.file_saves, []);
      if (mode === "persistent") {
        assert.equal(count, 2);
        assert.deepEqual(result.execution, {
          entered: true,
          status: "reset_required",
        });
        assert.equal(result.error, null);
        assert.deepEqual(result.task, initial.task);
        assert.equal(
          (await run(() => useTaskSpace())).execution.entered,
          false,
        );
      } else {
        assert.ok(count <= 1);
        assert.equal(result.execution.status, "stopped");
        assert.equal(
          result.error.code,
          mode === "takeover"
            ? "EGO_TASK_SPACE_USER_IN_CONTROL"
            : mode === "profile"
              ? "EGO_TASK_SPACE_INACTIVE"
              : "EGO_MCP_OUTCOME_UNKNOWN",
        );
      }
    }, failure),
  );
}

test("MCP handshake, lexical reuse, script errors and isolation of detached output", () =>
  check(async ({ assert, run, read, fs, join, control_dir }) => {
    const bad = await run("const invalid = ;");
    assert.equal(bad.error.code, "SyntaxError");
    assert.equal(bad.err, "[ego-mcp-v2]\n");
    assert.equal(bad.execution.entered, false);
    assert.equal(bad.run_id, null);
    assert.ok(!fs.existsSync(join(control_dir, "3.entered.json")));
    const a = await run(
      "const x=41; console.log(x); console.warn('look');cliLog('ok')",
    );
    assert.equal(a.out, "[ego-mcp-v2]\n41\nok\n");
    assert.equal(a.err, "[warn] look\n");
    assert.equal(a.task, null);
    assert.deepEqual(read("4.entered"), {
      version: 2,
      phase: "entered",
      round_id: 4,
      generation: "g_test",
      run_id: "r_4",
    });
    const b = await run(
      "console.info(x+1); throw new SyntaxError('during execution')",
    );
    assert.equal(b.out, "[ego-mcp-v2]\n42\n");
    assert.equal(b.execution.entered, true);
    assert.equal(b.execution.status, "failed");
    assert.equal(b.error.code, "SyntaxError");
    assert.equal(b.err, "");
    let old;
    await run(() => {
      old = new Promise((resolve) =>
        setTimeout(() => {
          console.log("old");
          resolve();
        }, 10),
      );
    });
    const c = await run(async () => {
      await old;
      console.log('{"success":false}');
    });
    assert.equal(c.out, '[ego-mcp-v2]\n{"success":false}\n');
    for (let i = 0; i < 100; i++)
      assert.equal((await run("console.log(x+1)")).out, "[ego-mcp-v2]\n42\n");
    const wrong = await run(
      () => {
        throw new Error("must not run");
      },
      { generation: "other" },
    );
    assert.equal(wrong.execution.entered, false);
    assert.match(wrong.error.message, /cannot be verified/);
  }));

for (const scenario of [
  "blank",
  "extension",
  "business",
  "takeover",
  "navigation",
]) {
  test(`newPage quick start leaves the initial Page alone (${scenario})`, () =>
    check(
      async (
        { assert, run, calls, tabs, spaces, blockStartPage },
        scenario,
      ) => {
        if (scenario === "business") tabs[0].url = "https://user.test/";
        if (scenario === "extension") blockStartPage();
        const native = ego.sendCDPMessage.bind(ego);
        ego.sendCDPMessage = (payload) => {
          const { id, method, params, sessionId } = JSON.parse(payload);
          if (scenario === "takeover" && method === "Target.attachToTarget")
            spaces.at(-1).ownership = "agentDelegatedToUser";
          if (scenario === "navigation" && method === "Page.navigate") {
            calls.push([method, params, sessionId]);
            return queueMicrotask(() =>
              ego.onCDPMessage(
                JSON.stringify({
                  id,
                  error: { code: -32000, message: "navigation failed" },
                }),
              ),
            );
          }
          return native(payload);
        };
        const result = await run(async () => {
          const task = await createTaskSpace("test");
          assert.equal(typeof task.open, "undefined");
          const page = await task.newPage();
          await page.goto("https://example.test");
          assert.equal(page.label, "p2");
        });
        assert.equal(
          result.execution.status,
          scenario === "takeover"
            ? "stopped"
            : scenario === "navigation"
              ? "failed"
              : "completed",
          result.error?.message,
        );
        assert.equal(tabs.length, 2);
        assert.deepEqual(
          calls
            .filter(([method]) => method === "Target.attachToTarget")
            .map(([, params]) => params.targetId),
          ["B"],
        );
        assert.deepEqual(
          calls.filter(([method]) => method === "Page.navigate"),
          scenario === "takeover"
            ? []
            : [["Page.navigate", { url: "https://example.test" }, "s_B"]],
        );
        if (scenario === "business")
          assert.equal(result.pages[0].openedBy, "unknown");
      },
      scenario,
    ));
}

test("an uncaught extension denial preserves the start page and offers safe recovery", () =>
  check(async ({ assert, run, calls, tabs, spaces, blockStartPage }) => {
    blockStartPage();
    const failed = await run(
      'const page = createTaskSpace("test").then(t => t.page("p1")); page.then(p => p.goto("https://example.test"))',
    );
    assert.equal(failed.execution.status, "failed");
    assert.equal(failed.task.state, "active");
    assert.match(
      failed.error.message,
      /extension page.*Leave it open.*do not retry/,
    );
    assert.match(
      failed.error.message,
      /fresh name[\s\S]*var sitePage = await \(await useTaskSpace\(\)\)\.newPage\(\)[\s\S]*await sitePage\.goto/,
    );
    assert.doesNotMatch(
      failed.error.message,
      /const (page|task)\b|flags|\.close\(/,
    );
    assert.equal(
      calls.filter(([method]) => method === "Target.attachToTarget").length,
      1,
    );
    assert.equal(tabs.length, 1);
    assert.ok(!calls.some(([method]) => method === "Page.navigate"));
    const next = await run(async () => {
      const sitePage = await (await useTaskSpace()).newPage();
      await sitePage.goto("https://example.test");
    });
    assert.equal(next.execution.status, "completed", next.error?.message);
    assert.deepEqual(
      next.pages.map((p) => p.label),
      ["p1", "p2"],
    );
    const stopped = await run(async () => {
      try {
        await (await page).goto("https://example.test");
      } finally {
        spaces.at(-1).ownership = "agentDelegatedToUser";
      }
    });
    assert.equal(stopped.execution.status, "stopped");
    assert.equal(stopped.error.code, "EGO_TASK_SPACE_USER_IN_CONTROL");
    assert.doesNotMatch(JSON.stringify(stopped), /extension|sitePage|newPage/);
  }));

test("one task, duplicate names, CLI guards and cross-round page inventory", () =>
  check(async ({ assert, run, calls, tabs, spaces }) => {
    let task, page;
    const first = await run(async () => {
      assert.equal(typeof globalThis.egoRepl, "undefined");
      await assert.rejects(useTaskSpace(), /no task to restore/);
      await assert.rejects(createTaskSpace(" "), /non-empty/);
      await assert.rejects(
        createTaskSpace("test", { profileId: " " }),
        /non-empty/,
      );
      await assert.rejects(
        createTaskSpace("test", { name: "extra" }),
        /unknown option/,
      );
      await assert.rejects(createTaskSpace("test", {}, true), /only name/);
      const creating = createTaskSpace("Unrelated", { profileId: "Profile 2" });
      await assert.rejects(createTaskSpace("Unrelated"), /progress|already/);
      task = await creating;
      assert.equal(await ego.helpers.useTaskSpace(), task);
      await assert.rejects(createTaskSpace("Unrelated"), /already/);
      await assert.rejects(ego.helpers.createTaskSpace("different"), /already/);
      for (const arg of ["Unrelated", 2, 12, undefined, null]) {
        await assert.rejects(useTaskSpace(arg), /no arguments/);
      }
      await assert.rejects(__egoMcp.verifyTask(0), /dedicated/);
      page = task.page("p1");
      assert.equal(Reflect.set(task, "id", 2), false);
      assert.equal(Reflect.set(page, "spaceId", 2), false);
      for (const fn of [
        listTaskSpaces,
        claimTaskSpace,
        takeOverTaskSpace,
        ego.helpers.switchTaskSpace,
      ]) {
        await assert.rejects(async () => fn(2), {
          error_code: "EGO_MCP_HELPER_UNAVAILABLE",
        });
      }
      console.log(task.id);
    });
    assert.equal(first.execution.status, "completed", first.error?.message);
    assert.equal(first.task.id, 12);
    assert.match(first.task.name, /^Unrelated · /);
    assert.equal(first.task.profileId, "Profile 2");
    assert.equal(first.pages[0].label, "p1");
    assert.equal(calls.filter(([method]) => method === "create").length, 2);
    assert.equal(spaces[0].ownership, "agent");
    assert.equal(first.out, "[ego-mcp-v2]\n12\n");
    tabs.splice(0, 1, { targetId: "C", title: "Later", active: true });
    const later = await run(async () => {
      await assert.rejects(page.info(), /p1/);
    });
    assert.equal(later.execution.status, "completed", later.error?.message);
    assert.deepEqual(
      later.pages.map((p) => p.label),
      ["p2"],
    );
    assert.equal(later.pages[0].openedBy, "unknown");
    const end = await run(() => task.finish({ keep: [] }));
    assert.equal(end.task.state, "finished", end.error?.message);
    assert.equal(end.execution.status, "completed");
    assert.ok(!calls.some(([method]) => method === "close"));
    assert.equal(spaces.at(-1).ownership, "user");
  }));

test("MCP recovers only a verified browser instance, numeric task and profile", () =>
  check(async ({ assert, run, calls, spaces }) => {
    spaces.push({
      id: 12,
      name: "renamed",
      profileId: "Default",
      ownership: "agent",
    });
    const snapshot = {
      id: 12,
      name: "original",
      profileId: "Default",
      state: "active",
      browser_instance: "browser-host:" + process.ppid,
    };
    const wrong = await run(() => {}, {
      task: { ...snapshot, browser_instance: "another" },
    });
    assert.equal(wrong.execution.entered, false);
    let task;
    const restored = await run(
      async () => {
        task = await useTaskSpace();
        await task.tabs();
      },
      { task: snapshot },
    );
    assert.equal(restored.task.state, "active", restored.error?.message);
    assert.equal(restored.pages[0].label, "p1");
    assert.equal(restored.pages[0].openedBy, "unknown");
    spaces.at(-1).profileId = "Profile 2";
    const invalid = await run(() => task.tabs());
    assert.equal(invalid.task.state, "invalid");
    assert.equal(invalid.execution.status, "stopped");
    assert.equal(calls.filter(([method]) => method === "create").length, 0);
  }));

test("the host probe uses the original binding even when public helpers are shadowed", () =>
  check(async ({ assert, run, verify, calls, spaces }) => {
    const empty = await verify(0);
    assert.equal(empty.execution.status, "failed");
    assert.equal(empty.task, null);
    assert.equal(calls.length, 0);
    const created = await run(() => createTaskSpace("test"));
    assert.equal(created.task.id, 12);
    globalThis.useTaskSpace = globalThis.createTaskSpace = () => {
      throw new Error("shadowed");
    };
    const active = await verify(0);
    assert.equal(active.execution.status, "completed", active.error?.message);
    assert.deepEqual(active.task, created.task);
    spaces.pop();
    const gone = await verify(0);
    assert.equal(gone.execution.status, "stopped");
    assert.equal(gone.task.state, "invalid");
    assert.equal(gone.error.code, "EGO_TASK_SPACE_INACTIVE");
    assert.equal(calls.filter(([name]) => name === "create").length, 1);
  }));

test("cancelling a handoff wait preserves the paused binding until a verified return", () =>
  check(
    async ({ assert, run, verify, spaces, calls, fs, join, control_dir }) => {
      let task;
      const handed = await run(async () => {
        task = await createTaskSpace("test");
        await task.handOff();
      });
      const before = calls.length;
      const list = ego.listTaskSpaces;
      let reads = 0;
      ego.listTaskSpaces = () => {
        reads++;
        fs.writeFileSync(join(control_dir, "4.cancel"), "");
        return list();
      };
      const during = await verify(15000);
      assert.equal(reads, 1);
      fs.writeFileSync(join(control_dir, "5.cancel"), "");
      const early = await verify(15000);
      assert.equal(reads, 1);
      ego.listTaskSpaces = list;
      for (const paused of [during, early]) {
        assert.equal(paused.execution.status, "stopped");
        assert.equal(paused.error.code, "EGO_TASK_SPACE_USER_IN_CONTROL");
        assert.deepEqual(paused.task, handed.task);
        assert.deepEqual(paused.control, { kind: "user_control" });
        assert.deepEqual(paused.pages, []);
        assert.deepEqual(paused.files, []);
        assert.equal(paused.out, "[ego-mcp-v2]\n");
      }
      assert.deepEqual(calls.slice(before), []);
      assert.deepEqual((await verify()).control, { kind: "user_control" });
      spaces.at(-1).ownership = "agent";
      assert.deepEqual((await verify()).control, { kind: "returned" });
      const resumed = await run(async () => {
        assert.equal(await useTaskSpace(), task);
        await task.tabs();
      });
      assert.equal(
        resumed.execution.status,
        "completed",
        resumed.error?.message,
      );
    },
  ));

test("a failed verification cannot announce a return based on a later read", () =>
  check(async ({ assert, run, verify, spaces }) => {
    await run(async () => (await createTaskSpace("test")).handOff());
    spaces.at(-1).ownership = "agent";
    const list = ego.listTaskSpaces;
    ego.listTaskSpaces = () => {
      ego.listTaskSpaces = list;
      throw new Error("read failed");
    };
    const result = await verify(0);
    assert.equal(result.execution.status, "stopped");
    assert.equal(result.error.code, "EGO_MCP_OUTCOME_UNKNOWN");
    assert.equal(result.control, undefined);
    assert.deepEqual(result.pages, []);
  }));

test("an ownership read started before handoff cannot restore the current round", () =>
  check(async ({ assert, run, verify, spaces, calls }) => {
    let task;
    const result = await run(async () => {
      task = await createTaskSpace("test");
      const list = ego.listTaskSpaces;
      let release;
      const started = new Promise((resolve) => {
        ego.listTaskSpaces = () => {
          ego.listTaskSpaces = list;
          const snapshot = structuredClone(list());
          return new Promise((grant) => {
            release = () => grant(snapshot);
            resolve();
          });
        };
      });
      const pending = useTaskSpace();
      await started;
      await task.handOff();
      const n = calls.length;
      spaces.at(-1).ownership = "agent";
      release();
      await assert.rejects(pending, /stopped/);
      await assert.rejects(task.tabs());
      assert.equal(calls.length, n);
      console.log("private");
    });
    assert.equal(result.execution.status, "completed", result.error?.message);
    assert.deepEqual(result.control, { kind: "handed_off" });
    assert.equal(result.out, "[ego-mcp-v2]\n");
    assert.deepEqual((await verify()).control, { kind: "returned" });
    assert.equal((await run(() => task.tabs())).execution.status, "completed");
  }));

test("a caught takeover discards business output, control probes wait without reclaiming", () =>
  check(async ({ assert, run, verify, spaces, calls }) => {
    let task;
    await run(async () => {
      task = await createTaskSpace("test");
    });
    spaces.at(-1).ownership = "agentDelegatedToUser";
    const stopped = await run(async () => {
      console.log("secret");
      try {
        await task.tabs();
      } catch {}
      console.error("hidden");
    });
    assert.equal(stopped.task.state, "user_control");
    assert.deepEqual(stopped.control, { kind: "user_control" });
    assert.equal(stopped.execution.status, "stopped");
    assert.equal(stopped.out, "[ego-mcp-v2]\n");
    assert.doesNotMatch(stopped.err, /secret|hidden|takeOverTaskSpace/);
    assert.equal(stopped.error.code, "EGO_TASK_SPACE_USER_IN_CONTROL");
    const before = calls.length;
    const waiting = await verify(30);
    assert.equal(waiting.execution.status, "stopped");
    assert.deepEqual(waiting.control, { kind: "user_control" });
    assert.deepEqual(calls.slice(before), []);
    setTimeout(() => {
      spaces.at(-1).ownership = "agent";
    }, 10);
    const returned = await verify(150);
    assert.equal(
      returned.execution.status,
      "completed",
      returned.error?.message,
    );
    assert.equal(returned.task.state, "active");
    assert.deepEqual(returned.control, { kind: "returned" });
    assert.equal(returned.out, "[ego-mcp-v2]\n");
    const ended = await run(() => task.finish({ keep: "all" }));
    assert.equal(ended.task.state, "finished");
    assert.equal(ended.control, undefined);
    assert.equal(ended.pages[0].label, "p1");
    assert.ok(!calls.some(([method]) => method === "close"));
  }));

test("only a successful explicit handoff completes, without releasing any output", () =>
  check(async ({ assert, run, verify, spaces, tabs, calls }) => {
    let task;
    const handoff = await run(async () => {
      task = await createTaskSpace("test");
      await task.page("p1").screenshot();
      console.log("private");
      await task.handOff();
      console.error("suppressed");
      process.stdout.write("suppressed");
      process.stderr.write("suppressed");
    });
    assert.equal(handoff.execution.status, "completed", handoff.error?.message);
    assert.deepEqual(handoff.control, { kind: "handed_off" });
    assert.equal(handoff.task.state, "user_control");
    assert.equal(handoff.error, null);
    assert.equal(handoff.out, "[ego-mcp-v2]\n");
    assert.equal(handoff.err, "");
    for (const key of ["file_saves", "pages", "notices"])
      assert.deepEqual(handoff[key], []);
    const before = calls.length;
    const blocked = await verify();
    assert.equal(blocked.execution.status, "stopped");
    assert.deepEqual(blocked.control, { kind: "user_control" });
    assert.deepEqual(calls.slice(before), []);
    tabs.push({ targetId: "personal", title: "User", active: false });
    spaces.at(-1).ownership = "agent";
    const restored = await verify();
    assert.deepEqual(restored.control, { kind: "returned" });
    assert.equal(restored.pages[1].openedBy, "unknown");
    assert.equal((await run(() => task.tabs())).control, undefined);
    const ended = await run(() => task.finish({ keep: [] }));
    assert.equal(ended.task.state, "finished");
    assert.deepEqual(
      tabs.map((tab) => tab.targetId),
      ["personal"],
    );
    assert.equal(ended.pages[0].openedBy, "unknown");
  }));

test("takeover reclaims only this round's private copies and preserves explicit originals", () =>
  check(async ({ assert, run, spaces, fs, join, paths }) => {
    let task, page;
    const published = await run(async () => {
      task = await createTaskSpace("test");
      page = task.page("p1");
      await page.screenshot();
    });
    const previous = published.files[0].name;
    const unrelated = "ego-image-1-0123456789abcdef.png";
    fs.writeFileSync(join(paths.screenshot_dir, unrelated), "other");
    const external = join(paths.download_dir, "..", "external.png");
    const managed = join(paths.download_dir, "requested.png");
    const result = await run(async () => {
      await page.screenshot({ emit: false });
      await page.screenshot({ path: managed });
      await page.screenshot({ path: external });
      await page.fetch("https://example.test", {
        saveAs: downloadPath("reply.txt"),
      });
      assert.equal(fs.readdirSync(paths.screenshot_dir).length, 4);
      ego.listTabs = () => {
        spaces.at(-1).ownership = "agentDelegatedToUser";
        return {
          error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
          error: "manual_takeover",
        };
      };
      await task.tabs();
    });
    assert.equal(result.control?.kind, "taken_over", result.error?.message);
    assert.equal(result.out, "[ego-mcp-v2]\n");
    assert.equal(result.err, "");
    assert.deepEqual(result.file_saves, []);
    assert.deepEqual(result.files, []);
    assert.deepEqual(
      fs.readdirSync(paths.screenshot_dir).sort(),
      [previous, unrelated].sort(),
    );
    assert.equal(
      fs.readFileSync(join(paths.download_dir, "reply.txt"), "utf8"),
      "reply",
    );
    assert.equal(fs.readFileSync(managed).readUInt32BE(16), 3);
    assert.equal(fs.readFileSync(external).readUInt32BE(16), 4);
  }));

test("handoff preserves replaced, edited or hard-linked screenshots under the original names", () =>
  check(async ({ assert, run, fs, paths, join }) => {
    let replaced, edited, linked, ours;
    const result = await run(async () => {
      const task = await createTaskSpace("test");
      const page = task.page("p1");
      replaced = await page.screenshot();
      edited = await page.screenshot();
      linked = await page.screenshot();
      ours = await page.screenshot();
      const copy = join(paths.screenshot_dir, "replacement");
      fs.copyFileSync(replaced, copy);
      fs.renameSync(copy, replaced);
      fs.writeFileSync(edited, Buffer.alloc(24, 7));
      fs.linkSync(linked, join(paths.download_dir, "keep.png"));
      await task.handOff();
    });
    assert.equal(result.control?.kind, "handed_off", result.error?.message);
    assert.deepEqual(result.files, []);
    assert.deepEqual(result.file_saves, []);
    assert.equal(fs.existsSync(ours), false);
    assert.equal(fs.readFileSync(replaced).readUInt32BE(16), 1);
    assert.deepEqual(fs.readFileSync(edited), Buffer.alloc(24, 7));
    assert.equal(fs.statSync(linked).nlink, 2);
  }));

test("private capture cleanup respects the round deadline even if a read stalls", () =>
  check(async ({ assert, run, fs }) => {
    const { syncBuiltinESMExports } = await import("node:module");
    const { PassThrough } = await import("node:stream");
    const original = fs.default.createReadStream;
    const pending = new PassThrough();
    let path, signal, task;
    const release = setTimeout(() => pending.end(), 2500);
    try {
      fs.default.createReadStream = (file, options) => {
        signal = options.signal;
        return pending;
      };
      syncBuiltinESMExports();
      const live = await run(async () => {
        task = await createTaskSpace("test");
        await task.page("p1").screenshot();
      });
      assert.equal(live.files.length, 1);
      assert.equal(signal, undefined);
      const result = await run(
        async () => {
          path = await task.page("p1").screenshot();
          await task.handOff();
        },
        { deadline_ms: Date.now() + 400 },
      );
      assert.equal(result.control?.kind, "handed_off", result.error?.message);
      assert.deepEqual(result.files, []);
      assert.ok(signal.aborted);
      assert.equal(pending.writableEnded, false);
      pending.end(fs.readFileSync(path));
      await new Promise(setImmediate);
      assert.ok(fs.existsSync(path));
    } finally {
      clearTimeout(release);
      fs.default.createReadStream = original;
      syncBuiltinESMExports();
    }
  }));

test("a same-round handback cannot resume actions or publish output", () =>
  check(async ({ assert, run, spaces, modules, join, paths, fs }) => {
    const { registerRoundFinalizer } = await import(modules + "output-sink.js");
    const { saveDownload } = await import(modules + "mcp-artifacts.js");
    const result = await run(async () => {
      const task = await createTaskSpace("test");
      process.stdout.write("before ");
      process.stderr.write("before ");
      await task.handOff();
      console.log("private");
      console.warn("private");
      process.stdout.write("private");
      process.stderr.write("private");
      registerRoundFinalizer(async () => ({ text: "private" }));
      const privateFile = join(paths.download_dir, "private.txt");
      const paused = { error_code: "EGO_TASK_SPACE_USER_IN_CONTROL" };
      assert.throws(() => downloadPath("private.txt"), paused);
      await assert.rejects(
        saveDownload(privateFile, Buffer.from("secret")),
        paused,
      );
      assert.ok(!fs.existsSync(privateFile));
      spaces.at(-1).ownership = "agent";
      await assert.rejects(task.waitForControl(), /handoff/);
      await assert.rejects(task.tabs());
      await assert.rejects(task.newPage());
      await assert.rejects(task.finish({ keep: [] }));
      await assert.rejects(useTaskSpace());
      await assert.rejects(__egoMcp.verifyTask(0), /dedicated/);
      await assert.rejects(profiles(), {
        error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
      });
      await assert.rejects(plugins(), {
        error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
      });
      await assert.rejects(task.page("p1").runPlugin("test/nope"), {
        error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
      });
      process.stdout.write("after ");
      process.stderr.write("after");
      console.log("verified");
    });
    assert.deepEqual(result.control, { kind: "handed_off" });
    assert.equal(result.out, "[ego-mcp-v2]\n");
    assert.equal(result.err, "");
    assert.deepEqual(result.notices, []);
    assert.deepEqual(result.files, []);
  }));

test("a return first seen by the round-end check drops raw unverified writes", () =>
  check(async ({ assert, run, spaces }) => {
    await run(async () => {
      const task = await createTaskSpace("test");
      await task.handOff();
    });
    const result = await run(() => {
      process.stdout.write("private");
      process.stderr.write("private");
      spaces.at(-1).ownership = "agent";
    });
    assert.deepEqual(result.control, { kind: "returned" });
    assert.equal(result.out, "[ego-mcp-v2]\n");
    assert.equal(result.err, "");
    const next = await run(() => process.stdout.write("normal"));
    assert.equal(next.out, "[ego-mcp-v2]\nnormal");
  }));

test("a later error cannot be hidden by an earlier handoff", () =>
  check(async ({ assert, run }) => {
    const result = await run(async () => {
      const task = await createTaskSpace("test");
      await task.handOff();
      throw new Error("private");
    });
    assert.equal(result.execution.status, "stopped");
    assert.deepEqual(result.control, { kind: "user_control" });
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }));

test("only native takeover and known prompt codes are reported, even when caught", () =>
  check(async ({ assert, run, verify, spaces }) => {
    let task;
    await run(async () => {
      task = await createTaskSpace("test");
    });
    const list = ego.listTabs;
    for (const [reason, expected] of [
      ["manual_takeover", { kind: "taken_over" }],
      ["camera", { kind: "prompt", reason: "camera" }],
      ["usb", { kind: "prompt", reason: "usb" }],
      ["unknown private reason", { kind: "user_control" }],
    ]) {
      ego.listTabs = () => {
        spaces.at(-1).ownership = "agentDelegatedToUser";
        return { error_code: "EGO_TASK_SPACE_USER_IN_CONTROL", error: reason };
      };
      const result = await run(async () => {
        console.log("sensitive");
        try {
          await task.tabs();
        } catch {}
      });
      assert.equal(result.execution.status, "stopped");
      assert.deepEqual(result.control, expected);
      assert.equal(result.task.state, "user_control");
      assert.doesNotMatch(
        JSON.stringify(result),
        /sensitive|unknown private reason/,
      );
      ego.listTabs = list;
      spaces.at(-1).ownership = "agent";
      assert.deepEqual((await verify()).control, {
        kind: "returned",
      });
    }
  }));

test("a takeover during a program stops events and later operations even after an immediate return", () =>
  check(async ({ assert, run, spaces, tabs, calls, modules, notify }) => {
    const { subscribeBrowserEvents, subscribePageEvents } = await import(
      modules + "browser-runtime.js"
    );
    let task;
    const observed = [];
    const stopped = await run(async () => {
      task = await createTaskSpace("test");
      await task.page("p1").info();
      const stopPage = subscribePageEvents("A", (event) =>
        observed.push(event.method),
      );
      const stopBrowser = subscribeBrowserEvents((event) =>
        observed.push(event.method),
      );
      console.log("private");
      spaces.at(-1).ownership = "agentDelegatedToUser";
      await assert.rejects(task.tabs(), {
        error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
      });
      const tab = {
        targetId: "personal",
        type: "page",
        title: "private",
        openerId: "A",
      };
      tabs.push(tab);
      notify("Target.targetCreated", { targetInfo: tab });
      notify(
        "Network.requestWillBeSent",
        { requestId: "private", request: { url: "https://private.test" } },
        "s_A",
      );
      process.stderr.write("private");
      spaces.at(-1).ownership = "agent";
      await assert.rejects(task.newPage());
      await assert.rejects(task.finish({ keep: [] }));
      await assert.rejects(useTaskSpace());
      stopPage();
      stopBrowser();
    });
    assert.equal(stopped.execution.status, "stopped");
    assert.equal(stopped.task.state, "user_control");
    assert.doesNotMatch(JSON.stringify(stopped), /private/);
    assert.deepEqual(observed, []);
    assert.deepEqual(
      tabs.map((t) => t.targetId),
      ["A", "personal"],
    );
    assert.ok(!calls.some(([method]) => method === "close"));
    const restored = await run(async () => {
      const list = await task.tabs();
      assert.equal(list[1].openedBy, "unknown");
      assert.deepEqual(await task.page("p1").events(), []);
    });
    assert.equal(
      restored.execution.status,
      "completed",
      restored.error?.message,
    );
    assert.deepEqual(restored.control, { kind: "returned" });
    assert.equal(restored.pages[1].openerLabel, undefined);
  }));

test("a rejected CDP send pauses subscribers before a permission probe observes a rapid handback", () =>
  check(async ({ assert, run, verify, spaces, notify, modules }) => {
    const { subscribePageEvents } = await import(
      modules + "browser-runtime.js"
    );
    const native = ego.sendCDPMessage.bind(ego);
    let task,
      probes = 0;
    const events = [];
    ego.sendCDPMessage = (payload) => {
      const { method, params } = JSON.parse(payload);
      if (
        method !== "Runtime.evaluate" ||
        !params.expression.includes("denied()")
      )
        return native(payload);
      spaces.at(-1).ownership = "agentDelegatedToUser";
      queueMicrotask(() =>
        ego.onSendCDPMessageError("Stopped", "EGO_TASK_SPACE_USER_IN_CONTROL"),
      );
    };
    ego.setAgentTaskState = async () => {
      probes++;
      notify("Runtime.consoleAPICalled", { args: ["private"] }, "s_A");
      spaces.at(-1).ownership = "agent";
      return {};
    };
    const result = await run(async () => {
      task = await createTaskSpace("test");
      const page = task.page("p1");
      await page.info();
      const stop = subscribePageEvents("A", (e) => events.push(e.method));
      await assert.rejects(page.evaluate("denied()"));
      stop();
      console.log("private");
      await assert.rejects(task.tabs());
    });
    assert.equal(probes, 1);
    assert.deepEqual(events, []);
    assert.equal(result.error.code, "EGO_TASK_SPACE_USER_IN_CONTROL");
    assert.equal(result.task.state, "user_control");
    assert.doesNotMatch(JSON.stringify(result), /private/);
    const next = await run(() => task.tabs());
    assert.deepEqual(next.control, { kind: "returned" });
  }));

test("MCP auto-attach never pauses a child target that may start during handoff", () =>
  check(async ({ assert, run, calls, notify }) => {
    const attach = (id) =>
      notify(
        "Target.attachedToTarget",
        {
          sessionId: "s_" + id,
          targetInfo: { targetId: id, type: "iframe" },
          waitingForDebugger: false,
        },
        "s_A",
      );
    const handoff = await run(async () => {
      const task = await createTaskSpace("test");
      await task.page("p1").info();
      attach("frame");
      await task.handOff();
    });
    assert.equal(handoff.control?.kind, "handed_off", handoff.error?.message);
    const before = calls.length;
    attach("private");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, before);
    for (const id of ["s_A", "s_frame"]) {
      const setup = calls.filter(([, , session]) => session === id);
      assert.equal(setup[0][0], "egoAutomated.enable");
      assert.ok(setup.some(([method]) => method === "Network.enable"));
      const auto = setup.find(([method]) => method === "Target.setAutoAttach");
      assert.equal(auto[1].waitForDebuggerOnStart, false);
      assert.deepEqual(auto[1].filter, [{ type: "iframe" }]);
    }
  }));

test("a user closing a dialog clears the stale modal without exposing the event", () =>
  check(async ({ assert, run, verify, calls, notify, spaces, modules }) => {
    const { subscribePageEvents } = await import(
      modules + "browser-runtime.js"
    );
    let page;
    const handoff = await run(async () => {
      const task = await createTaskSpace("test");
      page = task.page("p1");
      await page.info();
      notify("Page.javascriptDialogOpening", { message: "Earlier" }, "s_A");
      assert.equal((await page.info()).dialog.message, "Earlier");
      await task.handOff();
    });
    assert.equal(handoff.control?.kind, "handed_off", handoff.error?.message);
    const events = [];
    const stop = subscribePageEvents("A", (event) => events.push(event));
    notify("Page.javascriptDialogClosed", { userInput: "private" }, "s_A");
    stop();
    assert.deepEqual(events, []);
    spaces.at(-1).ownership = "agent";
    assert.equal((await verify()).control?.kind, "returned");
    const restored = await run(async () => {
      assert.equal((await page.info()).dialog, undefined);
      assert.deepEqual(await page.events(), []);
      await page.keyboard.press("Tab");
    });
    assert.equal(
      restored.execution.status,
      "completed",
      restored.error?.message,
    );
    assert.equal(restored.control, undefined);
    assert.ok(
      !calls.some(([method]) => method === "Page.handleJavaScriptDialog"),
    );
  }));

test("a restored Page cannot drain network events from a user's handoff", () =>
  check(async ({ assert, run, verify, spaces, notify, modules }) => {
    const { networkActivity } = await import(modules + "browser-runtime.js");
    let task, page;
    const request = (id) =>
      notify(
        "Network.requestWillBeSent",
        {
          requestId: id,
          request: {
            url: "https://example.test/" + id,
            headers: { Authorization: id },
          },
        },
        "s_A",
      );
    const handoff = await run(async () => {
      task = await createTaskSpace("test");
      page = task.page("p1");
      await page.info();
      request("before");
      await task.handOff();
      request("during");
    });
    assert.equal(handoff.task.state, "user_control");
    request("user-login");
    spaces.at(-1).ownership = "agent";
    request("before-verification");
    assert.equal((await verify()).control?.kind, "returned");
    const restored = await run(async () => {
      await task.tabs();
      request("verified");
      const pending = networkActivity(["s_A"]).pendingRequests.join(" ");
      assert.doesNotMatch(pending, /during|user-login|before/);
      assert.match(pending, /example.test\/verified/);
      const events = await page.events();
      assert.deepEqual(
        events
          .filter((e) => e.method === "Network.requestWillBeSent")
          .map((e) => e.params.requestId),
        ["verified"],
      );
    });
    assert.equal(
      restored.execution.status,
      "completed",
      restored.error?.message,
    );
    request("unobserved-takeover");
    const last = await run(async () => {
      assert.deepEqual(await page.events(), []);
    });
    assert.equal(last.execution.status, "completed", last.error?.message);
  }));

test("external closure is not a successful finish", () =>
  check(async ({ assert, run, spaces }) => {
    await run(() => createTaskSpace("test"));
    spaces.pop();
    const stopped = await run(() => console.log("hidden"));
    assert.equal(stopped.task.state, "invalid");
    assert.equal(stopped.execution.status, "stopped");
    assert.equal(stopped.out, "[ego-mcp-v2]\n");
  }));

test("failed creation verification retains the id and refuses a second opening", () =>
  check(async ({ assert, run, calls }) => {
    ego.listTaskSpaces = () => ({ error: "cannot confirm" });
    const result = await run(async () => {
      try {
        await createTaskSpace("test");
      } catch {}
      try {
        await createTaskSpace("test");
      } catch {}
    });
    assert.equal(result.task.id, 12);
    assert.equal(result.task.state, "pending");
    assert.equal(result.error.code, "EGO_MCP_OUTCOME_UNKNOWN");
    assert.equal(calls.filter(([name]) => name === "create").length, 1);
  }));

test("MCP file helpers synchronously validate one original name, without binding a task", () =>
  check(async ({ assert, run, paths, join, calls, modules }) => {
    const { installEgoSdk } = await import(modules + "index.js");
    const target = installEgoSdk({}, { cliLog: () => {} });
    const result = await run(() => {
      assert.equal(target.uploadPath, uploadPath);
      assert.equal(target.downloadPath, downloadPath);
      for (const [helper, dir] of [
        [uploadPath, paths.upload_dir],
        [downloadPath, paths.download_dir],
      ]) {
        assert.equal(
          ego.helpers[helper === uploadPath ? "uploadPath" : "downloadPath"],
          helper,
        );
        assert.equal(helper("比较 report.pdf"), join(dir, "比较 report.pdf"));
        for (const args of [
          [],
          [1],
          [null],
          ["a", "b"],
          [""],
          [" "],
          ["."],
          [".."],
          ["/a"],
          ["a/../b"],
          ["x\\y"],
          ["a/b"],
          ["z:"],
          ["a."],
          ["CON.txt"],
          [".tmp-x"],
          ["é".repeat(128)],
        ]) {
          assert.throws(() => helper(...args), { code: "INVALID_FILE_NAME" });
        }
      }
    });
    assert.equal(result.execution.status, "completed", result.error?.message);
    assert.equal(result.task, null);
    assert.equal(calls.length, 0);
    assert.throws(() => uploadPath("input.txt"), /round has ended/);
  }));

test("SDK saves cannot overwrite uploads, including through an alias, before any browser action", () =>
  check(async ({ assert, run, paths, join, calls, modules, fs }) => {
    const { saveDownload } = await import(modules + "mcp-artifacts.js");
    const { captureScreenshot } = await import(modules + "index.js");
    const result = await run(async () => {
      const page = (await createTaskSpace("test")).page("p1");
      const input = uploadPath("input.txt");
      fs.writeFileSync(input, "original");
      const aliases = [input, join(paths.upload_dir, "sub", "new.txt")];
      if (process.platform !== "win32") {
        const alias = join(paths.upload_dir, "..", "alias");
        fs.symlinkSync(paths.upload_dir, alias, "dir");
        aliases.push(join(alias, "input.txt"), join(alias, "next.txt"));
      }
      const n = calls.length;
      await assert.rejects(captureScreenshot(input), {
        error_code: "EGO_MCP_HELPER_UNAVAILABLE",
      });
      if (process.platform !== "win32") {
        for (const dir of [paths.download_dir, paths.screenshot_dir]) {
          const link = dir + "-alias";
          fs.symlinkSync(dir, link, "dir");
          const external = join(link, "file.txt");
          const expected = { code: "PATH_ESCAPE_BLOCKED" };
          await assert.rejects(
            page.fetch("https://example.test", { saveAs: external }),
            expected,
          );
          await assert.rejects(
            page.screenshot({ path: external, emit: false }),
            expected,
          );
          await assert.rejects(
            saveDownload(join(link, "sub", "file.txt"), Buffer.from("new")),
            expected,
          );
          assert.deepEqual(fs.readdirSync(dir), []);
        }
        const nested = join(paths.upload_dir, "sub");
        fs.mkdirSync(nested);
        const link = join(paths.download_dir, "link");
        fs.symlinkSync(nested, link, "dir");
        await assert.rejects(
          page.screenshot({ path: link + "/../input.txt" }),
          { code: "INVALID_FILE_NAME" },
        );
        fs.unlinkSync(link);
        fs.rmdirSync(nested);
      }
      for (const path of aliases) {
        const expected = { code: "UPLOAD_READ_ONLY" };
        await assert.rejects(page.screenshot({ path, emit: false }), expected);
        await assert.rejects(
          page.fetch("https://example.test", { saveAs: path }),
          expected,
        );
        await assert.rejects(saveDownload(path, Buffer.from("new")), expected);
        await assert.rejects(
          saveDownload(path, {
            path: input,
            identity: fs.lstatSync(input, { bigint: true }),
          }),
          expected,
        );
      }
      assert.equal(calls.length, n);
      assert.equal(fs.readFileSync(input, "utf-8"), "original");
      assert.deepEqual(fs.readdirSync(paths.upload_dir), ["input.txt"]);
    });
    assert.equal(result.execution.status, "completed", result.error?.message);
    assert.deepEqual(result.files, []);
  }));

// Set EGO_MCP_SDK_FIXTURE to a fresh JSON path for the Rust contract tests.
test("SDK protocol fixture covers file publication, a late save failure and withheld output", () =>
  check(
    async ({ assert, run, paths, join, fs, spaces, read, control_dir }) => {
      const rounds = [];
      const capture = async (name, body) => {
        const result = await run(body);
        const id = result.round_id;
        const entered = fs.existsSync(join(control_dir, id + ".entered.json"))
          ? read(id + ".entered")
          : null;
        const ended = read(id + ".ended");
        assert.ok(!("artifacts" in ended));
        const files = result.files.map(({ source, name }) => {
          const dir =
            source === "screenshots"
              ? paths.screenshot_dir
              : paths.download_dir;
          return {
            source,
            name,
            data: fs.readFileSync(join(dir, name), "base64"),
          };
        });
        rounds.push({
          name,
          entered,
          ended,
          stdout: result.out,
          stderr: result.err,
          files,
        });
        return result;
      };
      const invalid = await capture("not_entered", "const invalid = ;");
      assert.equal(invalid.execution.entered, false);
      assert.equal(invalid.error.code, "SyntaxError");
      let task, page;
      const saved = await capture("files", async () => {
        task = await createTaskSpace("fixture");
        page = task.page("p1");
        await page.screenshot({ path: downloadPath("report.png") });
        await page.fetch("https://example.test/data", {
          saveAs: downloadPath("reply.txt"),
        });
      });
      assert.deepEqual(
        saved.files.map((a) => a.kind),
        ["screenshot", "download"],
      );
      const send = ego.sendCDPMessage.bind(ego);
      ego.sendCDPMessage = (payload) => {
        const { method, params } = JSON.parse(payload);
        if (
          method === "Runtime.evaluate" &&
          params.expression.includes("window.fetch")
        )
          fs.writeFileSync(join(paths.download_dir, "late.txt"), "winner", {
            flag: "wx",
          });
        send(payload);
      };
      const failed = await capture("save_failed", () =>
        page.fetch("https://example.test/order", {
          method: "POST",
          saveAs: downloadPath("late.txt"),
        }),
      );
      assert.equal(failed.file_saves[0].stage, "response_received");
      assert.equal(failed.file_saves[0].code, "FILE_ALREADY_EXISTS");
      ego.sendCDPMessage = send;
      const stopped = await capture("takeover", async () => {
        await page.screenshot();
        console.log("withheld output");
        ego.listTabs = () => {
          spaces.at(-1).ownership = "agentDelegatedToUser";
          return {
            error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
            error: "manual_takeover",
          };
        };
        await task.tabs();
      });
      assert.equal(stopped.control.kind, "taken_over");
      assert.deepEqual(stopped.files, []);
      assert.deepEqual(stopped.file_saves, []);
      const fixture = JSON.stringify(
        { init: read("init"), probe: read("probe"), rounds },
        (key, value) => {
          if (key !== "browser_instance") return value;
          assert.equal(value, "browser-host:" + process.ppid);
          return "browser-host:1234";
        },
      );
      assert.ok(!fixture.includes(process.env.EGO_BROWSER_STATE_DIR));
      assert.doesNotMatch(fixture, /withheld output|ego-mcp-session-/);
      if (process.env.EGO_MCP_SDK_FIXTURE)
        fs.writeFileSync(process.env.EGO_MCP_SDK_FIXTURE, fixture, {
          flag: "wx",
          mode: 0o600,
        });
    },
    {
      png: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    },
  ));

test("screenshots preserve distinct bytes and order, managed save-only and fetch register once", () =>
  check(async ({ assert, run, paths, join, fs, createHash }) => {
    const file = join(paths.download_dir, "report.png");
    const record = await run(async () => {
      const task = await createTaskSpace("test");
      const page = task.page("p1");
      assert.equal(downloadPath("report.png"), file);
      assert.equal(
        uploadPath("input.txt"),
        join(paths.upload_dir, "input.txt"),
      );
      await assert.rejects(page.screenshot({ emit: 1 }), /boolean/);
      assert.equal(await page.screenshot({ path: file }), file);
      await assert.rejects(page.screenshot({ path: file, emit: false }), {
        code: "FILE_ALREADY_EXISTS",
        saved: false,
      });
      await page.screenshot({ path: downloadPath("second.png"), emit: false });
      await page.screenshot({ emit: false });
      await assert.rejects(
        page.screenshot({
          path: uploadPath("external.png"),
          emit: false,
        }),
        { code: "UPLOAD_READ_ONLY" },
      );
      await page.fetch("https://example.test/a", {
        saveAs: join(paths.download_dir, "reply.txt"),
      });
    });
    assert.equal(record.execution.status, "completed", record.error?.message);
    const [one, two, three, download] = record.files;
    assert.equal(record.files.length, 4);
    assert.deepEqual(
      [one, two, three].map((a) => a.sequence),
      [1, 2, 3],
    );
    assert.deepEqual(
      [one, two, three].map((a) => a.emit),
      [true, false, false],
    );
    assert.deepEqual(
      [one, two, three].map((a) =>
        fs
          .readFileSync(
            join(
              a.source === "screenshots"
                ? paths.screenshot_dir
                : paths.download_dir,
              a.name,
            ),
          )
          .readUInt32BE(16),
      ),
      [1, 2, 3],
    );
    assert.equal(one.name, "report.png");
    assert.equal(two.name, "second.png");
    assert.deepEqual(
      record.files.map((a) => a.source),
      ["downloads", "downloads", "screenshots", "downloads"],
    );
    assert.deepEqual(fs.readdirSync(paths.screenshot_dir), [three.name]);
    assert.equal(record.file_saves[1].stage, "before_capture");
    assert.equal(record.file_saves[1].code, "FILE_ALREADY_EXISTS");
    assert.notEqual(one.name, two.name);
    assert.notEqual(one.sha256, two.sha256);
    assert.equal(one.page, "p1");
    assert.equal(download.kind, "download");
    assert.equal(download.name, "reply.txt");
    for (const a of record.files) {
      const path = join(
        a.source === "screenshots" ? paths.screenshot_dir : paths.download_dir,
        a.name,
      );
      const bytes = fs.readFileSync(path);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), a.sha256);
      assert.equal(bytes.length, a.size_bytes);
    }
    assert.deepEqual((await run(() => {})).files, []);
  }));

test("MCP checks existing files before a POST and preserves a late winner even when the script catches the error", () =>
  check(async ({ assert, run, fs, join, paths, calls }) => {
    const url = "https://example.test/post";
    const managed = join(paths.download_dir, "report.txt");
    const external = join(paths.upload_dir, "..", "external.txt");
    let page;
    const post = (saveAs) =>
      page.fetch(url, { saveAs, method: "POST", body: "once" });
    const requests = () =>
      calls.filter(
        ([method, params]) =>
          method === "Runtime.evaluate" &&
          params.expression.includes("window.fetch"),
      );
    fs.writeFileSync(managed, "before");
    const early = await run(async () => {
      page = (await createTaskSpace("test")).page("p1");
      await post(managed);
    });
    assert.equal(early.error.code, "FILE_ALREADY_EXISTS");
    assert.equal(early.file_saves[0].stage, "before_request");
    assert.equal(requests().length, 0);
    assert.equal(fs.readFileSync(managed, "utf8"), "before");
    fs.unlinkSync(managed);
    for (const invalid of [managed + "/", external + "/", managed + "/."]) {
      const rejected = await run(() => post(invalid));
      assert.equal(rejected.error.code, "INVALID_FILE_NAME");
      assert.equal(rejected.file_saves[0].target, "rejected");
      assert.equal(rejected.file_saves[0].stage, "before_request");
      assert.equal(requests().length, 0);
    }
    const send = ego.sendCDPMessage.bind(ego);
    for (const [index, file] of [managed, external].entries()) {
      ego.sendCDPMessage = (payload) => {
        const { method, params } = JSON.parse(payload);
        if (
          method === "Runtime.evaluate" &&
          params.expression.includes("window.fetch")
        ) {
          fs.writeFileSync(file, "winner", { flag: "wx" });
        }
        send(payload);
      };
      const result = await run(async () => {
        if (index === 0) return post(file);
        await assert.rejects(post(file), {
          code: "FILE_ALREADY_EXISTS",
          saved: false,
        });
      });
      assert.equal(
        result.execution.status,
        index === 0 ? "failed" : "completed",
      );
      assert.equal(requests().length, index + 1);
      assert.equal(fs.readFileSync(file, "utf8"), "winner");
      assert.deepEqual(result.files, []);
      assert.deepEqual(result.file_saves, [
        {
          operation: "fetch",
          target: index ? "external" : "downloads",
          stage: "response_received",
          ...(index ? {} : { name: "report.txt" }),
          saved: false,
          code: "FILE_ALREADY_EXISTS",
        },
      ]);
    }
    const saved = await run(async () => {
      ego.sendCDPMessage = send;
      fs.unlinkSync(external);
      const response = await post(external);
      assert.equal(response.savedPath, external);
      assert.equal(response.body, undefined);
    });
    assert.equal(saved.execution.status, "completed", saved.error?.message);
    assert.deepEqual(saved.files, []);
    assert.deepEqual(saved.file_saves, [
      {
        operation: "fetch",
        target: "external",
        stage: "response_received",
        saved: true,
      },
    ]);
    assert.equal(fs.readFileSync(external, "utf8"), "reply");
  }));

test("external screenshots only create a separate managed original when emitted and preserve partial success", () =>
  check(async ({ assert, run, fs, join, paths }) => {
    const external = (name) => join(paths.download_dir, "..", "shared", name);
    let page;
    const first = await run(async () => {
      page = (await createTaskSpace("test")).page("p1");
      await page.screenshot({ path: external("first.png"), emit: false });
      await page.screenshot({ path: external("second.png") });
      await assert.rejects(page.screenshot({ path: external("second.png") }), {
        code: "FILE_ALREADY_EXISTS",
        saved: false,
      });
      await assert.rejects(
        page.screenshot({ path: join(paths.screenshot_dir, "explicit.png") }),
        { code: "PATH_ESCAPE_BLOCKED" },
      );
    });
    assert.equal(first.execution.status, "completed", first.error?.message);
    assert.deepEqual(
      first.file_saves.map((f) => [f.target, f.saved]),
      [
        ["external", true],
        ["external", true],
        ["screenshots", true],
        ["external", false],
        ["rejected", false],
      ],
    );
    assert.deepEqual(first.file_saves.at(-1), {
      operation: "screenshot",
      target: "rejected",
      stage: "before_capture",
      saved: false,
      code: "PATH_ESCAPE_BLOCKED",
    });
    assert.equal(first.files.length, 1);
    assert.equal(first.files[0].source, "screenshots");
    assert.deepEqual(fs.readdirSync(paths.screenshot_dir), [
      first.files[0].name,
    ]);
    assert.deepEqual(
      fs.readFileSync(external("second.png")),
      fs.readFileSync(join(paths.screenshot_dir, first.files[0].name)),
    );
    const partial = await run(
      async () => {
        await assert.rejects(page.screenshot({ path: external("third.png") }), {
          code: "FILE_SAVE_FAILED",
          saved: true,
          message: /external screenshot was saved/,
        });
      },
      {
        file_limits: {
          max_artifacts: 128,
          capture_files_left: 384,
          capture_bytes_left: 1024 ** 3,
          max_file_bytes: 1,
          max_space_bytes: 1024,
          max_space_files: 512,
          used_bytes: 24,
          used_files: 1,
        },
      },
    );
    assert.equal(partial.execution.status, "completed", partial.error?.message);
    assert.deepEqual(partial.files, []);
    assert.equal(fs.statSync(external("third.png")).size, 24);
    assert.deepEqual(
      partial.file_saves.map((f) => [f.target, f.saved, f.code]),
      [
        ["external", true, undefined],
        ["screenshots", false, "FILE_TOO_LARGE"],
      ],
    );
  }));

test("a partial disk-full write and a competing process preserve originals and release unused quota", () =>
  check(async ({ assert, run, paths, join, fs, modules }) => {
    const { syncBuiltinESMExports } = await import("node:module");
    const { execFileSync } = await import("node:child_process");
    const { reserveScreenshot, saveDownload } = await import(
      modules + "mcp-artifacts.js"
    );
    const { open, link } = fs.promises;
    const winner = join(paths.download_dir, "report.txt");
    const external = join(paths.download_dir, "..", "requested.png");
    const data = Buffer.from("data");
    const result = await run(
      async () => {
        fs.promises.link = async (from, to) => {
          if (to === winner)
            execFileSync(process.execPath, [
              "-e",
              "require('node:fs').writeFileSync(process.argv[1], 'winner', {flag:'wx'})",
              winner,
            ]);
          return link(from, to);
        };
        fs.promises.open = async (path, ...args) => {
          const handle = await open(path, ...args);
          if (path.startsWith(paths.screenshot_dir))
            handle.writeFile = async () => {
              await handle.write(data.subarray(0, 1));
              throw Object.assign(new Error("Disk full"), { code: "ENOSPC" });
            };
          return handle;
        };
        syncBuiltinESMExports();
        try {
          await assert.rejects(saveDownload(winner, data), {
            code: "FILE_ALREADY_EXISTS",
          });
          await assert.rejects(reserveScreenshot("p1", external).record(data), {
            code: "FILE_SAVE_FAILED",
            saved: true,
          });
        } finally {
          Object.assign(fs.promises, { open, link });
          syncBuiltinESMExports();
        }
        await reserveScreenshot("p1", undefined).record(data);
      },
      {
        file_limits: {
          max_artifacts: 128,
          max_file_bytes: 128,
          max_space_bytes: 512,
          max_space_files: 512,
          used_files: 0,
          used_bytes: 0,
          capture_files_left: 1,
          capture_bytes_left: 4,
        },
      },
    );
    assert.equal(result.execution.status, "completed", result.error?.message);
    assert.deepEqual(
      result.file_saves.map((s) => s.saved),
      [false, true, false, true],
    );
    assert.deepEqual(fs.readFileSync(external), data);
    assert.equal(fs.readFileSync(winner, "utf8"), "winner");
    assert.deepEqual(fs.readdirSync(paths.download_dir), ["report.txt"]);
    assert.equal(result.files.length, 1);
    assert.deepEqual(fs.readdirSync(paths.screenshot_dir), [
      result.files[0].name,
    ]);
  }));

test("exclusive publication uses one complete winner, rolls back failed reservations and checks link identity", () =>
  check(async ({ assert, run, fs, join, paths, modules }) => {
    const { syncBuiltinESMExports } = await import("node:module");
    const { saveDownload } = await import(modules + "mcp-artifacts.js");
    const link = fs.promises.link;
    const options = {
      file_limits: {
        max_artifacts: 128,
        capture_files_left: 384,
        capture_bytes_left: 1024 ** 3,
        max_file_bytes: 64,
        max_space_bytes: 64,
        max_space_files: 1,
        used_bytes: 0,
        used_files: 0,
      },
    };
    const denied = join(paths.download_dir, "denied");
    const replaced = join(paths.download_dir, "replaced");
    const ambiguous = join(paths.download_dir, "ambiguous");
    const shared = join(paths.download_dir, "..", "shared.bin");
    fs.promises.link = async (from, to) => {
      if (to === denied)
        throw Object.assign(new Error("no links"), { code: "EPERM" });
      await link(from, to);
      if (to === replaced) {
        fs.unlinkSync(to);
        fs.writeFileSync(to, "different", { flag: "wx" });
      }
      if (to === ambiguous)
        throw Object.assign(new Error("lost reply"), { code: "EEXIST" });
    };
    syncBuiltinESMExports();
    try {
      const race = await run(async () => {
        await assert.rejects(saveDownload(denied, Buffer.alloc(64)), {
          code: "FILE_SAVE_FAILED",
          saved: false,
        });
        await saveDownload(downloadPath("full.bin"), Buffer.alloc(64));
        // Independent module instances have separate queues and race at link().
        const writers = await Promise.all(
          Array.from(
            { length: 24 },
            (_, i) => import(modules + "mcp-artifacts.js?writer=" + i),
          ),
        );
        const outputs = await Promise.allSettled(
          writers.map((writer, i) => {
            writer.resetRoundFiles({ ...paths, run_id: "r_" + i });
            return writer.saveDownload(shared, Buffer.alloc(8192, i));
          }),
        );
        const success = outputs.findIndex((r) => r.status === "fulfilled");
        assert.notEqual(success, -1);
        assert.equal(
          outputs.filter(
            (r) =>
              r.reason?.code === "FILE_ALREADY_EXISTS" &&
              r.reason.saved === false,
          ).length,
          23,
        );
        assert.deepEqual(fs.readFileSync(shared), Buffer.alloc(8192, success));
        assert.equal(fs.statSync(shared).nlink, 1);
      }, options);
      assert.equal(race.execution.status, "completed", race.error?.message);
      assert.equal(race.files.length, 1);
      assert.equal(race.file_saves.filter((f) => f.saved).length, 1);
      assert.deepEqual(fs.readdirSync(paths.download_dir), ["full.bin"]);
      for (const file of [replaced, ambiguous]) {
        const lost = await run(async () => {
          await assert.rejects(saveDownload(file, Buffer.from("data")), {
            code: "FILE_SAVE_UNCONFIRMED",
            saved: null,
          });
          await assert.rejects(
            saveDownload(downloadPath("more"), Buffer.alloc(1)),
            { code: "DEVICE_FILE_QUOTA_EXCEEDED" },
          );
        }, options);
        assert.equal(lost.execution.status, "completed", lost.error?.message);
        assert.deepEqual(lost.files, []);
        assert.equal(lost.file_saves[0].saved, null);
        assert.equal(
          fs.readFileSync(file, "utf8"),
          file === replaced ? "different" : "data",
        );
      }
      assert.equal(
        fs.readdirSync(paths.download_dir).some((n) => n.startsWith(".tmp-")),
        false,
      );
    } finally {
      fs.promises.link = link;
      syncBuiltinESMExports();
    }
  }));

for (const fault of ["stat", "unlink"]) {
  test(`managed saves stop before another POST when temporary file ${fault} fails`, () =>
    check(async ({ assert, run, fs, paths, join, calls }, fault) => {
      const { syncBuiltinESMExports } = await import("node:module");
      const { open } = fs.promises;
      const { unlinkSync } = fs.default;
      const published = fault === "unlink";
      const fail = () => {
        throw Object.assign(new Error("I/O failure"), { code: "EIO" });
      };
      const file = join(paths.download_dir, "first");
      const external = join(paths.download_dir, "..", "external.png");
      const limits = {
        max_artifacts: 128,
        max_file_bytes: 128,
        max_space_bytes: 512,
        max_space_files: 2,
        capture_files_left: 1,
        capture_bytes_left: 128,
        used_bytes: 0,
        used_files: 0,
      };
      let page;
      const post = (name) =>
        page.fetch("/order", {
          method: "POST",
          saveAs: downloadPath(name),
        });
      const result = await run(
        async () => {
          page = (await createTaskSpace("test")).page("p1");
          if (published) fs.default.unlinkSync = fail;
          else
            fs.promises.open = async (...args) => {
              const handle = await open(...args);
              handle.stat = fail;
              return handle;
            };
          syncBuiltinESMExports();
          try {
            await assert.rejects(post("first"), {
              code: "FILE_SAVE_UNCONFIRMED",
              saved: published ? null : false,
            });
          } finally {
            fs.promises.open = open;
            fs.default.unlinkSync = unlinkSync;
            syncBuiltinESMExports();
          }
          await assert.rejects(post("second"), {
            code: "FILE_SAVE_FAILED",
            saved: false,
          });
          await assert.rejects(page.screenshot(), { code: "FILE_SAVE_FAILED" });
          await page.screenshot({ path: external, emit: false });
        },
        { file_limits: limits },
      );
      assert.equal(result.execution.status, "completed", result.error?.message);
      assert.deepEqual(result.files, []);
      assert.deepEqual(
        result.file_saves.map(({ stage, saved, code }) => [stage, saved, code]),
        [
          [
            "response_received",
            published ? null : false,
            "FILE_SAVE_UNCONFIRMED",
          ],
          ["before_request", false, "FILE_SAVE_FAILED"],
          ["before_capture", false, "FILE_SAVE_FAILED"],
          ["captured", true, undefined],
        ],
      );
      assert.equal(result.file_saves[0].cleanup_failed, true);
      assert.equal(
        calls.filter(
          ([method, params]) =>
            method === "Runtime.evaluate" &&
            params.expression.includes("window.fetch"),
        ).length,
        1,
      );
      assert.ok(fs.existsSync(external));
      const entries = fs.readdirSync(paths.download_dir);
      assert.equal(entries.length, published ? 2 : 1);
      const temp = join(
        paths.download_dir,
        entries.find((name) => name.startsWith(".tmp-")),
      );
      assert.equal(fs.existsSync(file), published);
      if (published) {
        assert.equal(fs.readFileSync(file, "utf8"), "reply");
        assert.equal(fs.statSync(file).ino, fs.statSync(temp).ino);
      } else assert.equal(fs.statSync(temp).size, 0);
      // A fresh snapshot from the service includes every surviving name.
      const next = await run(() => page.screenshot(), {
        file_limits: {
          ...limits,
          max_space_files: 3,
          used_files: entries.length,
          used_bytes: published ? 10 : 0,
        },
      });
      assert.equal(next.execution.status, "completed", next.error?.message);
      assert.equal(next.files.length, 1);
    }, fault));
}

test("restricted Node cannot write an external file and can still save to an allowed directory", () => {
  const denied = mkdtempSync(join(tmpdir(), "ego-denied-"));
  try {
    check(
      async ({ assert, run, fs, join, paths, modules }, denied) => {
        const { saveDownload } = await import(modules + "mcp-artifacts.js");
        const result = await run(async () => {
          await assert.rejects(
            saveDownload(join(denied, "out"), Buffer.from("blocked")),
            {
              code: "FILE_SAVE_FAILED",
              saved: false,
            },
          );
          await saveDownload(downloadPath("out"), Buffer.from("allowed"));
        });
        assert.equal(
          result.execution.status,
          "completed",
          result.error?.message,
        );
        assert.deepEqual(fs.readdirSync(denied), []);
        assert.deepEqual(fs.readdirSync(paths.download_dir), ["out"]);
        assert.deepEqual(
          result.file_saves.map((f) => f.saved),
          [false, true],
        );
        assert.equal(result.files.length, 1);
      },
      denied,
      (root) => [
        process.allowedNodeEnvironmentFlags.has("--permission")
          ? "--permission"
          : "--experimental-permission",
        "--allow-fs-read=*",
        "--allow-fs-write=" + root,
      ],
    );
  } finally {
    rmSync(denied, { recursive: true, force: true });
  }
});

test("save failures cannot overflow the receipt or suppress prior outputs", () =>
  check(async ({ assert, run, modules }) => {
    const { saveDownload } = await import(modules + "mcp-artifacts.js");
    const result = await run(async () => {
      const file = downloadPath("x");
      await saveDownload(file, Buffer.from("first"));
      for (let i = 1; i < 256; i++)
        await assert.rejects(saveDownload(file, Buffer.from("blocked")), {
          code: "FILE_ALREADY_EXISTS",
        });
      await assert.rejects(
        saveDownload(downloadPath("last"), Buffer.from("last")),
        { code: "ARTIFACT_LIMIT_EXCEEDED" },
      );
    });
    assert.equal(result.execution.status, "completed", result.error?.message);
    assert.equal(result.file_saves.length, 256);
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0].name, "x");
  }));

test("MCP rejects relative paths with mode-specific upload and output guidance", () =>
  check(async ({ assert, run }) => {
    const result = await run(async () => {
      const page = (await createTaskSpace("test")).page("p1");
      await assert.rejects(
        page.setInputFiles("input", ["x"]),
        /uploadPath\(name\).*files\.import/,
      );
      await assert.rejects(
        page.fetch("/file", { saveAs: "x" }),
        /downloadPath\(name\)/,
      );
      await assert.rejects(
        page.screenshot({ path: "x" }),
        /downloadPath\(name\)/,
      );
    });
    assert.equal(result.execution.status, "completed", result.error?.message);
    assert.deepEqual(result.file_saves, []);
  }));

test("ordinary CLI download and fetch saves retain their overwrite behavior", async () => {
  const { saveDownload } = await import("../dist/src/mcp-artifacts.js");
  const fs = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "ego-cli-save-"));
  try {
    const output = join(root, "existing");
    const input = join(root, "input");
    fs.writeFileSync(output, "old");
    fs.writeFileSync(input, "download");
    await saveDownload(output, {
      path: input,
      identity: fs.lstatSync(input, { bigint: true }),
    });
    assert.equal(fs.readFileSync(output, "utf8"), "download");
    await saveDownload(output, Buffer.from("fetch"));
    assert.equal(fs.readFileSync(output, "utf8"), "fetch");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a rejected managed file name cannot suppress an earlier screenshot", () =>
  check(async ({ assert, run, paths, join, fs }) => {
    const result = await run(async () => {
      const page = (await createTaskSpace("test")).page("p1");
      await page.screenshot();
      for (const name of [
        "CON.txt",
        "com1 .txt",
        "nul",
        "x|y",
        "a?",
        "b*",
        "tail.",
        "end ",
        ".tmp-reserved",
        "a\u0085b",
        "名".repeat(86),
        "x/y",
      ]) {
        await assert.rejects(
          page.screenshot({ path: join(paths.download_dir, name) }),
          { code: "INVALID_FILE_NAME" },
        );
      }
      await page.fetch("https://example.test/a", {
        saveAs: join(paths.download_dir, "report-12:30.txt"),
      });
    });
    assert.equal(result.error.code, "INVALID_FILE_NAME");
    assert.deepEqual(fs.readdirSync(paths.download_dir), []);
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0].kind, "screenshot");
    assert.deepEqual(fs.readdirSync(paths.screenshot_dir), [
      result.files[0].name,
    ]);
  }));

test("managed saves count a screenshot once, reject overwrites and serialize parallel writers", () =>
  check(async ({ assert, run, paths, join, fs, modules }) => {
    const { saveDownload } = await import(modules + "mcp-artifacts.js");
    const file = join(paths.download_dir, "reply.txt");
    const source = join(paths.upload_dir, "input.txt");
    fs.writeFileSync(source, "copy");
    const result = await run(
      async () => {
        const page = (await createTaskSpace("test")).page("p1");
        await page.fetch("https://example.test/a", { saveAs: file });
        await assert.rejects(
          saveDownload(file, {
            path: source,
            identity: fs.lstatSync(source, { bigint: true }),
          }),
          {
            code: "FILE_ALREADY_EXISTS",
            saved: false,
          },
        );
        await assert.rejects(
          saveDownload(downloadPath("large.bin"), Buffer.alloc(33)),
          {
            code: "FILE_TOO_LARGE",
          },
        );
        await assert.rejects(
          saveDownload(downloadPath("excess.bin"), Buffer.alloc(29)),
          {
            code: "DEVICE_FILE_QUOTA_EXCEEDED",
          },
        );
        const outcomes = await Promise.allSettled([
          page.screenshot({ path: downloadPath("extra.png") }),
          page.screenshot(),
        ]);
        assert.equal(
          outcomes.filter((r) => r.status === "fulfilled").length,
          1,
        );
        assert.equal(
          outcomes.find((r) => r.status === "rejected").reason.code,
          "DEVICE_FILE_QUOTA_EXCEEDED",
        );
      },
      {
        file_limits: {
          max_artifacts: 128,
          capture_files_left: 384,
          capture_bytes_left: 1024 ** 3,
          max_file_bytes: 32,
          max_space_bytes: 33,
          max_space_files: 3,
          used_bytes: 4,
          used_files: 1,
        },
      },
    );
    assert.equal(result.execution.status, "completed", result.error?.message);
    assert.equal(result.files.length, 2);
    assert.equal(fs.readFileSync(file, "utf8"), "reply");
    const output = [
      ...fs.readdirSync(paths.download_dir),
      ...fs.readdirSync(paths.screenshot_dir),
    ];
    assert.equal(output.length, 2);
    assert.equal(result.file_saves.filter((f) => f.saved).length, 2);
  }));

test("520 capture attempts preserve download slots and reject before writing", () =>
  check(async ({ assert, run, paths, fs, modules }) => {
    const { reserveScreenshot, saveDownload } = await import(
      modules + "mcp-artifacts.js"
    );
    const save = () =>
      reserveScreenshot("p1", undefined, false).record(Buffer.from("x"));
    for (let round = 0; round < 5; round++) {
      const used = fs.readdirSync(paths.screenshot_dir).length;
      const result = await run(
        async () => {
          // The last 128 device slots are reserved for explicit saves.
          const attempts = Array.from({ length: round < 4 ? 128 : 7 }, () =>
            Promise.resolve().then(save),
          );
          const outcomes = await Promise.allSettled(attempts);
          if (round < 3) {
            assert.ok(outcomes.every((o) => o.status === "fulfilled"));
            if (round === 0)
              await assert.rejects(Promise.resolve().then(save), {
                code: "ARTIFACT_LIMIT_EXCEEDED",
              });
          } else {
            assert.ok(
              outcomes.every(
                (o) => o.reason?.code === "DEVICE_FILE_QUOTA_EXCEEDED",
              ),
            );
          }
        },
        {
          file_limits: {
            max_artifacts: 128,
            max_file_bytes: 1024,
            max_space_bytes: 1024,
            max_space_files: 512,
            used_files: used,
            used_bytes: used,
            capture_files_left: 384 - used,
            capture_bytes_left: 768 - used,
          },
        },
      );
      assert.equal(result.execution.status, "completed", result.error?.message);
      assert.equal(result.files.length, round < 3 ? 128 : 0);
      if (round < 3)
        assert.equal(
          result.file_saves.filter(
            (f) => f.target === "screenshots" && f.saved === true,
          ).length,
          128,
        );
      else
        assert.ok(
          result.file_saves.every(
            (f) => f.stage === "before_capture" && !f.saved,
          ),
        );
    }
    const explicit = await run(
      async () => {
        await reserveScreenshot(
          "p1",
          downloadPath("requested.png"),
          false,
        ).record(Buffer.from("x"));
        await saveDownload(downloadPath("report.txt"), Buffer.from("report"));
      },
      {
        file_limits: {
          max_artifacts: 128,
          max_file_bytes: 1024,
          max_space_bytes: 1024,
          max_space_files: 512,
          used_files: 384,
          used_bytes: 384,
          capture_files_left: 0,
          capture_bytes_left: 384,
        },
      },
    );
    assert.equal(
      explicit.execution.status,
      "completed",
      explicit.error?.message,
    );
    assert.deepEqual(
      explicit.files.map((a) => a.source),
      ["downloads", "downloads"],
    );
    assert.equal(fs.readdirSync(paths.screenshot_dir).length, 384);
  }));

test("private capture bytes are charged once at write time and never block external originals", () =>
  check(async ({ assert, run, paths, join, fs, modules }) => {
    const { reserveScreenshot } = await import(modules + "mcp-artifacts.js");
    const external = join(paths.download_dir, "..", "requested.png");
    const bytes = Buffer.from("data");
    const limits = {
      max_artifacts: 128,
      max_file_bytes: 128,
      max_space_bytes: 512,
      max_space_files: 512,
      used_files: 0,
      used_bytes: 0,
      capture_files_left: 5,
      capture_bytes_left: 4,
    };
    const result = await run(
      async () => {
        const captures = [
          reserveScreenshot("p1", undefined),
          reserveScreenshot("p1", undefined),
        ];
        const saved = await Promise.allSettled(
          captures.map((c) => c.record(bytes)),
        );
        assert.equal(saved[0].status, "fulfilled");
        assert.equal(saved[1].reason.code, "DEVICE_FILE_QUOTA_EXCEEDED");
        await reserveScreenshot("p1", downloadPath("saved.png")).record(bytes);
      },
      { file_limits: limits },
    );
    assert.equal(result.execution.status, "completed", result.error?.message);
    assert.deepEqual(
      result.files.map((a) => a.source),
      ["screenshots", "downloads"],
    );
    const partial = await run(
      async () => {
        await assert.rejects(reserveScreenshot("p1", external).record(bytes), {
          code: "FILE_SAVE_FAILED",
          saved: true,
        });
      },
      { file_limits: { ...limits, capture_files_left: 0 } },
    );
    assert.equal(partial.execution.status, "completed", partial.error?.message);
    assert.deepEqual(
      partial.file_saves.map((f) => [f.target, f.saved, f.code]),
      [
        ["external", true, undefined],
        ["screenshots", false, "DEVICE_FILE_QUOTA_EXCEEDED"],
      ],
    );
    assert.deepEqual(fs.readFileSync(external), bytes);
    assert.deepEqual(fs.readdirSync(paths.screenshot_dir), [
      result.files[0].name,
    ]);
    for (const capture_bytes_left of [undefined, -1, "4"]) {
      const invalid = await run(() => reserveScreenshot("p1", undefined), {
        file_limits: { ...limits, capture_bytes_left },
      });
      assert.equal(invalid.error.code, "FILE_SAVE_FAILED");
    }
  }));

test("a failed round releases held keys and mouse buttons before new input", () =>
  check(async ({ assert, run, input }) => {
    let page;
    const result = await run(async () => {
      page = (await createTaskSpace("test")).page("p1");
      await page.keyboard.down("Shift");
      await page.mouse.down();
      throw new Error("abort");
    });
    assert.equal(result.error.message, "abort");
    assert.deepEqual(input, [
      "rawKeyDown",
      "mousePressed",
      "keyUp",
      "mouseReleased",
    ]);
    const next = await run(() => page.keyboard.down("Shift"));
    assert.equal(next.execution.status, "completed", next.error?.message);
    assert.equal(input.at(-1), "keyUp");
  }));

test("a dialog interrupts a click without freezing the MCP session or replaying the release", () =>
  check(async ({ assert, run, input, notify, calls }) => {
    let page;
    const send = ego.sendCDPMessage.bind(ego);
    let interrupt;
    ego.sendCDPMessage = (payload) => {
      const { method, params, sessionId } = JSON.parse(payload);
      if (method === "Input.dispatchMouseEvent" && params.type === interrupt) {
        input.push(params.type);
        interrupt = undefined;
        queueMicrotask(() =>
          notify(
            "Page.javascriptDialogOpening",
            { type: "confirm", message: "Proceed?" },
            sessionId,
          ),
        );
        return;
      }
      if (method === "Page.handleJavaScriptDialog")
        notify("Page.javascriptDialogClosed", {}, sessionId);
      return send(payload);
    };
    for (const type of ["mouseReleased", "mousePressed"]) {
      interrupt = type;
      input.length = 0;
      const clicked = await run(async () => {
        page ??= (await createTaskSpace("test")).page("p1");
        const receipt = await page.mouse.click(1, 1);
        assert.equal(receipt.dialog.message, "Proceed?");
      });
      assert.equal(
        clicked.execution.status,
        "completed",
        clicked.error?.message,
      );
      assert.equal(clicked.task.state, "active");
      const handled = await run(async () => {
        await assert.rejects(page.keyboard.down("Shift"), /dialog/);
        const ok =
          type === "mouseReleased"
            ? await page.acceptDialog()
            : await page.dismissDialog();
        assert.equal(ok, true);
        await page.keyboard.down("Control");
        await page.keyboard.up("Control");
      });
      assert.equal(
        handled.execution.status,
        "completed",
        handled.error?.message,
      );
      assert.equal(input.filter((e) => e === "mousePressed").length, 1);
      assert.equal(input.filter((e) => e === "mouseReleased").length, 1);
      assert.deepEqual(input.slice(-2), ["rawKeyDown", "keyUp"]);
    }
    assert.deepEqual(
      calls
        .filter(([m]) => m === "Page.handleJavaScriptDialog")
        .map(([, p]) => p.accept),
      [true, false],
    );
  }));

test("a destroyed modal target cannot lock the remaining Pages", () =>
  check(async ({ assert, run, notify, tabs }) => {
    let task;
    const first = await run(async () => {
      task = await createTaskSpace("test");
      const page = task.page("p1");
      await page.mouse.down();
      notify(
        "Page.javascriptDialogOpening",
        { type: "alert", message: "Notice" },
        "s_A",
      );
    });
    assert.equal(first.execution.status, "completed", first.error?.message);
    const blocked = await run(() => task.finish({ keep: [] }));
    assert.equal(blocked.execution.status, "failed");
    assert.match(blocked.error.message, /dialog/);
    tabs.splice(0, 1, { targetId: "survivor", title: "Title", active: true });
    notify("Target.targetDestroyed", { targetId: "A" });
    const next = await run(() => task.tabs());
    assert.equal(next.execution.status, "completed", next.error?.message);
    assert.equal(next.pages[0].title, "Title");
  }));

test("a local site plugin can use a frozen MCP Page only while it is running", () =>
  check(async ({ assert, run, input, fs, join, tabs, spaces, verify }) => {
    tabs[0].url = "https://example.test";
    const dir = join(process.env.EGO_BROWSER_PLUGIN_HOME, "local", "controls");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      join(dir, "ego-plugin.json"),
      JSON.stringify({
        id: "controls",
        version: "1.0.0",
        description: "Test input controls",
        engines: { egoPluginApi: 1 },
        domains: ["example.test"],
        commands: {
          handoff: {
            entry: "handoff.mjs",
            description: "Exercise plugin handoff",
            readOnly: false,
            args: { type: "object" },
            returns: { type: "boolean" },
          },
          press: {
            entry: "press.mjs",
            description: "Exercise input controls",
            readOnly: false,
            args: { type: "object" },
            returns: { type: "boolean" },
          },
        },
      }),
    );
    fs.writeFileSync(
      join(dir, "press.mjs"),
      `export default async function (_, ctx) {
        const { keyboard, mouse } = ctx.page;
        await keyboard.down("Shift");
        await mouse.down();
        await mouse.up();
        await keyboard.up("Shift");
        globalThis.lateInput = () => keyboard.down("Shift");
        return true;
      }`,
    );
    fs.writeFileSync(
      join(dir, "handoff.mjs"),
      `export default async function (_, ctx) {
        if (typeof ctx.uploadPath("in.txt") !== "string" || typeof ctx.downloadPath("out.txt") !== "string") throw Error("async plugin paths");
        await ctx.task.handOff();
        try { await ctx.page.runPlugin("controls/press"); }
        catch (error) { return error.error_code === "EGO_TASK_SPACE_USER_IN_CONTROL"; }
        return false;
      }`,
    );
    const result = await run(async () => {
      const page = (await createTaskSpace("test")).page("p1");
      assert.equal(Object.isFrozen(page), true);
      assert.equal(Reflect.set(page, "keyboard", {}), false);
      assert.equal(await page.runPlugin("controls/press"), true);
      await assert.rejects(globalThis.lateInput(), { code: "PLUGIN_BROKEN" });
    });
    assert.equal(result.execution.status, "completed", result.error?.message);
    const handoff = await run(async () => {
      const task = await useTaskSpace();
      assert.equal(await task.page("p1").runPlugin("controls/handoff"), true);
    });
    assert.deepEqual(handoff.control, { kind: "handed_off" });
    spaces.at(-1).ownership = "agent";
    assert.deepEqual((await verify()).control, { kind: "returned" });
    assert.deepEqual(input, [
      "rawKeyDown",
      "mousePressed",
      "mouseReleased",
      "keyUp",
    ]);
  }));

test("MCP permission commands require the current Page's verified browser context", () =>
  check(async ({ assert, run, calls }) => {
    const commands = [
      [
        "Browser.setPermission",
        {
          permission: { name: "geolocation" },
          setting: "denied",
          origin: "https://example.test",
        },
      ],
      [
        "Browser.grantPermissions",
        { permissions: ["geolocation"], origin: "https://example.test" },
      ],
      ["Browser.resetPermissions", {}],
    ];
    const record = await run(async () => {
      const task = await createTaskSpace("test");
      const page = task.page("p1");
      for (const [method, params] of commands) {
        for (const browserContextId of [undefined, "foreign"]) {
          await assert.rejects(
            page.cdp(method, { ...params, browserContextId }),
            { error_code: "EGO_MCP_CDP_SCOPE" },
          );
        }
        await page.cdp(method, { ...params, browserContextId: "shared" });
      }
    });
    assert.equal(record.execution.status, "completed", record.error?.message);
    for (const [method, params] of commands) {
      const writes = calls.filter(([name]) => name === method);
      assert.equal(writes.length, 1);
      assert.deepEqual(writes[0][1], { ...params, browserContextId: "shared" });
    }
  }));

test("SDK target selection stays within this task and Page", () =>
  check(async ({ assert, run, calls }) => {
    const record = await run(async () => {
      const task = await createTaskSpace("test");
      await assert.rejects(
        task.cdp("Target.closeTarget", { targetId: "foreign" }),
        { error_code: "EGO_MCP_CDP_SCOPE" },
      );
      await assert.rejects(
        task.page("p1").cdp("Target.activateTarget", { targetId: "foreign" }),
        { error_code: "EGO_MCP_CDP_SCOPE" },
      );
      const { targetInfos } = await task.cdp("Target.getTargets");
      assert.deepEqual(
        targetInfos.map((t) => t.targetId),
        ["A"],
      );
    });
    assert.equal(record.execution.status, "completed", record.error?.message);
    assert.ok(
      !calls.some(
        ([method, params]) =>
          method.startsWith("Target.") && params.targetId === "foreign",
      ),
    );
  }));

test("a popup opened between scripts is reported once but cannot fulfill a later waiter", () =>
  check(async ({ assert, run, tabs, notify }) => {
    let page;
    await run(async () => {
      page = (await createTaskSpace("test")).page("p1");
    });
    const popup = (id) => {
      const tab = {
        type: "page",
        title: id,
        targetId: id,
        openerId: "A",
        active: false,
      };
      tabs.push(tab);
      notify("Target.targetCreated", { targetInfo: tab });
    };
    popup("old");
    const record = await run(async () => {
      const wait = page.waitForEvent("popup", { timeout: 500 });
      await page.info();
      popup("new");
      const after = await wait;
      assert.equal(after.label, "p3");
    });
    assert.equal(record.execution.status, "completed", record.error?.message);
    assert.equal(record.pages[1].openerLabel, "p1");
    assert.equal(record.pages[1].openedBy, "unknown");
    assert.equal(record.pages[2].openedBy, "unknown");
    const next = await run(() => {});
    assert.equal(next.pages[1].openerLabel, undefined);
    popup("gone");
    tabs.pop();
    notify("Target.targetDestroyed", { targetId: "gone" });
    assert.equal((await run(() => {})).pages.length, 3);
  }));

test("downloads register saved bytes, discard temporary files and isolate same-pid waiters", () =>
  check(async ({ assert, run, fs, join, paths, modules }) => {
    const downloads = await import(modules + "driver/downloads.js");
    const other = await import(modules + "driver/downloads.js?second-runtime");
    const calls = [];
    let listener;
    const services = {
      async verifyOwner() {},
      async browserContextId() {
        return "context-a";
      },
      async cdp(_method, args) {
        calls.push(args.behavior);
        return {};
      },
      subscribePageEvents(_targetId, fn) {
        listener = fn;
        return () => {};
      },
    };
    const directory = downloads.downloadDirectory();
    const markers = () => fs.readdirSync(join(directory, "waiters"));
    const file = join(paths.download_dir, "report.pdf");
    const source = join(directory, "guid-1");
    const report = await run(async () => {
      const one = downloads.preparePageDownload(services, "A", {
        timeoutMs: 5000,
      });
      await one.ready("s_A");
      const two = other.preparePageDownload(
        { ...services, subscribePageEvents: () => () => {} },
        "B",
        { timeoutMs: 5000 },
      );
      await two.ready("s_B");
      assert.equal(markers().length, 2);
      listener({
        method: "Page.downloadWillBegin",
        params: {
          guid: "guid-1",
          url: "https://example.test/pdf",
          suggestedFilename: "file.pdf",
        },
      });
      const download = await one.event;
      fs.writeFileSync(source, "PDF");
      listener({
        method: "Page.downloadProgress",
        params: { guid: "guid-1", state: "completed" },
      });
      await assert.rejects(download.saveAs("private.pdf"), {
        name: "TypeError",
        message: /downloadPath\(name\)/,
      });
      await assert.rejects(download.saveAs(uploadPath("private.pdf")), {
        code: "UPLOAD_READ_ONLY",
      });
      const existing = downloadPath("old.pdf");
      fs.writeFileSync(existing, "keep me");
      await assert.rejects(download.saveAs(existing), {
        code: "FILE_ALREADY_EXISTS",
        saved: false,
      });
      await download.saveAs(file);
      assert.equal(fs.readFileSync(existing, "utf8"), "keep me");
      assert.equal(markers().length, 1);
      assert.deepEqual(calls, ["allowAndName", "allowAndName"]);
      await two.dispose();
      assert.equal(calls.at(-1), "default");
    });
    assert.equal(report.execution.status, "completed", report.error?.message);
    assert.equal(report.files.length, 1);
    assert.equal(report.files[0].name, "report.pdf");
    assert.equal(report.files[0].size_bytes, 3);
    assert.deepEqual(
      report.file_saves.map((f) => [
        f.target,
        f.stage,
        f.saved,
        f.code,
        f.name,
      ]),
      [
        [
          "rejected",
          "download_received",
          false,
          "INVALID_FILE_NAME",
          undefined,
        ],
        ["rejected", "download_received", false, "UPLOAD_READ_ONLY", undefined],
        [
          "downloads",
          "download_received",
          false,
          "FILE_ALREADY_EXISTS",
          "old.pdf",
        ],
        ["downloads", "download_received", true, undefined, "report.pdf"],
      ],
    );
    assert.equal(markers().length, 0);
    assert.ok(!fs.existsSync(source));
    assert.equal(fs.readFileSync(file, "utf8"), "PDF");
  }));

test("an expired ownership read cannot claim the file or freeze a verified reset", () =>
  check(async ({ assert, run, calls, notify, fs, join, modules }) => {
    const { downloadDirectory } = await import(modules + "driver/downloads.js");
    const path = join(downloadDirectory(), "delayed");
    let page;
    const first = await run(async () => {
      page = (await createTaskSpace("test")).page("p1");
      const list = ego.listTaskSpaces;
      const release = Promise.withResolvers();
      const send = ego.sendCDPMessage;
      ego.sendCDPMessage = function (...args) {
        send.apply(this, args);
        const { method, params, sessionId } = JSON.parse(args.at(-1));
        if (
          method !== "Page.setDownloadBehavior" ||
          params.behavior !== "allowAndName"
        )
          return;
        ego.listTaskSpaces = async () => {
          ego.listTaskSpaces = list;
          const response = list.call(ego);
          await release.promise;
          return response;
        };
        fs.writeFileSync(path, "unclaimed");
        notify(
          "Page.downloadWillBegin",
          {
            guid: "delayed",
            suggestedFilename: "test.txt",
            url: "https://example.test/file",
          },
          sessionId,
        );
      };
      try {
        await assert.rejects(
          page.waitForEvent("download", { timeout: 100 }),
          /verifying ownership/,
        );
      } finally {
        release.resolve();
        ego.listTaskSpaces = list;
        ego.sendCDPMessage = send;
      }
    });
    assert.equal(first.execution.status, "completed", first.error?.message);
    assert.deepEqual(
      calls
        .filter(([method]) => method === "Page.setDownloadBehavior")
        .map(([, params]) => params.behavior),
      ["allowAndName", "default"],
    );
    assert.equal(fs.readFileSync(path, "utf8"), "unclaimed");
    assert.equal((await run(() => page.info())).execution.status, "completed");
  }));

for (const action of ["keep", "close", "handOff"]) {
  test(`a pending download is drained before task exits via ${action}`, () =>
    check(async ({ assert, run, calls }, mode) => {
      const armed = Promise.withResolvers();
      const send = ego.sendCDPMessage;
      const exit = {
        keep: "completeTaskSpace",
        close: "closeTaskSpace",
        handOff: "handOffTaskSpace",
      }[mode];
      const original = ego[exit];
      let acknowledged = false;
      let exited = false;
      ego[exit] = function (...args) {
        assert.ok(acknowledged, exit + " ran before the reset reply");
        exited = true;
        return original.apply(this, args);
      };
      ego.sendCDPMessage = function (...args) {
        const { method, params, id, sessionId } = JSON.parse(args.at(-1));
        if (method === "Page.setDownloadBehavior") {
          if (params.behavior === "default") {
            assert.equal(args[0], 12);
            calls.push([method, params, sessionId]);
            // Let a missing await reach the actual native exit hook.
            setTimeout(() => {
              this.onCDPMessage(JSON.stringify({ id, result: {}, sessionId }));
              acknowledged = true;
            }, 50);
            return;
          }
          armed.resolve();
        }
        send.apply(this, args);
      };
      const result = await run(async () => {
        const task = await createTaskSpace("test");
        void task.page("p1").waitForEvent("download", { timeout: 2000 });
        await armed.promise;
        if (mode === "handOff") await task.handOff();
        else await task.finish({ keep: mode === "keep" ? ["p1"] : [] });
      });
      assert.equal(exited, true, exit + " must run after the reset reply");
      assert.equal(result.execution.status, "completed", result.error?.message);
      assert.equal(result.download_restore_unconfirmed, undefined);
      assert.equal(
        result.task.state,
        mode === "handOff" ? "user_control" : "finished",
      );
      if (mode === "handOff")
        assert.deepEqual(result.control, { kind: "handed_off" });
      assert.deepEqual(
        calls
          .filter(([method]) => method === "Page.setDownloadBehavior")
          .map(([, params]) => params.behavior),
        ["allowAndName", "default"],
      );
    }, action));
}

test("MCP can wait again after a timeout without arming two downloads on one Page", () =>
  check(async ({ assert, run, calls }) => {
    const result = await run(async () => {
      const task = await createTaskSpace("test");
      const wait = () =>
        task.page("p1").waitForEvent("download", { timeout: 100 });
      await assert.rejects(wait(), /timed out after 100ms/);
      const next = wait();
      assert.throws(wait, /already has an active download wait/);
      await assert.rejects(next, /timed out after 100ms/);
    });
    assert.equal(result.execution.status, "completed", result.error?.message);
    assert.equal(result.download_restore_unconfirmed, undefined);
    assert.deepEqual(
      calls
        .filter(([method]) => method === "Page.setDownloadBehavior")
        .map(([, params]) => params.behavior),
      ["allowAndName", "default", "allowAndName", "default"],
    );
  }));

for (const failure of ["refused", "takeover", "missing reset reply"]) {
  test(`MCP reports the download warning alongside the actual control change (${failure})`, () =>
    check(async ({ assert, run, spaces, verify }, mode) => {
      const send = ego.sendCDPMessage;
      const armed = Promise.withResolvers();
      let resets = 0;
      ego.sendCDPMessage = function (...args) {
        const { method, id, params } = JSON.parse(args.at(-1));
        if (method === "Page.setDownloadBehavior") {
          if (params.behavior === "default") {
            resets++;
            if (mode === "missing reset reply") return;
            return this.onCDPMessage(
              JSON.stringify({
                id,
                error: { code: -32000, message: "reset refused" },
              }),
            );
          }
          armed.resolve();
        }
        send.apply(this, args);
      };
      const result = await run(async () => {
        const task = await createTaskSpace("test");
        console.log("private");
        console.error("private diagnostic");
        void task.page("p1").waitForEvent("download");
        await armed.promise;
        if (mode === "takeover")
          spaces.at(-1).ownership = "agentDelegatedToUser";
        await task.handOff();
      });
      assert.equal(result.download_restore_unconfirmed, true);
      assert.equal(result.task.state, "user_control");
      assert.equal(result.out, "[ego-mcp-v2]\n");
      assert.doesNotMatch(result.err, /private/);
      assert.deepEqual(result.pages, []);
      assert.deepEqual(result.file_saves, []);
      assert.deepEqual(result.notices, []);
      if (mode === "missing reset reply") {
        // The native handoff succeeded. Its receipt cannot settle a separate
        // command whose outcome the browser never reported.
        assert.equal(resets, 1);
        assert.equal(spaces.at(-1).ownership, "agentDelegatedToUser");
        assert.deepEqual(result.control, { kind: "handed_off" });
        assert.equal(result.execution.status, "stopped");
        assert.equal(result.error.code, "EGO_MCP_OUTCOME_UNKNOWN");
        return;
      }
      if (mode === "refused") {
        assert.equal(resets, 1);
        assert.equal(
          result.execution.status,
          "completed",
          result.error?.message,
        );
        assert.equal(result.error, null);
        assert.deepEqual(result.control, { kind: "handed_off" });
      } else {
        assert.equal(resets, 0);
        assert.equal(result.execution.status, "stopped");
        assert.equal(result.error.code, "EGO_TASK_SPACE_USER_IN_CONTROL");
      }
      spaces.at(-1).ownership = "agent";
      const next = await verify();
      assert.deepEqual(next.control, { kind: "returned" });
      assert.equal(next.download_restore_unconfirmed, undefined);
    }, failure));
}

test("different Profiles restore download behavior independently across Runtimes", () =>
  check(async ({ assert, run, modules }) => {
    const same = await import(modules + "driver/downloads.js");
    const other = await import(modules + "driver/downloads.js?another-profile");
    const resets = [];
    const waiter = (driver, id, context) =>
      driver.preparePageDownload(
        {
          async verifyOwner() {},
          async browserContextId() {
            return context;
          },
          async cdp(_method, { behavior }, session) {
            if (behavior === "default") resets.push(session);
            return {};
          },
          subscribePageEvents() {
            return () => {};
          },
        },
        id,
        { timeoutMs: 5000 },
      );
    const report = await run(async () => {
      const a = waiter(same, "A", "ctxA");
      const b = waiter(other, "B", "ctxB");
      const c = waiter(same, "C", "ctxC");
      await Promise.all([a.ready("a"), b.ready("b"), c.ready("c")]);
      await a.dispose();
      assert.deepEqual(resets, ["a"]);
      await b.dispose();
      assert.deepEqual(resets, ["a", "b"]);
      await c.dispose();
      assert.deepEqual(resets, ["a", "b", "c"]);
    });
    assert.equal(report.execution.status, "completed", report.error?.message);
  }));

test("unsettled event waits are cleaned up even after a thrown script", () =>
  check(async ({ assert, run, calls }) => {
    let page;
    const first = await run(async () => {
      page = (await createTaskSpace("test")).page("p1");
      void page.waitForEvent("popup");
      void page.waitForEvent("download");
      void page.waitForFileChooser();
      await new Promise((resolve) => setTimeout(resolve, 30));
      throw new Error("end");
    });
    assert.equal(first.error.message, "end");
    const second = await run(async () => {
      void page.waitForEvent("download");
      void page.waitForFileChooser();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    assert.equal(second.execution.status, "completed", second.error?.message);
    assert.equal(
      calls.filter(
        ([m, p]) =>
          m === "Page.setDownloadBehavior" && p.behavior === "default",
      ).length,
      2,
    );
    assert.equal(
      calls.filter(
        ([m, p]) =>
          m === "Page.setInterceptFileChooserDialog" && p.enabled === false,
      ).length,
      2,
    );
  }));

test("a takeover cannot mask unconfirmed cleanup", () =>
  check(async ({ assert, run, modules }) => {
    const { onAmbientCleanup } = await import(modules + "plugin-hooks.js");
    const { markHardStop } = await import(modules + "output-sink.js");
    const record = await run(async () => {
      await createTaskSpace("test");
      console.log("private");
      await (await useTaskSpace()).page("p1").screenshot();
      onAmbientCleanup(() => {
        throw new Error("unconfirmed");
      });
      markHardStop("The user took control", "EGO_TASK_SPACE_USER_IN_CONTROL");
    });
    assert.equal(record.execution.status, "stopped");
    assert.equal(record.error.code, "EGO_MCP_OUTCOME_UNKNOWN");
    assert.equal(record.out, "[ego-mcp-v2]\n");
    assert.deepEqual(record.files, []);
  }));

test("failed cleanup stops publication and blocks the next script", () =>
  check(async ({ assert, run, modules }) => {
    const { onAmbientCleanup } = await import(modules + "plugin-hooks.js");
    const first = await run(async () => {
      onAmbientCleanup(() => {
        throw new Error("unconfirmed");
      });
      console.log("not safe");
    });
    assert.equal(first.execution.status, "stopped");
    assert.equal(first.error.code, "EGO_MCP_OUTCOME_UNKNOWN");
    assert.equal(first.out, "[ego-mcp-v2]\n");
    let ran = false;
    const second = await run(() => {
      ran = true;
    });
    assert.equal(second.execution.entered, false);
    assert.equal(ran, false);
  }));

test("plugin finalizers share a deadline and do not write into later output", () =>
  check(async ({ assert, run, modules }) => {
    const { registerRoundFinalizer } = await import(modules + "output-sink.js");
    const first = await run(() => {
      registerRoundFinalizer(async () => ({ text: "hint" }));
      registerRoundFinalizer(async () => new Promise(() => {}));
    });
    assert.equal(first.execution.status, "completed");
    assert.equal(first.out, "[ego-mcp-v2]\n");
    assert.deepEqual(first.notices, ["hint"]);
    assert.deepEqual((await run(() => {})).notices, []);
  }));

test("a returned task protects pages the user opened during external control", () =>
  check(async ({ assert, run, tabs, spaces }) => {
    let task;
    await run(async () => {
      task = await createTaskSpace("test");
    });
    spaces.at(-1).ownership = "agentDelegatedToUser";
    assert.equal((await run(() => {})).execution.status, "stopped");
    tabs.push({ targetId: "user-tab", title: "User", active: false });
    spaces.at(-1).ownership = "agent";
    const result = await run(() => task.tabs());
    assert.equal(result.execution.status, "completed", result.error?.message);
    assert.equal(result.pages[1].openedBy, "unknown");
    assert.deepEqual(result.control, { kind: "returned" });
    const finish = await run(() => task.finish({ keep: [] }));
    assert.equal(finish.task.state, "finished");
    assert.deepEqual(
      tabs.map(({ targetId }) => targetId),
      ["user-tab"],
    );
    assert.equal(finish.pages[0].openedBy, "unknown");
  }));

test("a brief takeover between checks leaves unverified tabs and popups protected at finish", () =>
  check(async ({ assert, run, spaces, tabs, notify, calls }) => {
    const result = await run(async () => {
      const task = await createTaskSpace("test");
      await task.tabs();
      // The current browser reports only the latest ownership state. No SDK
      // call observes the intervening takeover, even with a known opener.
      spaces.at(-1).ownership = "agentDelegatedToUser";
      const popup = {
        targetId: "popup",
        type: "page",
        openerId: "A",
        title: "Popup",
      };
      tabs.push({ targetId: "personal", title: "User" }, popup);
      notify("Target.targetCreated", { targetInfo: popup });
      spaces.at(-1).ownership = "agent";
      await new Promise((resolve) => setTimeout(resolve, 20));
      const inventory = await task.tabs();
      assert.deepEqual(
        inventory.map((t) => t.openedBy),
        ["agent", "unknown", "unknown"],
      );
      await task.finish({ keep: [] });
    });
    assert.equal(result.execution.status, "completed", result.error?.message);
    assert.equal(result.task.state, "finished");
    assert.deepEqual(
      tabs.map((t) => t.targetId),
      ["personal", "popup"],
    );
    assert.deepEqual(
      result.pages.map((t) => t.openedBy),
      ["unknown", "unknown"],
    );
    assert.deepEqual(
      calls
        .filter(([method]) => method === "Target.closeTarget")
        .map(([, params]) => params.targetId),
      ["A"],
    );
  }));

test("an unobserved takeover and return between scripts cannot close the user's tabs", () =>
  check(async ({ assert, run, tabs, spaces, calls }) => {
    let task;
    await run(async () => {
      task = await createTaskSpace("test");
    });
    spaces.at(-1).ownership = "agentDelegatedToUser";
    tabs.push({ targetId: "personal", title: "User", active: false });
    spaces.at(-1).ownership = "agent";
    const result = await run(() => task.finish({ keep: [] }));
    assert.equal(result.execution.status, "completed", result.error?.message);
    assert.equal(result.task.state, "finished");
    assert.ok(!calls.some(([method]) => method === "close"));
    assert.deepEqual(
      tabs.map(({ targetId }) => targetId),
      ["personal"],
    );
    assert.equal(spaces.at(-1).ownership, "user");
    assert.equal(result.pages[0].openedBy, "unknown");
  }));

test("a missing tab inventory cannot authorize closing a task window", () =>
  check(async ({ assert, run, tabs, calls }) => {
    let task;
    await run(async () => {
      task = await createTaskSpace("test");
    });
    tabs.push({ targetId: "user", title: "Personal" });
    ego.listTabs = () => ({});
    const ended = await run(() => task.finish({ keep: [] }));
    assert.notEqual(ended.execution.status, "completed");
    assert.ok(
      !calls.some(([name]) => ["close", "Target.closeTarget"].includes(name)),
    );
    assert.equal(tabs.length, 2);
  }));

test("large page titles and diagnostic text cannot bury a verified receipt", () =>
  check(async ({ assert, run, tabs, read }) => {
    await run(() => createTaskSpace("test"));
    const title = "文".repeat(4096);
    for (let i = 0; i < 43; i++) tabs.push({ targetId: "user-" + i, title });
    const page = await run(() => {});
    assert.equal(page.execution.status, "completed");
    assert.equal(page.pages.length, 44);
    assert.equal(page.pages.at(-1).openedBy, "unknown");
    const diagnostic = await run(() => {
      throw Object.assign(new Error(title.repeat(50)), {
        details: { data: title.repeat(50) },
      });
    });
    assert.equal(diagnostic.execution.status, "failed");
    assert.equal(diagnostic.error.code, "Error");
    assert.ok(diagnostic.error.message.endsWith("…"));
    for (const id of [4, 5])
      assert.ok(
        Buffer.byteLength(JSON.stringify(read(id + ".ended"))) < 512 * 1024,
      );
  }));

test("finish checks for late tabs before closing the window", () =>
  check(async ({ assert, run, tabs, calls }) => {
    const list = ego.listTabs;
    const result = await run(async () => {
      const task = await createTaskSpace("test");
      let reads = 0;
      ego.listTabs = () => {
        if (++reads === 2) tabs.push({ targetId: "late", title: "Late" });
        return list();
      };
      await task.finish({ keep: [] });
    });
    assert.equal(result.execution.status, "failed");
    assert.equal(result.task.state, "active");
    assert.match(result.error.message, /tab list changed/);
    assert.equal(result.pages[1].openedBy, "unknown");
    assert.ok(
      !calls.some(([method]) =>
        ["close", "Target.closeTarget"].includes(method),
      ),
    );
  }));

test("a takeover after partial finish freezes the original operation", () =>
  check(async ({ assert, run, tabs, spaces }) => {
    let task;
    await run(async () => {
      task = await createTaskSpace("test");
      await task.newPage();
    });
    tabs.push({ targetId: "personal", title: "User", active: false });
    ego.completeTaskSpace = () => {
      spaces.at(-1).ownership = "agentDelegatedToUser";
      return {
        error: "User took over",
        error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
        reason: "manual_takeover",
      };
    };
    const result = await run(async () => {
      console.log("hidden");
      await task.finish({ keep: [] });
    });
    assert.deepEqual(
      tabs.map(({ targetId }) => targetId),
      ["personal"],
    );
    assert.equal(result.execution.status, "stopped");
    assert.equal(result.error.code, "EGO_MCP_OUTCOME_UNKNOWN");
    assert.equal(result.control, undefined);
    assert.equal(result.out, "[ego-mcp-v2]\n");
    assert.deepEqual(result.files, []);
  }));

test("an inconclusive finish cannot be repeated even if the script catches errors", () =>
  check(async ({ assert, run, calls }) => {
    ego.closeTaskSpace = () => {
      calls.push(["close"]);
      throw new Error("disconnected");
    };
    const record = await run(async () => {
      const task = await createTaskSpace("test");
      for (let i = 0; i < 2; i++) {
        try {
          await task.finish({ keep: [] });
        } catch {}
      }
    });
    assert.equal(record.execution.status, "stopped");
    assert.equal(record.task.state, "unknown");
    assert.equal(record.error.code, "EGO_MCP_OUTCOME_UNKNOWN");
    assert.equal(calls.filter(([name]) => name === "close").length, 1);
  }));

test("MCP idle timers are unref'd, canceled on start, shortened only by a confirmed finish", () =>
  check(async ({ assert, run }) => {
    const timers = [];
    const original = globalThis.setTimeout;
    const clear = globalThis.clearTimeout;
    const canceled = new Set();
    globalThis.clearTimeout = (timer) => {
      canceled.add(timer);
      clear(timer);
    };
    globalThis.setTimeout = (callback, ms, ...args) => {
      const timer = original(callback, ms, ...args);
      if (ms === 3600000 || ms === 5000) timers.push({ timer, ms });
      return timer;
    };
    let task;
    try {
      await run(async () => {
        task = await createTaskSpace("test");
      });
      assert.equal(timers.at(-1).ms, 3600000);
      const idle = timers.at(-1).timer;
      assert.equal(idle.hasRef(), false);
      const finish = await run(async () => {
        assert.ok(canceled.has(idle));
        await task.finish({ keep: [] });
      });
      assert.equal(finish.task.state, "finished");
      assert.equal(timers.at(-1).ms, 5000);
      assert.equal(timers.at(-1).timer.hasRef(), false);
    } finally {
      globalThis.setTimeout = original;
      globalThis.clearTimeout = clear;
    }
  }));

test("manual Session preserves the process sink without enabling the MCP timer or globals", () => {
  const result = spawnSync(process.execPath, ["--input-type=module"], {
    encoding: "utf8",
    input: `
      import assert from "node:assert/strict";
      await import(${JSON.stringify(new URL("../dist/src/index.js", import.meta.url).href)});
      globalThis.setTimeout = () => {throw new Error("unexpected MCP idle timer")};
      for (const id of [1,2]) {
        process.emit("ego:script-start",{id});
        assert.equal(typeof globalThis.uploadPath,"undefined");
        assert.equal(typeof globalThis.downloadPath,"undefined");
        console.log("manual",id);
        await Promise.all(process.listeners("ego:script-end").map(fn=>fn({id})));
      }
      process.stdout.write("before exit\\n");
    `,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "before exit\nmanual 1\nmanual 2\n");
});

for (const mode of [
  "copy",
  "screenshot",
  "explicit-handoff",
  "private-handoff",
  "private-error",
  "io-error",
  "timeout",
]) {
  test(`round cleanup waits for submitted file writes (${mode})`, () =>
    check(
      async ({ assert, run, fs, join, paths, modules, control_dir }, mode) => {
        const { syncBuiltinESMExports } = await import("node:module");
        const { saveDownload, reserveScreenshot } = await import(
          modules + "mcp-artifacts.js"
        );
        const { onAmbientCleanup } = await import(modules + "plugin-hooks.js");
        const file = join(paths.download_dir, "same.png");
        const source = join(paths.upload_dir, "source");
        fs.writeFileSync(source, "old");
        const method = "link";
        const original = fs.promises[method];
        const started = Promise.withResolvers();
        const cleaning = Promise.withResolvers();
        const release = Promise.withResolvers();
        let attempts = 0;
        fs.promises[method] = async (...args) => {
          const target = args[1];
          if (mode === "timeout" && target.startsWith(paths.screenshot_dir))
            return original(...args);
          if (target !== file && !target.startsWith(paths.screenshot_dir))
            return original(...args);
          attempts++;
          started.resolve();
          await release.promise;
          if (mode === "io-error") throw new Error("disk failure");
          return original(...args);
        };
        syncBuiltinESMExports();
        try {
          const first = run(
            async () => {
              onAmbientCleanup(() => cleaning.resolve());
              console.log("private");
              if (mode.endsWith("-handoff") || mode === "private-error") {
                const task = await createTaskSpace("test");
                const path = mode === "explicit-handoff" ? file : undefined;
                void reserveScreenshot("p1", path).record(
                  Buffer.from("pending"),
                );
                await started.promise;
                if (mode === "private-error") throw new Error("sibling failed");
                await task.handOff();
              } else if (mode === "screenshot") {
                const page = (await createTaskSpace("test")).page("p1");
                void page.screenshot({ path: file });
                await started.promise;
              } else if (mode === "copy") {
                await Promise.all([
                  saveDownload(file, {
                    path: source,
                    identity: fs.lstatSync(source, { bigint: true }),
                  }),
                  started.promise.then(() => {
                    throw new Error("sibling failed");
                  }),
                ]);
              } else {
                if (mode === "timeout")
                  await reserveScreenshot("p1", undefined).record(
                    Buffer.from("earlier"),
                  );
                // No await. Neither the second screenshot copy nor the queued save
                // may start after the SDK enters cleanup.
                void reserveScreenshot("p1", file).record(Buffer.from("old"));
                void reserveScreenshot("p1", file).record(
                  Buffer.from("queued"),
                );
                await started.promise;
              }
            },
            mode === "timeout" ? { deadline_ms: Date.now() + 350 } : {},
          );
          await cleaning.promise;
          await new Promise(setImmediate);
          assert.equal(fs.existsSync(join(control_dir, "3.ended.json")), false);
          if (mode !== "timeout") release.resolve();
          const result = await first;
          assert.equal(attempts, 1);
          if (mode === "copy" || mode === "screenshot") {
            assert.equal(result.files.length, 1);
            assert.equal(result.file_saves.length, 1);
            const [item] = result.files;
            const [fact] = result.file_saves;
            assert.equal(
              item.kind,
              mode === "copy" ? "download" : "screenshot",
            );
            assert.equal(item.source, "downloads");
            assert.equal(item.name, "same.png");
            assert.equal(item.size_bytes, fs.statSync(file).size);
            assert.equal(fact.saved, true);
            assert.equal(fact.code, undefined);
            assert.equal(fact.name, item.name);
            assert.equal(fact.artifact.sha256, item.sha256);
            assert.equal(fact.artifact.size_bytes, item.size_bytes);
          } else assert.deepEqual(result.files, []);
          if (mode.endsWith("-handoff") || mode === "private-error") {
            if (mode === "private-error")
              assert.equal(result.error.message, "sibling failed");
            else assert.equal(result.control?.kind, "handed_off");
            if (mode === "explicit-handoff")
              assert.equal(fs.readFileSync(file, "utf8"), "pending");
            assert.deepEqual(result.file_saves, []);
            assert.deepEqual(fs.readdirSync(paths.screenshot_dir), []);
            return;
          }
          if (mode === "timeout") {
            assert.equal(result.error.code, "EGO_MCP_OUTCOME_UNKNOWN");
            assert.equal(fs.readdirSync(paths.screenshot_dir).length, 1);
            assert.equal(result.out, "[ego-mcp-v2]\n");
            assert.equal(
              (await run(() => saveDownload(file, Buffer.from("new"))))
                .execution.entered,
              false,
            );
            return;
          }
          if (mode === "copy")
            assert.equal(result.error.message, "sibling failed");
          else
            assert.equal(
              result.execution.status,
              "completed",
              result.error?.message,
            );
          if (mode === "copy")
            assert.equal(fs.readFileSync(file, "utf8"), "old");
          if (mode === "screenshot") assert.ok(fs.existsSync(file));
        } finally {
          fs.promises[method] = original;
          syncBuiltinESMExports();
          release.resolve();
        }
        assert.equal(
          fs
            .readdirSync(paths.download_dir)
            .some((name) => name.startsWith(".tmp-")),
          false,
        );
        const nextFile = join(paths.download_dir, "new.png");
        const next = await run(() =>
          saveDownload(nextFile, Buffer.from("new")),
        );
        assert.equal(next.execution.status, "completed", next.error?.message);
        assert.equal(fs.readFileSync(nextFile, "utf8"), "new");
        assert.equal(next.files.length, 1);
      },
      mode,
    ));
}

test("MCP cancellation and deadlines reach nested plugins without becoming plugin timeouts", () =>
  check(async ({ assert, run, input, fs, join, tabs, control_dir }) => {
    tabs[0].url = "https://example.test";
    const dir = join(process.env.EGO_BROWSER_PLUGIN_HOME, "local", "budget");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      join(dir, "ego-plugin.json"),
      JSON.stringify({
        id: "budget",
        version: "1.0.0",
        description: "Exercise plugin cancellation",
        engines: { egoPluginApi: 1 },
        domains: ["example.test"],
        commands: {
          run: {
            entry: "run.mjs",
            description: "Run a test step",
            readOnly: false,
            args: { type: "object" },
          },
        },
      }),
    );
    fs.writeFileSync(
      join(dir, "run.mjs"),
      "export default (_, ctx) => globalThis.pluginStep(ctx);",
    );
    let page;
    const first = await run(async () => {
      page = (await createTaskSpace("test")).page("p1");
    });
    const execute = () => page.runPlugin("budget/run");
    let signal;
    globalThis.pluginStep = async (ctx) => {
      signal = ctx.signal;
      await ctx.page.keyboard.down("Shift");
      fs.writeFileSync(join(control_dir, "4.cancel"), "");
      await ctx.page.waitForTimeout(5000);
    };
    const stopped = await run(execute);
    assert.equal(stopped.error?.code, "EGO_MCP_CANCELLED");
    assert.equal(signal.reason.code, "EGO_MCP_CANCELLED");
    assert.deepEqual(stopped.task, first.task);
    assert.deepEqual(input, ["rawKeyDown", "keyUp"]);

    let reads = 0;
    ego.listProfiles = () => {
      reads++;
      return { profiles: [] };
    };
    const now = Date.now;
    const deadline_ms = now() + 10_000;
    globalThis.pluginStep = ({ page }) => {
      globalThis.pluginStep = async (ctx) => {
        signal = ctx.signal;
        // Advance into the cleanup reserve without yielding to the round timer.
        Date.now = () => deadline_ms - 1000;
        try {
          await ctx.profiles();
        } finally {
          Date.now = now;
        }
      };
      return page.runPlugin("budget/run");
    };
    const expired = await run(execute, { deadline_ms });
    assert.equal(expired.error?.code, "EGO_MCP_TIMEOUT");
    assert.equal(signal.reason.code, "EGO_MCP_TIMEOUT");
    assert.equal(reads, 0);
    assert.deepEqual(expired.task, first.task);

    globalThis.pluginStep = () => new Promise(() => {});
    const local = await run(() =>
      page.runPlugin("budget/run", {}, { timeout: 50 }),
    );
    assert.equal(local.error?.code, "TIMEOUT");
    assert.equal((await run(() => page.title())).execution.status, "completed");
  }));

test("MCP stops plugin writes cancelled during download and preserves earlier commits", () =>
  check(async ({ assert, run, modules, fs, join, control_dir }) => {
    const { bundleIntegrity } = await import(modules + "plugins/manifest.js");
    const { readLock, pluginPaths } = await import(
      modules + "plugins/store.js"
    );
    const base = "https://plugins.test/";
    const bundle = (id, version = "1.0.0") => ({
      format: 1,
      manifest: {
        id,
        version,
        domains: ["example.test"],
        commands: { run: { entry: "run.mjs", description: "A test" } },
      },
      files: { "run.mjs": "export default () => true;" },
    });
    const index = (...ids) => ({
      format: 1,
      plugins: ids.map((id) => {
        const b = bundle(id);
        const { manifest } = b;
        return {
          id,
          domains: manifest.domains,
          versions: [
            {
              version: manifest.version,
              bundle: id,
              manifest,
              integrity: bundleIntegrity(b),
            },
          ],
        };
      }),
    });
    let published = index("stale");
    let third = bundle("third");
    let interrupt, stopped;
    process.env.EGO_BROWSER_PLUGIN_INDEX = base + "index";
    globalThis.fetch = async (url, { signal }) => {
      const id = url.slice(base.length);
      if (interrupt?.id === id) {
        fs.writeFileSync(join(control_dir, interrupt.round + ".cancel"), "");
        // Even if a response races abort and succeeds, it may not be committed.
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 500);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              stopped = signal.reason.code;
              resolve();
            },
            { once: true },
          );
        });
      }
      return Response.json(
        id === "index" ? published : id === "third" ? third : bundle(id),
      );
    };
    const cancel = async (round, id, fn) => {
      stopped = undefined;
      interrupt = { id, round };
      const result = await run(fn);
      interrupt = undefined;
      assert.equal(stopped, "EGO_MCP_CANCELLED");
      assert.equal(result.error?.code, stopped, result.error?.message);
      return result;
    };
    const install = () =>
      installPlugin(base + "third", { allowThirdParty: true });
    await cancel(3, "third", install);
    assert.deepEqual(Object.keys(readLock().plugins), []);
    const setup = await run(async () => {
      await install();
      await installPlugin("stale");
    });
    assert.equal(setup.execution.status, "completed", setup.error?.message);
    third = bundle("third", "2.0.0");
    await cancel(5, "third", () => updatePlugin("third"));
    assert.equal(readLock().plugins.third.version, "1.0.0");

    published = index("first", "second");
    await cancel(6, "index", runPluginMaintenance);
    assert.ok(readLock().plugins.stale);
    const partial = await cancel(7, "second", runPluginMaintenance);
    assert.match(partial.error.message, /first installed/);
    assert.deepEqual(Object.keys(readLock().plugins), [
      "third",
      "stale",
      "first",
    ]);

    // A foreground change waiting on another process's lock can still stop.
    process.env.EGO_BROWSER_PLUGIN_INDEX = "0";
    const lock = pluginPaths().lock + ".lock";
    fs.mkdirSync(lock);
    const expired = await run(() => updatePlugin("third"), {
      deadline_ms: Date.now() + 400,
    });
    fs.rmdirSync(lock);
    assert.equal(expired.error?.code, "EGO_MCP_TIMEOUT");
    assert.equal(readLock().plugins.third.version, "1.0.0");
    assert.deepEqual(fs.readdirSync(join(pluginPaths().home, ".staging")), []);
    const updated = await run(() => updatePlugin("third"));
    assert.equal(updated.execution.status, "completed", updated.error?.message);
    assert.equal(readLock().plugins.third.version, "2.0.0");
  }));
