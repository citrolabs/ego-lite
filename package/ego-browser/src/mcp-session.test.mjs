import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each embedded SDK runs once in its own Node context. Run each case in a new
// context too, including its global console, native hooks and module caches.
function check(scenario, option) {
  const root = mkdtempSync(join(tmpdir(), "ego-mcp-session-"));
  try {
    const child = spawnSync(process.execPath, ["--input-type=module"], {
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
    });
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
  const opts = { version: 1, generation: "g_test" };
  const paths = {
    upload_dir: dir("upload"),
    download_dir: dir("download"),
    screenshot_dir: dir("screenshots"),
  };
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
    sendCDPMessage(payload) {
      const { id, method, params, sessionId } = JSON.parse(payload);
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
        result = { data: bytes.toString("base64") };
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
        file_limits: {
          max_artifacts: 128,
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
      return { out, err, error, ...result };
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
    const probe = await run("void __egoMcp.probe({version:1,generation})");
    assert.equal(init.phase, "init");
    assert.equal(probe.phase, "probe");
    assert.equal(init.browser_instance, probe.browser_instance);
    assert.deepEqual(probe.capabilities, [
      "session",
      "events",
      "reset",
      "egoRepl",
      "files",
      "screenshot_emit",
      "round_cancel",
      "round_deadline",
      "managed_file_limits",
      "task_open",
    ]);
    assert.equal(init.out + probe.out, "");
    await scenario(
      {
        assert,
        run,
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
    const early = await run(() => egoRepl.task());
    assert.equal(early.error.code, "EGO_MCP_CANCELLED");
    assert.equal(early.execution.status, "failed");
    assert.equal(early.task, null);
    assert.equal(calls.length, 0);
    const live = await run(() => egoRepl.task());
    assert.equal(live.task.state, "active");
    assert.equal(live.execution.status, "completed");
  }));

test("round cancellation aborts SDK waits, preserves the task and releases the next round", () =>
  check(async ({ assert, fs, join, run, control_dir, modules, input }) => {
    const { abortableSleep } = await import(modules + "plugin-hooks.js");
    const created = await run(() => egoRepl.task());
    const cancelled = await run(async () => {
      const task = await egoRepl.task();
      fs.writeFileSync(join(control_dir, "4.cancel"), "");
      await abortableSleep(5000);
      await task.page("p1").keyboard.press("Enter");
    });
    assert.equal(cancelled.error.code, "EGO_MCP_CANCELLED");
    assert.equal(cancelled.execution.status, "failed");
    assert.deepEqual(cancelled.task, created.task);
    assert.deepEqual(input, []);
    const done = await run(async () => {
      const task = await egoRepl.task();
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
      const created = await run(() => egoRepl.task());
      const interrupted = await run(async () => {
        const page = (await egoRepl.task()).page("p1");
        await page.evaluate("pendingEvaluation()");
      });
      if (reply) {
        assert.equal(acknowledged, true);
        assert.equal(interrupted.error.code, "EGO_MCP_CANCELLED");
        assert.deepEqual(interrupted.task, created.task);
        assert.equal(
          (await run(() => egoRepl.task())).execution.status,
          "completed",
        );
      } else {
        assert.equal(interrupted.error.code, "EGO_MCP_OUTCOME_UNKNOWN");
        assert.deepEqual(interrupted.artifacts, []);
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
        await run(() => egoRepl.task());
        const result = await run(async () => {
          const page = (await egoRepl.task()).page("p1");
          if (release === "keyUp") await page.keyboard.press("Enter");
          else await page.mouse.click(12, 12);
        });
        assert.equal(sent, 1);
        assert.equal(acknowledged, reply !== "missing");
        if (reply === "success") {
          assert.equal(result.error.code, "EGO_MCP_CANCELLED");
          assert.equal(
            (await run(() => egoRepl.task())).execution.status,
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
    await run(() => egoRepl.task());
    const interrupted = await run(async () => {
      const page = (await egoRepl.task()).page("p1");
      await assert.rejects(page.evaluate("silentEvaluation()"), /timed out/);
      fs.writeFileSync(join(control_dir, "4.cancel"), "");
      await abortableSleep(5000);
    });
    assert.equal(
      interrupted.error.code,
      "EGO_MCP_OUTCOME_UNKNOWN",
      interrupted.error.message,
    );
    assert.deepEqual(interrupted.artifacts, []);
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
      const result = await run(() => egoRepl.task(), { deadline_ms });
      assert.equal(result.execution.entered, false);
      assert.match(result.error.message, /deadline_ms/);
    }
    const expired = await run(() => egoRepl.task(), {
      deadline_ms: Date.now() - 1,
    });
    assert.equal(expired.error.code, "EGO_MCP_TIMEOUT");
    assert.equal(expired.execution.status, "failed");
    assert.equal(expired.task, null);
    assert.deepEqual(calls, []);
    assert.equal((await run(() => egoRepl.task())).task.state, "active");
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
      page = (await egoRepl.task()).page("p1");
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
      const page = (await egoRepl.task()).page("p1");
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
          await (await egoRepl.task()).page("p1").screenshot();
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
      assert.equal(result.out, "[ego-mcp-v1]\n");
      for (const key of ["pages", "artifacts", "notices"])
        assert.deepEqual(result[key], []);
      const later = await run(() => egoRepl.task());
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
      const page = (await egoRepl.task()).page("p1");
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
    assert.equal((await run(() => egoRepl.task())).task.state, "active");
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
    assert.equal(result.out, "[ego-mcp-v1]\n");
    assert.deepEqual(result.notices, []);
  }));

test("MCP handshake, lexical reuse, script errors and isolation of detached output", () =>
  check(async ({ assert, run, read, fs, join, control_dir }) => {
    const bad = await run("const invalid = ;");
    assert.equal(bad.error.code, "SyntaxError");
    assert.equal(bad.execution.entered, false);
    assert.equal(bad.run_id, null);
    assert.ok(!fs.existsSync(join(control_dir, "3.entered.json")));
    const a = await run(
      "const x=41; console.log(x); console.warn('look');cliLog('ok')",
    );
    assert.equal(a.out, "[ego-mcp-v1]\n41\nok\n");
    assert.equal(a.err, "[warn] look\n");
    assert.equal(a.task, null);
    assert.deepEqual(read("4.entered"), {
      version: 1,
      phase: "entered",
      round_id: 4,
      generation: "g_test",
      run_id: "r_4",
    });
    const b = await run(
      "console.info(x+1); throw new SyntaxError('during execution')",
    );
    assert.equal(b.out, "[ego-mcp-v1]\n42\n");
    assert.equal(b.execution.entered, true);
    assert.equal(b.execution.status, "failed");
    assert.equal(b.error.code, "SyntaxError");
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
    assert.equal(c.out, '[ego-mcp-v1]\n{"success":false}\n');
    for (let i = 0; i < 100; i++)
      assert.equal((await run("console.log(x+1)")).out, "[ego-mcp-v1]\n42\n");
    const wrong = await run(
      () => {
        throw new Error("must not run");
      },
      { generation: "other" },
    );
    assert.equal(wrong.execution.entered, false);
    assert.match(wrong.error.message, /cannot be verified/);
  }));

test("task.open uses a verified new tab once and returns a usable Page", () =>
  check(async ({ assert, run, calls, tabs }) => {
    tabs[0].url = "about:blank";
    const record = await run(async () => {
      const task = await egoRepl.task();
      await assert.rejects(task.open(" "), /URL/);
      await assert.rejects(task.open("https://a.test", {}), /URL/);
      const [one, two] = await Promise.all([
        task.open("https://a.test"),
        task.open("https://b.test"),
      ]);
      assert.equal(one.label, "p1");
      assert.equal(two.label, "p2");
      await one.info();
    });
    assert.equal(record.execution.status, "completed", record.error?.message);
    assert.deepEqual(
      record.pages.map((page) => page.openedBy),
      ["agent", "agent"],
    );
    assert.deepEqual(
      calls.filter(([method]) => method === "Page.navigate"),
      [
        ["Page.navigate", { url: "https://a.test" }, "s_A"],
        ["Page.navigate", { url: "https://b.test" }, "s_B"],
      ],
    );
  }));

test("the MCP quick start navigates a fresh Page once for a blocked extension only", () =>
  check(async ({ assert, run, calls, tabs, blockStartPage }) => {
    const url = "https://example.test";
    const open = async () => {
      const task = await egoRepl.task();
      const page = await task.open(url);
      console.log(page.label);
    };
    blockStartPage();
    const record = await run(open);
    assert.equal(record.execution.status, "completed", record.error?.message);
    assert.equal(record.out, "[ego-mcp-v1]\np2\n");
    assert.deepEqual(
      calls
        .filter(([method]) => method === "Target.attachToTarget")
        .map(([, params]) => params.targetId),
      ["A", "B"],
    );
    assert.deepEqual(
      tabs.map((t) => t.targetId),
      ["A", "B"],
    );
    assert.deepEqual(
      calls.filter(([method]) => method === "Page.navigate"),
      [["Page.navigate", { url }, "s_B"]],
    );
  }));

test("task.open does not retry denied attachments, failed navigations or a takeover", () => {
  for (const failure of ["denied", "navigate", "takeover", "changed"]) {
    check(
      async ({ assert, run, calls, tabs, blockStartPage, spaces }, failure) => {
        if (failure === "denied") blockStartPage("Not allowed");
        if (failure === "takeover") blockStartPage();
        const send = ego.sendCDPMessage.bind(ego);
        ego.sendCDPMessage = (payload) => {
          const { id, method, params, sessionId } = JSON.parse(payload);
          if (method === "Target.attachToTarget") {
            if (failure === "takeover")
              spaces.at(-1).ownership = "agentDelegatedToUser";
            if (failure === "changed") tabs[0].url = "https://user.test/";
          }
          if (method === "Page.navigate" && failure === "navigate") {
            calls.push([method, params, sessionId]);
            const error = {
              code: -32000,
              message:
                "ego-browser blocks CDP access to all extensions by default.",
            };
            return queueMicrotask(() =>
              ego.onCDPMessage(JSON.stringify({ id, error })),
            );
          }
          return send(payload);
        };
        const record = await run(async () =>
          (await egoRepl.task()).open("https://example.test"),
        );
        assert.equal(
          record.execution.status,
          failure === "takeover" ? "stopped" : "failed",
        );
        if (failure === "takeover")
          assert.equal(record.task.state, "user_control");
        if (failure === "denied")
          assert.equal(record.error.message, "Not allowed");
        if (failure === "changed")
          assert.match(record.error.message, /start page changed/);
        assert.equal(tabs.length, 1);
        assert.equal(
          calls.filter(([method]) => method === "Page.navigate").length,
          failure === "navigate" ? 1 : 0,
        );
      },
      failure,
    );
  }
});

test("task.open never navigates a business page, a recovered page, or a replacement blank tab", () => {
  for (const scenario of ["business", "later", "replaced", "restored"]) {
    check(async ({ assert, run, tabs, spaces, calls }, scenario) => {
      const options = {};
      if (scenario === "business") tabs[0].url = "https://user.test/";
      if (scenario === "later") await run(() => egoRepl.task());
      if (scenario === "restored") {
        const space = { id: 12, name: "Existing", profileId: "Default" };
        spaces.push({ ...space, ownership: "agent" });
        options.task = {
          ...space,
          browser_instance: "browser-host:" + process.ppid,
          state: "active",
        };
      }
      const result = await run(async () => {
        const task = await egoRepl.task();
        if (scenario === "replaced") tabs[0].targetId = "personal";
        await task.open("https://destination.test");
      }, options);
      assert.equal(result.execution.status, "completed", result.error?.message);
      if (scenario !== "later")
        assert.equal(result.pages[0].openedBy, "unknown");
      assert.deepEqual(
        calls.filter(([method]) => method === "Page.navigate"),
        [["Page.navigate", { url: "https://destination.test" }, "s_B"]],
      );
    }, scenario);
  }
});

test("an uncaught extension denial preserves the start page and offers safe recovery", () =>
  check(async ({ assert, run, calls, tabs, spaces, blockStartPage }) => {
    blockStartPage();
    const failed = await run(
      'const page = egoRepl.task().then(t => t.page("p1")); page.then(p => p.goto("https://example.test"))',
    );
    assert.equal(failed.execution.status, "failed");
    assert.equal(failed.task.state, "active");
    assert.match(
      failed.error.message,
      /extension page.*Leave it open.*do not retry/,
    );
    assert.match(
      failed.error.message,
      /fresh name[\s\S]*const sitePage = await \(await egoRepl\.task\(\)\)\.newPage\(\)[\s\S]*await sitePage\.goto/,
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
      const sitePage = await (await egoRepl.task()).newPage();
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
      const creating = egoRepl.task({
        name: "Unrelated",
        profileId: "Profile 2",
      });
      const same = egoRepl.task();
      await assert.rejects(egoRepl.task({ profileId: "Other" }), /different/);
      task = await creating;
      assert.equal(await same, task);
      assert.equal(await egoRepl.task({ name: "Unrelated" }), task);
      page = task.page("p1");
      assert.equal(Reflect.set(task, "id", 2), false);
      assert.equal(Reflect.set(page, "spaceId", 2), false);
      for (const fn of [
        listTaskSpaces,
        claimTaskSpace,
        createTaskSpace,
        useTaskSpace,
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
    assert.equal(first.out, "[ego-mcp-v1]\n12\n");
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
        task = await egoRepl.task();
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

test("a caught takeover discards business output, control probes wait without reclaiming", () =>
  check(async ({ assert, run, spaces, calls }) => {
    let task;
    await run(async () => {
      task = await egoRepl.task();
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
    assert.equal(stopped.out, "[ego-mcp-v1]\n");
    assert.doesNotMatch(stopped.err, /secret|hidden|takeOverTaskSpace/);
    assert.equal(stopped.error.code, "EGO_TASK_SPACE_USER_IN_CONTROL");
    const returned = await run(async () => {
      setTimeout(() => {
        spaces.at(-1).ownership = "agent";
      }, 10);
      await task.waitForControl({ timeout: 500, interval: 10 });
      console.log("ready");
    });
    assert.equal(
      returned.execution.status,
      "completed",
      returned.error?.message,
    );
    assert.equal(returned.task.state, "active");
    assert.deepEqual(returned.control, { kind: "returned" });
    assert.equal(returned.out, "[ego-mcp-v1]\nready\n");
    const ended = await run(() => task.finish({ keep: "all" }));
    assert.equal(ended.task.state, "finished");
    assert.equal(ended.control, undefined);
    assert.equal(ended.pages[0].label, "p1");
    assert.ok(!calls.some(([method]) => method === "close"));
  }));

test("only a successful explicit handoff completes, without releasing any output", () =>
  check(async ({ assert, run, spaces, tabs, calls }) => {
    let task;
    const handoff = await run(async () => {
      task = await egoRepl.task();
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
    assert.equal(handoff.out, "[ego-mcp-v1]\n");
    assert.equal(handoff.err, "");
    for (const key of ["artifacts", "pages", "notices"])
      assert.deepEqual(handoff[key], []);
    const before = calls.length;
    const blocked = await run(() => egoRepl.task());
    assert.equal(blocked.execution.status, "stopped");
    assert.deepEqual(blocked.control, { kind: "user_control" });
    assert.deepEqual(calls.slice(before), []);
    tabs.push({ targetId: "personal", title: "User", active: false });
    spaces.at(-1).ownership = "agent";
    const restored = await run(() => egoRepl.task());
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

test("a same-round wait does not publish output from the handoff interval", () =>
  check(async ({ assert, run, spaces, modules, join, paths, fs }) => {
    const { registerRoundFinalizer } = await import(modules + "output-sink.js");
    const { saveDownload } = await import(modules + "mcp-artifacts.js");
    const result = await run(async () => {
      const task = await egoRepl.task();
      process.stdout.write("before ");
      process.stderr.write("before ");
      await task.handOff();
      console.log("private");
      console.warn("private");
      process.stdout.write("private");
      process.stderr.write("private");
      registerRoundFinalizer(async () => ({ text: "private" }));
      const privateFile = join(paths.download_dir, "private.txt");
      await assert.rejects(saveDownload(privateFile, Buffer.from("secret")), {
        code: "EGO_TASK_SPACE_USER_IN_CONTROL",
      });
      assert.ok(!fs.existsSync(privateFile));
      spaces.at(-1).ownership = "agent";
      await task.waitForControl();
      process.stdout.write("after ");
      process.stderr.write("after");
      console.log("verified");
    });
    assert.deepEqual(result.control, { kind: "returned" });
    assert.equal(result.out, "[ego-mcp-v1]\nbefore after verified\n");
    assert.equal(result.err, "before after");
    assert.deepEqual(result.notices, []);
    assert.deepEqual(result.artifacts, []);
  }));

test("a return first seen by the round-end check drops raw unverified writes", () =>
  check(async ({ assert, run, spaces }) => {
    await run(async () => {
      const task = await egoRepl.task();
      await task.handOff();
    });
    const result = await run(() => {
      process.stdout.write("private");
      process.stderr.write("private");
      spaces.at(-1).ownership = "agent";
    });
    assert.deepEqual(result.control, { kind: "returned" });
    assert.equal(result.out, "[ego-mcp-v1]\n");
    assert.equal(result.err, "");
    const next = await run(() => process.stdout.write("normal"));
    assert.equal(next.out, "[ego-mcp-v1]\nnormal");
  }));

test("a later error cannot be hidden by an earlier handoff", () =>
  check(async ({ assert, run }) => {
    const result = await run(async () => {
      const task = await egoRepl.task();
      await task.handOff();
      throw new Error("private");
    });
    assert.equal(result.execution.status, "stopped");
    assert.deepEqual(result.control, { kind: "user_control" });
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }));

test("only native takeover and known prompt codes are reported, even when caught", () =>
  check(async ({ assert, run, spaces }) => {
    let task;
    await run(async () => {
      task = await egoRepl.task();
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
      assert.deepEqual((await run(() => egoRepl.task())).control, {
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
      task = await egoRepl.task();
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
      await assert.rejects(egoRepl.task());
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
  check(async ({ assert, run, spaces, notify, modules }) => {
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
      task = await egoRepl.task();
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
      const task = await egoRepl.task();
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
  check(async ({ assert, run, calls, notify, spaces, modules }) => {
    const { subscribePageEvents } = await import(
      modules + "browser-runtime.js"
    );
    let page;
    const handoff = await run(async () => {
      const task = await egoRepl.task();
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
    assert.equal(restored.control?.kind, "returned");
    assert.ok(
      !calls.some(([method]) => method === "Page.handleJavaScriptDialog"),
    );
  }));

test("a restored Page cannot drain network events from a user's handoff", () =>
  check(async ({ assert, run, spaces, notify, modules }) => {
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
      task = await egoRepl.task();
      page = task.page("p1");
      await page.info();
      request("before");
      await task.handOff();
      request("during");
    });
    assert.equal(handoff.task.state, "user_control");
    request("user-login");
    spaces.at(-1).ownership = "agent";
    const restored = await run(async () => {
      request("before-verification");
      await task.waitForControl();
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
    await run(() => egoRepl.task());
    spaces.pop();
    const stopped = await run(() => console.log("hidden"));
    assert.equal(stopped.task.state, "invalid");
    assert.equal(stopped.execution.status, "stopped");
    assert.equal(stopped.out, "[ego-mcp-v1]\n");
  }));

test("failed creation verification retains the id and refuses a second opening", () =>
  check(async ({ assert, run, calls }) => {
    ego.listTaskSpaces = () => ({ error: "cannot confirm" });
    const result = await run(async () => {
      try {
        await egoRepl.task();
      } catch {}
      try {
        await egoRepl.task();
      } catch {}
    });
    assert.equal(result.task.id, 12);
    assert.equal(result.task.state, "pending");
    assert.equal(result.error.code, "EGO_MCP_OUTCOME_UNKNOWN");
    assert.equal(calls.filter(([name]) => name === "create").length, 1);
  }));

test("screenshots preserve distinct bytes and order, managed save-only and fetch register once", () =>
  check(async ({ assert, run, paths, join, fs, createHash }) => {
    const file = join(paths.download_dir, "report.png");
    const record = await run(async () => {
      const task = await egoRepl.task();
      const page = task.page("p1");
      assert.equal(egoRepl.downloadDir, paths.download_dir);
      assert.equal(egoRepl.uploadDir, paths.upload_dir);
      await assert.rejects(page.screenshot({ emit: 1 }), /boolean/);
      assert.equal(await page.screenshot({ path: file }), file);
      await page.screenshot({ path: file, emit: false });
      await page.screenshot({ emit: false });
      await page.screenshot({
        path: join(paths.upload_dir, "external.png"),
        emit: false,
      });
      await page.fetch("https://example.test/a", {
        saveAs: join(paths.download_dir, "reply.txt"),
      });
    });
    assert.equal(record.execution.status, "completed", record.error?.message);
    const [one, two, three, download] = record.artifacts;
    assert.equal(record.artifacts.length, 4);
    assert.deepEqual(
      [one, two, three].map((a) => a.sequence),
      [1, 2, 3],
    );
    assert.deepEqual(
      [one, two, three].map((a) => a.emit),
      [true, false, false],
    );
    assert.deepEqual(
      [one, two, three].map((a) => a.width),
      [1, 2, 3],
    );
    assert.equal(two.display_name, "report.png");
    assert.notEqual(one.name, two.name);
    assert.notEqual(one.sha256, two.sha256);
    assert.equal(one.page, "p1");
    assert.equal(download.kind, "download");
    assert.equal(download.name, "reply.txt");
    for (const a of record.artifacts) {
      const path = join(
        a.kind === "screenshot" ? paths.screenshot_dir : paths.download_dir,
        a.name,
      );
      const bytes = fs.readFileSync(path);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), a.sha256);
      assert.equal(bytes.length, a.size_bytes);
    }
    assert.deepEqual((await run(() => {})).artifacts, []);
  }));

test("a rejected managed file name cannot suppress an earlier screenshot", () =>
  check(async ({ assert, run, paths, join, fs }) => {
    const result = await run(async () => {
      const page = (await egoRepl.task()).page("p1");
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
    assert.equal(result.artifacts.length, 1);
    assert.equal(result.artifacts[0].kind, "screenshot");
    assert.deepEqual(fs.readdirSync(paths.screenshot_dir), [
      result.artifacts[0].name,
    ]);
  }));

test("managed saves reserve both screenshot copies, count overwrites once and serialize parallel writers", () =>
  check(async ({ assert, run, paths, join, fs, modules }) => {
    const { saveDownload } = await import(modules + "mcp-artifacts.js");
    const file = join(paths.download_dir, "reply.txt");
    const source = join(paths.upload_dir, "input.txt");
    fs.writeFileSync(source, "copy");
    const result = await run(
      async () => {
        const page = (await egoRepl.task()).page("p1");
        await page.fetch("https://example.test/a", { saveAs: file });
        await saveDownload(file, source);
        await assert.rejects(
          page.screenshot({ path: join(paths.download_dir, "extra.png") }),
          { code: "DEVICE_FILE_QUOTA_EXCEEDED" },
        );
        await assert.rejects(saveDownload(file, Buffer.alloc(33)), {
          code: "FILE_TOO_LARGE",
        });
        await assert.rejects(saveDownload(file, Buffer.alloc(29)), {
          code: "DEVICE_FILE_QUOTA_EXCEEDED",
        });
        const outcomes = await Promise.allSettled([
          page.screenshot(),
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
          max_file_bytes: 32,
          max_space_bytes: 32,
          max_space_files: 3,
          used_bytes: 4,
          used_files: 1,
        },
      },
    );
    assert.equal(result.execution.status, "completed", result.error?.message);
    assert.equal(result.artifacts.length, 3);
    assert.deepEqual(fs.readdirSync(paths.download_dir), ["reply.txt"]);
    assert.equal(fs.readFileSync(file, "utf8"), "copy");
    assert.equal(fs.readdirSync(paths.screenshot_dir).length, 1);
  }));

test("520 capture attempts respect the per-round and actual device count before writing", () =>
  check(async ({ assert, run, paths, fs, modules }) => {
    const { reserveScreenshot } = await import(modules + "mcp-artifacts.js");
    const save = () =>
      reserveScreenshot("p1", undefined, false).record(Buffer.from("x"));
    for (let round = 0; round < 5; round++) {
      const used = fs.readdirSync(paths.screenshot_dir).length;
      const result = await run(
        async () => {
          // Four full batches, one extra same-round attempt and seven after the device filled.
          const attempts = Array.from({ length: round < 4 ? 128 : 7 }, () =>
            Promise.resolve().then(save),
          );
          const outcomes = await Promise.allSettled(attempts);
          if (round < 4) {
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
          },
        },
      );
      assert.equal(result.execution.status, "completed", result.error?.message);
      assert.equal(result.artifacts.length, round < 4 ? 128 : 0);
    }
    assert.equal(fs.readdirSync(paths.screenshot_dir).length, 512);
  }));

test("a failed round releases held keys and mouse buttons before new input", () =>
  check(async ({ assert, run, input }) => {
    let page;
    const result = await run(async () => {
      page = (await egoRepl.task()).page("p1");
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
        page ??= (await egoRepl.task()).page("p1");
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
      task = await egoRepl.task();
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
  check(async ({ assert, run, input, fs, join, tabs }) => {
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
    const result = await run(async () => {
      const page = (await egoRepl.task()).page("p1");
      assert.equal(Object.isFrozen(page), true);
      assert.equal(Reflect.set(page, "keyboard", {}), false);
      assert.equal(await page.runPlugin("controls/press"), true);
      await assert.rejects(globalThis.lateInput(), { code: "PLUGIN_BROKEN" });
    });
    assert.equal(result.execution.status, "completed", result.error?.message);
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
      const task = await egoRepl.task();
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
      const task = await egoRepl.task();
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
      page = (await egoRepl.task()).page("p1");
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
      await download.saveAs(file);
      assert.equal(markers().length, 1);
      assert.deepEqual(calls, ["allowAndName", "allowAndName"]);
      await two.dispose();
      assert.equal(calls.at(-1), "default");
    });
    assert.equal(report.execution.status, "completed", report.error?.message);
    assert.equal(report.artifacts.length, 1);
    assert.equal(report.artifacts[0].name, "report.pdf");
    assert.equal(report.artifacts[0].size_bytes, 3);
    assert.equal(markers().length, 0);
    assert.ok(!fs.existsSync(source));
    assert.equal(fs.readFileSync(file, "utf8"), "PDF");
  }));

test("different Profiles restore download behavior independently across Runtimes", () =>
  check(async ({ assert, run, modules }) => {
    const same = await import(modules + "driver/downloads.js");
    const other = await import(modules + "driver/downloads.js?another-profile");
    const resets = [];
    const waiter = (driver, id, context) =>
      driver.preparePageDownload(
        {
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
      page = (await egoRepl.task()).page("p1");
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
      await egoRepl.task();
      console.log("private");
      await (await egoRepl.task()).page("p1").screenshot();
      onAmbientCleanup(() => {
        throw new Error("unconfirmed");
      });
      markHardStop("The user took control", "EGO_TASK_SPACE_USER_IN_CONTROL");
    });
    assert.equal(record.execution.status, "stopped");
    assert.equal(record.error.code, "EGO_MCP_OUTCOME_UNKNOWN");
    assert.equal(record.out, "[ego-mcp-v1]\n");
    assert.deepEqual(record.artifacts, []);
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
    assert.equal(first.out, "[ego-mcp-v1]\n");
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
    assert.equal(first.out, "[ego-mcp-v1]\n");
    assert.deepEqual(first.notices, ["hint"]);
    assert.deepEqual((await run(() => {})).notices, []);
  }));

test("a returned task protects pages the user opened during external control", () =>
  check(async ({ assert, run, tabs, spaces }) => {
    let task;
    await run(async () => {
      task = await egoRepl.task();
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
      const task = await egoRepl.task();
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
      task = await egoRepl.task();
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

test("finish checks for late tabs before closing the window", () =>
  check(async ({ assert, run, tabs, calls }) => {
    const list = ego.listTabs;
    const result = await run(async () => {
      const task = await egoRepl.task();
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

test("an inconclusive finish cannot be repeated even if the script catches errors", () =>
  check(async ({ assert, run, calls }) => {
    ego.closeTaskSpace = () => {
      calls.push(["close"]);
      throw new Error("disconnected");
    };
    const record = await run(async () => {
      const task = await egoRepl.task();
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
        task = await egoRepl.task();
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
        assert.equal(typeof globalThis.egoRepl,"undefined");
        console.log("manual",id);
        await Promise.all(process.listeners("ego:script-end").map(fn=>fn({id})));
      }
      process.stdout.write("before exit\\n");
    `,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "before exit\nmanual 1\nmanual 2\n");
});

for (const mode of ["copy", "screenshot", "io-error", "timeout"]) {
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
        const method = mode === "copy" ? "copyFile" : "writeFile";
        const original = fs.promises[method];
        const started = Promise.withResolvers();
        const cleaning = Promise.withResolvers();
        const release = Promise.withResolvers();
        let attempts = 0;
        fs.promises[method] = async (...args) => {
          const target = args[method === "copyFile" ? 1 : 0];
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
              if (mode === "screenshot") {
                const page = (await egoRepl.task()).page("p1");
                void page.screenshot({ path: file });
                await started.promise;
              } else if (mode === "copy") {
                await Promise.all([
                  saveDownload(file, source),
                  started.promise.then(() => {
                    throw new Error("sibling failed");
                  }),
                ]);
              } else {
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
          assert.deepEqual(result.artifacts, []);
          if (mode === "timeout") {
            assert.equal(result.error.code, "EGO_MCP_OUTCOME_UNKNOWN");
            assert.equal(result.out, "[ego-mcp-v1]\n");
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
        const next = await run(() => saveDownload(file, Buffer.from("new")));
        assert.equal(next.execution.status, "completed", next.error?.message);
        assert.equal(fs.readFileSync(file, "utf8"), "new");
        assert.equal(next.artifacts.length, 1);
      },
      mode,
    ));
}
