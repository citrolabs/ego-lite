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
    { targetId: "A", title: "Home", url: "https://example.test", active: true },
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

test("the MCP quick start navigates a fresh Page once for a blocked extension only", () =>
  check(async ({ assert, run, calls, tabs, blockStartPage }) => {
    const url = "https://example.test";
    const open = async () => {
      const task = await egoRepl.task();
      let page = task.page("p1");
      try {
        await page.goto(url);
      } catch (err) {
        if (!err?.extensionPageBlocked) throw err;
        assert.equal(err.method, "Target.attachToTarget");
        assert.equal(err.code, -32000);
        page = await task.newPage();
        await page.goto(url);
      }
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
    blockStartPage("Not allowed");
    const other = await run(open);
    assert.equal(other.execution.status, "failed");
    assert.equal(other.error.message, "Not allowed");
    assert.deepEqual(
      tabs.map((t) => t.targetId),
      ["A", "B"],
    );
    assert.deepEqual(
      calls.filter(([method]) => method === "Page.navigate"),
      [["Page.navigate", { url }, "s_B"]],
    );
  }));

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
  check(async ({ assert, run, spaces, modules, join, paths }) => {
    const { registerRoundFinalizer } = await import(modules + "output-sink.js");
    const { recordDownload } = await import(modules + "mcp-artifacts.js");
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
      await recordDownload(
        join(paths.download_dir, "private.txt"),
        Buffer.from("secret"),
      );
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
      assert.doesNotMatch(pending, /during|user-login|before-verification/);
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
  check(async ({ assert, run, input, fs, join }) => {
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
    assert.equal(record.pages[2].openedBy, "agent");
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
