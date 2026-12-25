import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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
        if (!this.respond && request.method === "Target.getTargets") return;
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
    let downloadPath, restored = false;
    const downloadWait = downloads.preparePageDownload({
      async verifyOwner() { await new Promise(setImmediate); },
      async cdp(method, params, sessionId, timeoutMs) {
        if (params.downloadPath) downloadPath = params.downloadPath;
        const response = await runtime.browserCdp(method, params, sessionId, timeoutMs);
        if (params.behavior === "default") restored = true;
        return response;
      },
      subscribePageEvents() { return () => {}; },
    }, "target-download", { timeoutMs: 10_000 });
    void downloadWait.event.catch(() => {});
    await downloadWait.ready("session-download");
    if (!existsSync(downloadPath)) throw new Error("download directory was not created");
    const waiterMarker = join(downloadPath, "waiters", String(process.pid));
    if (!existsSync(waiterMarker)) throw new Error("download waiter marker was not created");
    await sdk.disposeEgoSdk();
    if (!restored) throw new Error("disposeEgoSdk did not await the download reset");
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
      async verifyOwner() {},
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

for (const mode of [
  "embedded exit",
  "direct exit",
  "restored",
  "refused",
  "thrown",
]) {
  test(`CLI flushes the download warning once when cleanup is unconfirmed (${mode})`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "ego-sdk-exit-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const modules = new URL("../dist/src/", import.meta.url);
    const entry = new URL("index.js", modules);
    const embedded = mode === "embedded exit";
    const forced = mode.endsWith("exit");
    const script = `
      ${embedded ? `await import(${JSON.stringify(entry.href)});` : ""}
      const { preparePageDownload } = await import(${JSON.stringify(new URL("driver/downloads.js", modules).href)});
      const { markHardStop } = await import(${JSON.stringify(new URL("output-sink.js", modules).href)});
      const downloadWait = preparePageDownload({
        async verifyOwner() {},
        async cdp(_method, { behavior }) {
          if (behavior !== "default") return;
          await new Promise(setImmediate);
          process.stderr.write("reset attempted\\n");
          if (${mode !== "restored"}) throw new Error("reset refused");
        },
        subscribePageEvents() { return () => {}; },
      }, "exit", { timeoutMs: 10000 });
      await downloadWait.ready("session");
      console.log("script output");
      if (${forced}) {
        markHardStop("user control", "EGO_TASK_SPACE_USER_IN_CONTROL");
        process.exit(0);
      }
      if (${mode === "thrown"}) throw new Error("original error");
    `;
    const result = spawnSync(
      process.execPath,
      embedded ? ["--input-type=module"] : [fileURLToPath(entry)],
      {
        input: script,
        encoding: "utf8",
        timeout: 5000,
        env: {
          ...process.env,
          EGO_BROWSER_STATE_DIR: root,
          EGO_BROWSER_PLUGIN_AUTO_UPDATE: "0",
        },
      },
    );
    assert.equal(result.status, mode === "thrown" ? 1 : 0, result.stderr);
    assert.equal(result.stdout, forced ? "" : "script output\n");
    assert.equal(result.stderr.includes("reset attempted"), !forced);
    if (mode === "thrown") assert.match(result.stderr, /original error/);
    assert.equal(
      result.stderr.match(/next download may go to the wrong folder/g)
        ?.length ?? 0,
      mode === "restored" ? 0 : 1,
    );
  });
}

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
