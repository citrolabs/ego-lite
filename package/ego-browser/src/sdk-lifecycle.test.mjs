import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a session delivers each script's output before the next script starts", () => {
  const script = `
    import "./index.js";
    import { markHardStop, registerRoundFinalizer } from "./output-sink.js";
    import { touchRoundSpace } from "./round-status.js";

    // Like ego-browser nodejs --session, await the end listeners before
    // collecting the streams and reusing the same JavaScript environment.
    const delimiter = process.stdout.write.bind(process.stdout, "|");
    let id = 0;
    async function run(body, thrown = false) {
      process.emit("ego:script-start", { id: ++id });
      await body();
      await Promise.all(process.listeners("ego:script-end").map(
        (listener) => listener({ id, thrown }),
      ));
      // Native code prints the final value only after the end listeners.
      if (!thrown) {
        await new Promise(done => process.stdout.write("implicit value", done));
      }
      delimiter();
      process.stderr.write("|");
    }

    let x, release, late;
    const log = console.log;
    await run(() => {
      x = 41;
      console.log(x);
      console.warn("first");
      touchRoundSpace(7, "demo", async () => ({ state: "ready", pages: [] }));
    });
    await run(() => console.log(++x));
    await run(() => {});
    await run(() => process.stdout.write("explicit"));
    await run(() => {
      cliLog("partial");
      registerRoundFinalizer(async () => ({ text: "skip on throw" }));
    }, true);
    await run(() => {
      console.log("private");
      markHardStop("paused");
      console.error("private");
    });
    await run(() => {
      console.info(x);
      late = new Promise(resolve => { release = resolve }).then(() => {
        log("late");
        cliLog("late");
        console.warn("late");
        registerRoundFinalizer(async () => ({ text: "late hint" }));
        markHardStop("late stop");
      });
    });
    await run(async () => {
      release();
      await late;
      log("current");
    });
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", script],
    { cwd: new URL("../dist/src/", import.meta.url), encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const stderr = result.stderr.split("|");
  assert.deepEqual(
    result.stdout.split("|").map((out, i) => [out, stderr[i]]),
    [
      ['41\n[7 "demo" ready]\n', "[warn] first\n"],
      ["42\n", ""],
      ["", ""],
      ["explicit", ""],
      ["partial\n", ""],
      ["", "paused\n"],
      ["42\n", ""],
      ["current\n", ""],
      ["", ""], // No replay on exit.
    ],
  );
});

test("saved native bindings stay blocked until a fresh turn calls them", () => {
  const script = `
    globalThis.ego = {
      listTaskSpaces: () => ({ taskSpaces: [] }),
      listProfiles: async () => ({ error: "manual_takeover", error_code: "EGO_TASK_SPACE_USER_IN_CONTROL" }),
    };
    await import("./index.js");
    const end = process.listeners("ego:script-end")[0];
    process.emit("ego:script-start", { id: 1 });
    const saved = ego.listTaskSpaces.bind(ego);
    console.log("private");
    try { await profiles(); } catch {}
    let blocked = false;
    try { saved(); } catch { blocked = true; }
    await end({ id: 1, thrown: true });
    process.stderr.write("private stack");
    process.emit("ego:script-start", { id: 2 });
    console.log(blocked, saved().taskSpaces.length);
    await end({ id: 2, thrown: false });
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", script],
    { cwd: new URL("../dist/src/", import.meta.url), encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "true 0\n");
  assert.equal(result.stderr, "[ego-browser:stopped] USER_CONTROL\n");
});

test("disposeEgoSdk releases native callbacks and rejects pending CDP work", () => {
  const sdkUrl = new URL("../dist/src/index.js", import.meta.url).href;
  const runtimeUrl = new URL("../dist/src/browser-runtime.js", import.meta.url)
    .href;
  const downloadsUrl = new URL(
    "../dist/src/driver/downloads.js",
    import.meta.url,
  ).href;
  const script = `
    const { existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    globalThis.ego = {
      respond: true,
      sendCDPMessage(payload) {
        const request = JSON.parse(payload);
        if (!this.respond) return;
        queueMicrotask(() => this.onCDPMessage(JSON.stringify({
          id: request.id,
          result: { targetInfos: [] },
        })));
      },
    };
    const sdk = await import(${JSON.stringify(sdkUrl)});
    const runtime = await import(${JSON.stringify(runtimeUrl)});
    const downloads = await import(${JSON.stringify(downloadsUrl)});
    await runtime.browserCdp("Target.getTargets", {}, undefined, 1_000);
    if (typeof ego.onCDPMessage !== "function") {
      throw new Error("CDP callbacks were not installed");
    }
    ego.respond = false;
    const pending = runtime.browserCdp("Target.getTargets", {}, undefined, 10_000);
    let downloadPath;
    const downloadWait = downloads.preparePageDownload({
      async cdp(method, params) {
        if (params.downloadPath) downloadPath = params.downloadPath;
        return {};
      },
      subscribePageEvents() { return () => {}; },
    }, "target-download", { timeoutMs: 10_000 });
    void downloadWait.event.catch(() => {});
    await downloadWait.ready("session-download");
    if (!existsSync(downloadPath)) throw new Error("download directory was not created");
    const waiterMarker = join(downloadPath, "waiters", String(process.pid));
    if (!existsSync(waiterMarker)) throw new Error("download waiter marker was not created");
    await sdk.disposeEgoSdk();
    if (ego.onCDPMessage !== undefined || ego.onSendCDPMessageError !== undefined) {
      throw new Error("disposeEgoSdk left native callbacks installed");
    }
    if (existsSync(waiterMarker)) {
      throw new Error("disposeEgoSdk left its download waiter marker behind");
    }
    await pending.then(
      () => { throw new Error("pending CDP work unexpectedly resolved"); },
      (error) => {
        if (!/disposed/.test(error.message)) throw error;
      },
    );
    process.stderr.write("sdk lifecycle ok");
  `;
  const stateDir = mkdtempSync(join(tmpdir(), "ego-sdk-lifecycle-state-"));
  try {
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      {
        encoding: "utf8",
        env: { ...process.env, EGO_BROWSER_STATE_DIR: stateDir },
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /sdk lifecycle ok/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("the embedded SDK explains that browser globals belong inside Page.evaluate", () => {
  const sdkUrl = new URL("../dist/src/index.js", import.meta.url).href;
  const script = `
    globalThis.ego = {};
    await import(${JSON.stringify(sdkUrl)});
    const checks = [
      ["document", () => document.body],
      ["location", () => location.href],
      ["scrollY", () => scrollY],
    ];
    for (const [name, read] of checks) {
      try {
        read();
        throw new Error(name + " guard did not run");
      } catch (error) {
        if (!error.message.includes(name + " is not defined")) throw error;
        if (!/heredoc runs in Node\.js, not in the Page/i.test(error.message)) throw error;
        if (!/page\\.evaluate\\(\\)/i.test(error.message)) throw error;
      }
    }
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", script],
    { encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr);
});

test("the embedded SDK removes owned download files when the process exits without disposeEgoSdk", () => {
  const sdkUrl = new URL("../dist/src/index.js", import.meta.url).href;
  const downloadsUrl = new URL(
    "../dist/src/driver/downloads.js",
    import.meta.url,
  ).href;
  const stateDir = mkdtempSync(join(tmpdir(), "ego-sdk-download-state-"));
  const outputDir = mkdtempSync(join(tmpdir(), "ego-sdk-download-output-"));
  const outputPath = join(outputDir, "saved.txt");
  // The host runs the heredoc in a short-lived process and never calls
  // disposeEgoSdk(); the script simply finishes after saveAs().
  const script = `
    const { writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    globalThis.ego = { sendCDPMessage() {} };
    await import(${JSON.stringify(sdkUrl)});
    const downloads = await import(${JSON.stringify(downloadsUrl)});
    let listener;
    const interception = downloads.preparePageDownload({
      async cdp() { return {}; },
      subscribePageEvents(_targetId, next) {
        listener = next;
        return () => {};
      },
    }, "target-exit", { timeoutMs: 1_000 });
    await interception.ready("session-exit");
    listener({
      method: "Page.downloadWillBegin",
      params: { guid: "guid-exit", url: "http://127.0.0.1/a.txt", suggestedFilename: "a.txt" },
    });
    const download = await interception.event;
    writeFileSync(join(downloads.downloadDirectory(), "guid-exit"), "contents");
    listener({
      method: "Page.downloadProgress",
      params: { guid: "guid-exit", state: "completed" },
    });
    await download.saveAs(${JSON.stringify(outputPath)});
    process.stderr.write(await download.path());
  `;
  try {
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      {
        encoding: "utf8",
        env: { ...process.env, EGO_BROWSER_STATE_DIR: stateDir },
      },
    );

    assert.equal(result.status, 0, result.stderr);
    const temporaryPath = result.stderr.trim();
    assert.equal(temporaryPath, join(stateDir, "downloads", "guid-exit"));
    assert.equal(
      existsSync(temporaryPath),
      false,
      "the round-local download copy must not outlive the process",
    );
    assert.equal(readFileSync(outputPath, "utf8"), "contents");
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(outputDir, { recursive: true, force: true });
  }
});

test("the embedded SDK provides require() alongside top-level await", () => {
  const sdkUrl = new URL("../dist/src/index.js", import.meta.url).href;
  const script = `
    globalThis.ego = {};
    await import(${JSON.stringify(sdkUrl)});
    const fs = require("node:fs");
    const path = require("path");
    await Promise.resolve();
    if (typeof fs.readFileSync !== "function" || typeof path.join !== "function") {
      throw new Error("require() did not load built-in modules");
    }
    process.stderr.write("require ok");
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", script],
    { encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /require ok/);
});

test("installEgoSdk installs require() without overwriting a host-provided require", async () => {
  const { installEgoSdk } = await import("../dist/src/index.js");
  const targetWithoutRequire = {};
  installEgoSdk(targetWithoutRequire, { cliLog: () => {} });
  assert.equal(typeof targetWithoutRequire.require, "function");
  assert.equal(
    typeof targetWithoutRequire.require("node:fs").readFileSync,
    "function",
  );

  const hostRequire = () => "from-host";
  const targetWithRequire = { require: hostRequire };
  installEgoSdk(targetWithRequire, { cliLog: () => {} });
  assert.equal(targetWithRequire.require, hostRequire);
});

test("standalone runMain supports require() alongside top-level await", async () => {
  const { runMain } = await import("../dist/src/run.js");
  let output = "";
  let errorOutput = "";
  await runMain({
    argv: [],
    stdinText:
      'const fs = require("fs"); await Promise.resolve(); console.log(typeof fs.readFileSync);',
    stdout: {
      write(chunk) {
        output += chunk;
      },
    },
    stderr: {
      write(chunk) {
        errorOutput += chunk;
      },
    },
  });
  assert.equal(errorOutput, "");
  assert.match(output, /^function\b/m);
});
