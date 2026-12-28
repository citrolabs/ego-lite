import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { browserCdp, prepareFileChooser } from "../dist/src/browser-runtime.js";
import { preparePageDownload } from "../dist/src/driver/downloads.js";
import { invokeEgo } from "../dist/src/ego-errors.js";
import {
  createTaskSpace,
  listTaskSpaces,
  newTaskSpace,
  takeOverTaskSpace,
  useTaskSpace,
} from "../dist/src/helpers.js";
import { NativeOperationGate, withSpace } from "../dist/src/native-gate.js";
import { createTaskSpaceHandle } from "../dist/src/page-model.js";
import { abortableSleep, abortableWait } from "../dist/src/plugin-hooks.js";
import { sessionTurn, stopTurn } from "../dist/src/session-turn.js";
import {
  createRoundConsole,
  installLifecycleFlush,
  reserveScreenshot,
} from "../dist/src/output-sink.js";
import {
  recordRoundSpaceStatus,
  touchRoundSpace,
} from "../dist/src/round-status.js";

const dir = mkdtempSync(join(tmpdir(), "ego-turn-"));
const previous = process.env.EGO_BROWSER_STATE_DIR;
process.env.EGO_BROWSER_STATE_DIR = dir;
test.after(() => {
  if (previous === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
  else process.env.EGO_BROWSER_STATE_DIR = previous;
  rmSync(dir, { recursive: true, force: true });
});

const host = new EventEmitter();
let stdout = "";
let stderr = "";
globalThis.__egoEvaluateProgram = (_, source) => {
  host.emit("ego:script-start", { id: ++id });
  return source;
};
installLifecycleFlush({ write: (chunk) => (stdout += chunk) }, host, {
  write: (chunk) => (stderr += chunk),
});
const end = AsyncResource.bind(host.listeners("ego:script-end")[0]);
const log = createRoundConsole();
const control = { error_code: "EGO_TASK_SPACE_USER_IN_CONTROL" };
const marker = "[ego-browser:stopped] USER_CONTROL\n";
const nonce = "e".repeat(32);
const inactive = { error_code: "EGO_TASK_SPACE_INACTIVE" };
const ended = `EGO1 ${nonce} [{"type":"task_ended","spaceId":0}]\n`;
const delegated = `{"type":"handoff","spaceId":7,"browserPid":${process.ppid}}`;
const takeover = `EGO1 ${nonce} [{"type":"user_control","spaceId":0,"browserPid":${process.ppid}}]\n`;
let id = 0;
function start(mcpRequestId, ms) {
  stdout = stderr = "";
  const budget = ms === undefined ? "" : ` ${ms}`;
  const header = mcpRequestId
    ? `#!ego-js-repl-v1 ${mcpRequestId}${budget}\n`
    : "";
  const code = "var x = 41";
  assert.equal(globalThis.__egoEvaluateProgram("test.js", header + code), code);
}

const timeout = { error_code: "EGO_TURN_TIMEOUT" };
const timedOut = `EGO1 ${nonce} [{"type":"turn_timeout"}]\n`;

test("a deadline cancels waits but only script-end acknowledges the timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  globalThis.ego = {
    sendCDPMessage: () => calls.push("send"),
    listTaskSpaces: () => {
      calls.push("list");
      return { taskSpaces: [] };
    },
  };
  start(nonce, 30000);
  log.log("private");
  reserveScreenshot(0, "p1")("private");
  const next = Promise.withResolvers();
  const late = next.promise.then(async () => {
    log.log("late");
    await listTaskSpaces();
  });
  const sleep = abortableSleep(60000);
  const cdp = browserCdp("Browser.getVersion", {}, undefined, 60000);
  t.mock.timers.tick(29999);
  assert.equal(sessionTurn.getStore().signal.aborted, false);
  t.mock.timers.tick(1);
  await Promise.all([
    assert.rejects(sleep, timeout),
    assert.rejects(cdp, timeout),
  ]);
  await assert.rejects(listTaskSpaces(), timeout);
  assert.deepEqual([stdout, stderr], ["", ""]);
  await end({ id, thrown: false });
  assert.deepEqual([stdout, stderr], [timedOut, ""]);
  start(nonce, 30000);
  next.resolve();
  await assert.rejects(late, timeout);
  await listTaskSpaces();
  log.log("ok");
  await end({ id, thrown: false });
  t.mock.timers.tick(30000);
  assert.equal(sessionTurn.getStore().deadline, undefined);
  assert.match(
    sessionTurn.getStore().signal.reason.message,
    /round has ended/i,
  );
  assert.deepEqual(calls, ["send", "list"]);
  assert.deepEqual([stdout, stderr], ["ok\n", ""]);
});

test("check the deadline even when synchronous JS has starved the timer", async () => {
  for (const action of [true, false]) {
    start(nonce, 5000);
    sessionTurn.getStore().deadline.at = 0;
    if (action)
      await assert.rejects(
        invokeEgo("profiles", () => assert.fail("too late")),
        timeout,
      );
    await end({ id, thrown: action });
    assert.deepEqual([stdout, stderr], [timedOut, ""]);
  }
});

test("the original control or task end reason survives a later deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  start(nonce, 1000);
  stopTurn();
  t.mock.timers.tick(1000);
  await end({ id, thrown: true });
  assert.deepEqual(
    [stdout, stderr],
    [`EGO1 ${nonce} [{"type":"user_control"}]\n`, ""],
  );
  start(nonce, 1000);
  touchRoundSpace(0, "A", undefined, "agent");
  await assert.rejects(
    invokeEgo("task.listTabs", () => ({ ...inactive, error: "inactive" }), 0),
    inactive,
  );
  t.mock.timers.tick(1000);
  await end({ id, thrown: false });
  assert.deepEqual([stdout, stderr], [ended, ""]);
});

test("only a soft timeout can unwind the SDK's own chooser interception", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const takeover of [false, true]) {
    const toggles = [];
    const sessionId = "test-chooser-" + takeover;
    globalThis.ego = {
      sendCDPMessage(data) {
        const { id, method, params } = JSON.parse(data);
        if (method === "Page.setInterceptFileChooserDialog")
          toggles.push(params.enabled);
        const result = method === "Target.attachToTarget" ? { sessionId } : {};
        queueMicrotask(() =>
          globalThis.ego.onCDPMessage(JSON.stringify({ id, result })),
        );
      },
    };
    start(nonce, 1000);
    await browserCdp("Target.attachToTarget", {
      targetId: sessionId,
      flatten: true,
    });
    const waiter = prepareFileChooser(sessionId, {
      timeoutMs: 60000,
      cancel: false,
    });
    await waiter.ready;
    if (takeover) stopTurn();
    t.mock.timers.tick(1000);
    await waiter.dispose(new Error("cancelled"));
    await assert.rejects(
      browserCdp(
        "Page.setInterceptFileChooserDialog",
        { enabled: false },
        sessionId,
      ),
      takeover ? control : timeout,
    );
    assert.deepEqual(toggles, takeover ? [true] : [true, false]);
    await end({ id, thrown: true });
  }
});

test("only SDK download cleanup may restore settings after script settlement", async () => {
  for (const thrown of [false, true]) {
    const calls = [];
    globalThis.ego = {
      sendCDPMessage(data) {
        const { id, params } = JSON.parse(data);
        calls.push(params.behavior);
        queueMicrotask(() =>
          ego.onCDPMessage(JSON.stringify({ id, result: {} })),
        );
      },
    };
    start(nonce, 30000);
    const waiter = preparePageDownload(
      { cdp: browserCdp, subscribePageEvents: () => () => {} },
      "target",
      { timeoutMs: 30000 },
    );
    await waiter.ready("download");
    const pending = abortableWait(waiter.event).catch((e) => waiter.dispose(e));
    await end({ id, thrown });
    await pending;
    await assert.rejects(
      browserCdp(
        "Page.setDownloadBehavior",
        { behavior: "default" },
        "download",
      ),
      /round has ended/i,
    );
    assert.deepEqual(calls, ["allowAndName", "default"]);
  }
});

test("an ordinary thrown value has an SDK frame even with no screenshots", async () => {
  start(nonce, 1000);
  await end({ id, thrown: true });
  assert.deepEqual([stdout, stderr], [`EGO1 ${nonce} []\n`, ""]);
  start();
  assert.equal(sessionTurn.getStore().deadline, undefined);
  await end({ id, thrown: true });
  assert.deepEqual([stdout, stderr], ["", ""]);
});

test("settling an MCP script closes detached work but allows SDK refresh and later reuse", async () => {
  for (const thrown of [false, true]) {
    const calls = [];
    const resume = Promise.withResolvers();
    const refresh = Promise.withResolvers();
    const saved = () => invokeEgo("listTabs", () => calls.push("saved"));
    start(nonce, 30000);
    log.log("before");
    touchRoundSpace(1, "A", async () => {
      await refresh.promise;
      await invokeEgo("listTabs", () => calls.push("refresh"));
      return { state: "ready", pages: [] };
    });
    const during = resume.promise.then(saved);
    const late = AsyncResource.bind(async () => {
      log.log("late");
      touchRoundSpace(1, "A");
      await saved();
    });
    const finishing = end({ id, thrown });
    resume.resolve();
    await assert.rejects(during, /round has ended/i);
    refresh.resolve();
    await finishing;
    assert.equal(
      stdout,
      (thrown ? `EGO1 ${nonce} []\n` : "") + 'before\n[1 "A" ready]\n',
    );
    start(nonce);
    await assert.rejects(late(), /round has ended/i);
    await saved();
    log.log("next");
    await end({ id, thrown: false });
    assert.deepEqual([stdout, stderr], ["next\n", ""]);
    assert.deepEqual(calls, ["refresh", "saved"]);
  }
});

test("the native reporter receives current errors but not unhandled failures from a settled script", () => {
  const sdk = new URL("../dist/src/index.js", import.meta.url).href;
  const script = `
    let id = 0;
    const report = error => process.stderr.write(error.message + "\\n");
    globalThis.__egoEvaluateProgram = () => {
      if (!id) process.on("uncaughtException", report).on("unhandledRejection", report);
      process.emit("ego:script-start", { id: ++id });
    };
    await import(${JSON.stringify(sdk)});
    const start = () => __egoEvaluateProgram("test.js", "#!ego-js-repl-v1 ${nonce}\\n");
    start();
    setImmediate(() => listTaskSpaces());
    await process.listeners("ego:script-end")[0]({id, thrown: false});
    start();
    setImmediate(() => Promise.reject(Error("current")));
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "current\n");
});

test("a caught inactive error on a known task stops this MCP turn only", async () => {
  const calls = [];
  globalThis.ego = {
    useTaskSpace: (id) => calls.push(id),
    listTaskSpaces: () => {
      calls.push("list");
      return { taskSpaces: [] };
    },
  };
  const next = Promise.withResolvers();
  start(nonce);
  touchRoundSpace(0, "A", undefined, "agent");
  log.log("private");
  reserveScreenshot(0, "p1")("private");
  const late = next.promise.then(listTaskSpaces);
  const a = withSpace(0, () =>
    invokeEgo("task.listTabs", () => ({ ...inactive, error: "inactive" })),
  );
  const b = withSpace(1, () => calls.push("B"));
  await Promise.all([assert.rejects(a, inactive), assert.rejects(b, inactive)]);
  await assert.rejects(takeOverTaskSpace(0), inactive);
  await assert.rejects(createTaskSpace("new"), inactive);
  await end({ id, thrown: false });
  assert.deepEqual([stdout, stderr], [ended, ""]);
  start(nonce);
  next.resolve();
  await assert.rejects(late, inactive);
  await listTaskSpaces();
  await end({ id, thrown: false });
  assert.deepEqual(calls, [0, "list"]);
});

test("a saved task can end while probing for control", async () => {
  const task = createTaskSpaceHandle({
    id: 0,
    name: "A",
    ownership: "agentDelegatedToUser",
  });
  for (const rejected of [true, false]) {
    globalThis.ego = {
      useTaskSpace() {},
      listTaskSpaces() {
        assert.fail("the control probe already confirmed the task ended");
      },
      snapshot() {
        const error = { ...inactive, error: "inactive" };
        if (rejected) throw error;
        return error;
      },
    };
    start(nonce, 1000);
    await assert.rejects(task.waitForControl(), inactive);
    await assert.rejects(listTaskSpaces(), inactive);
    await end({ id, thrown: false });
    assert.deepEqual([stdout, stderr], [ended, ""]);
  }
});

test("an inactive CDP send stops the original turn outside its async context", async () => {
  const failed = AsyncResource.bind(() =>
    globalThis.ego.onSendCDPMessageError("inactive", inactive.error_code),
  );
  globalThis.ego = { useTaskSpace() {}, sendCDPMessage: failed };
  start(nonce);
  touchRoundSpace(0, "A", undefined, "agent");
  await assert.rejects(
    withSpace(0, () => browserCdp("Browser.getVersion")),
    inactive,
  );
  await end({ id, thrown: true });
  assert.deepEqual([stdout, stderr], [ended, ""]);
});

test("user control identifies the selected or active space, including id zero", async () => {
  for (const selecting of [true, false]) {
    start(nonce);
    const fail = () => ({ ...control, error: "manual_takeover" });
    globalThis.ego = { useTaskSpace: selecting ? fail : () => {} };
    await assert.rejects(
      withSpace(0, () => invokeEgo("task.listTabs", fail)),
      control,
    );
    await end({ id, thrown: false });
    assert.deepEqual([stdout, stderr], [takeover, ""]);
  }
});

test("a CDP takeover identifies the space only for a single known sender", async () => {
  const fail = AsyncResource.bind(() =>
    globalThis.ego.onSendCDPMessageError("manual_takeover", control.error_code),
  );
  for (const ambiguous of [false, true]) {
    start(nonce);
    globalThis.ego = { useTaskSpace() {}, sendCDPMessage() {} };
    const send = () =>
      assert.rejects(browserCdp("Browser.getVersion"), control);
    const other = ambiguous ? send() : undefined;
    await withSpace(0, async () => {
      const pending = [send(), send(), other];
      fail();
      await Promise.all(pending);
    });
    await end({ id, thrown: true });
    assert.equal(
      stdout,
      ambiguous ? `EGO1 ${nonce} [{"type":"user_control"}]\n` : takeover,
    );
    assert.equal(stderr, "");
  }
});

test("a listing or refresh reports the affected space only", async () => {
  for (const listing of [true, false]) {
    start(nonce);
    touchRoundSpace(8, "B");
    touchRoundSpace(0, "A", async () => ({
      state: "user_control",
      pages: null,
    }));
    if (listing) {
      globalThis.ego = {
        listTaskSpaces: () => ({
          taskSpaces: [
            { id: 2, ownership: "agentDelegatedToUser" },
            { id: 0, ownership: "agentDelegatedToUser" },
          ],
        }),
      };
      await listTaskSpaces();
      await assert.rejects(listTaskSpaces(), control);
    }
    await end({ id, thrown: false });
    assert.deepEqual([stdout, stderr], [takeover, ""]);
  }
});

test("a change in A blocks the next operation on B, even after a catch", async () => {
  for (const [ownership, error, output] of [
    ["agentDelegatedToUser", control, takeover],
    ["user", inactive, ended],
    [null, inactive, ended],
  ]) {
    let reads = 0;
    const selected = [];
    const a = { id: 0, ownership: "agent" };
    globalThis.ego = {
      useTaskSpace: (id) => selected.push(id),
      listTaskSpaces() {
        reads++;
        const b = { id: 1, ownership: "agent" };
        return { taskSpaces: a.ownership === null ? [b] : [a, b] };
      },
    };
    start(nonce);
    touchRoundSpace(0, "A", undefined, "agent");
    await withSpace(0, () => {});
    assert.equal(reads, 0);
    touchRoundSpace(1, "B", undefined, "agent");
    await withSpace(1, () => withSpace(1, () => log.log("private")));
    assert.equal(reads, 1);
    reserveScreenshot(1, "p1")("private");
    a.ownership = ownership;
    await assert.rejects(
      withSpace(1, () => assert.fail("sent")),
      error,
    );
    a.ownership = "agent";
    await assert.rejects(
      withSpace(1, () => assert.fail("retried")),
      error,
    );
    assert.equal(reads, 2);
    assert.deepEqual(selected, [0, 1]);
    await end({ id, thrown: false });
    assert.deepEqual([stdout, stderr], [output, ""]);

    start(nonce);
    a.ownership = ownership;
    await listTaskSpaces();
    touchRoundSpace(1, "B", undefined, "agent");
    await withSpace(1, () => log.log("independent"));
    assert.equal(reads, 3);
    await end({ id, thrown: false });
    assert.match(stdout, /^independent\n/);
  }
});

test("a takeover also blocks the compatible creation helper", async () => {
  globalThis.ego = {
    listTaskSpaces: () => ({
      taskSpaces: [{ id: 0, ownership: "agentDelegatedToUser" }],
    }),
    createTaskSpace: () => assert.fail("created B"),
  };
  start(nonce);
  touchRoundSpace(0, "A", undefined, "agent");
  await assert.rejects(newTaskSpace("B"), control);
  await end({ id, thrown: true });
  assert.equal(stdout, takeover);
});

test("manual sessions and tasks finished by the script need no cross-space checks", async () => {
  globalThis.ego = {
    useTaskSpace() {},
    listTaskSpaces: () => assert.fail("extra query"),
  };
  for (const request of [undefined, nonce]) {
    start(request);
    touchRoundSpace(0, "A", undefined, "agent");
    if (request) recordRoundSpaceStatus(0, { state: "finished", pages: [] });
    touchRoundSpace(1, "B", undefined, "agent");
    await withSpace(1, () => log.log("ok"));
    await end({ id, thrown: false });
    assert.match(stdout, /^ok\n/);
  }
});

test("an external end or closure is detected by listing or final refresh", async () => {
  for (const state of ["finished", "closed"]) {
    for (const listing of [false, true]) {
      start(nonce);
      touchRoundSpace(0, "A", async () => ({ state, pages: null }), "agent");
      log.log("private");
      if (listing) {
        globalThis.ego = {
          listTaskSpaces: () => ({
            taskSpaces:
              state === "closed" ? [] : [{ id: 0, ownership: "user" }],
          }),
        };
        await listTaskSpaces();
        await assert.rejects(listTaskSpaces(), inactive);
      }
      await end({ id, thrown: false });
      assert.deepEqual([stdout, stderr], [ended, ""]);
    }
  }
});

test("rolling back a new space preserves the initialization error and output", async (t) => {
  for (const thrown of [true, false]) {
    const close = t.mock.fn();
    globalThis.ego = {
      listTaskSpaces: () => ({ taskSpaces: [] }),
      createTaskSpace: (name) => ({ id: 7, name }),
      useTaskSpace() {},
      listTabs: () => ({ tabs: [{ targetId: "a" }, { targetId: "b" }] }),
      closeTaskSpace: close,
    };
    start(nonce);
    log.log("kept");
    await assert.rejects(
      createTaskSpace("A"),
      /expected one default tab, found 2/,
    );
    assert.equal(close.mock.callCount(), 1);
    if (!thrown) await listTaskSpaces();
    await end({ id, thrown });
    assert.match(stdout, /kept\n/);
    assert.equal(stderr, "");
  }
});

test("own finish, unrelated spaces, unknown status and manual sessions are not external stops", async () => {
  const finished = { state: "finished", pages: null };
  for (const scenario of ["finish", "close", "unknown", "user", "manual"]) {
    start(scenario === "manual" ? undefined : nonce);
    const refresh = async () =>
      scenario === "unknown" ? { state: "unknown", pages: null } : finished;
    touchRoundSpace(0, "A", refresh, scenario === "user" ? "user" : "agent");
    if (scenario === "finish") recordRoundSpaceStatus(0, finished);
    if (scenario === "close")
      recordRoundSpaceStatus(0, { state: "closed", pages: [] });
    globalThis.ego = {
      listTaskSpaces: () => ({
        taskSpaces:
          scenario === "close"
            ? []
            : [
                {
                  id: scenario === "unknown" ? undefined : 0,
                  ownership: "user",
                },
              ],
      }),
    };
    await listTaskSpaces();
    log.log("kept");
    await end({ id, thrown: false });
    assert.match(stdout, /^kept\n/);
    assert.equal(stderr, "");
  }
});

function handoffTask(calls, handOffTaskSpace, name = "A") {
  globalThis.ego = {
    listTaskSpaces: () => ({ taskSpaces: [{ id: 7, ownership: "agent" }] }),
    useTaskSpace: (id) => calls.push(id),
    listTabs() {
      calls.push("tabs");
      return { tabs: [] };
    },
    handOffTaskSpace,
  };
  return createTaskSpaceHandle(
    { id: 7, name, ownership: "agent" },
    {
      ledger: {
        reconcile: () => ({ pages: {} }),
        beginUserControl() {},
        cancelUserControl: () => calls.push("rollback"),
      },
    },
  );
}

test("a standalone MCP handoff reports only the confirmed space", async () => {
  start(nonce);
  const task = handoffTask([], (id) => assert.equal(id, 7));
  await assert.rejects(task.handOff(), { error_code: "EGO_HANDOFF" });
  await end({ id, thrown: true });
  assert.equal(stdout, `EGO1 ${nonce} [${delegated}]\n`);
  assert.equal(stderr, "");
});

test("a caught inactive user space cannot hide another space's handoff", async () => {
  for (const thrown of [true, false]) {
    const b = handoffTask([], (id) => assert.equal(id, 7), "B");
    globalThis.ego.listTaskSpaces = () => ({
      taskSpaces: [
        { id: 6, name: "A", ownership: "user" },
        { id: 7, name: "B", ownership: "agent" },
      ],
    });
    start(nonce, 30000);
    log.log("private");
    await assert.rejects(useTaskSpace("A"), inactive);
    log.warn("private");
    reserveScreenshot(7, "p1")("private");
    await assert.rejects(b.handOff(), { error_code: "EGO_HANDOFF" });
    await end({ id, thrown });
    assert.equal(stdout, `EGO1 ${nonce} [${delegated}]\n`);
    assert.equal(stderr, "");
  }
});

test("MCP handoff keeps earlier output and ends browser work across spaces", async () => {
  const calls = [];
  const task = handoffTask(calls, () => calls.push("handoff"));
  const handedOff = { error_code: "EGO_HANDOFF" };
  const other = () => withSpace(8, () => calls.push("B"));
  const next = Promise.withResolvers();
  start(nonce);
  const late = next.promise.then(other);
  log.log("before");
  reserveScreenshot(7, "p1")("png");
  await Promise.all([
    assert.rejects(task.handOff(), handedOff),
    assert.rejects(other(), handedOff),
  ]);
  await assert.rejects(other(), handedOff);
  log.log("after");
  reserveScreenshot(8, "p1")("after");
  await end({ id, thrown: false });
  assert.deepEqual(stdout.split("\n").slice(0, 3), [
    `EGO1 ${nonce} [{"type":"image","spaceId":7,"page":"p1"},${delegated}]`,
    "png",
    "before",
  ]);
  assert.doesNotMatch(stdout, /after/);
  assert.equal(stderr, "");
  assert.deepEqual(calls, [7, "tabs", "handoff"]);

  start(nonce);
  next.resolve();
  await assert.rejects(late, handedOff);
  await other();
  await end({ id, thrown: false });
  assert.deepEqual(calls, [7, "tabs", "handoff", 8, "B"]);
  assert.deepEqual([stdout, stderr], ["", ""]);
});

test("user control or task end during handoff still protects earlier output", async () => {
  for (const [error, record] of [
    [control, { type: "user_control", spaceId: 7, browserPid: process.ppid }],
    [inactive, { type: "task_ended", spaceId: 7 }],
  ]) {
    start(nonce);
    const task = handoffTask([], () => ({ ...error, error: "interrupted" }));
    log.log("private");
    reserveScreenshot(7, "p1")("private");
    await assert.rejects(task.handOff(), error);
    await end({ id, thrown: false });
    assert.deepEqual(
      [stdout, stderr],
      [`EGO1 ${nonce} ${JSON.stringify([record])}\n`, ""],
    );
  }
});

test("a manual session can keep working after handoff", async () => {
  start();
  const task = handoffTask([], (...args) => assert.deepEqual(args, []));
  await task.handOff();
  log.log("continued");
  await end({ id, thrown: false });
  assert.equal(stdout, 'continued\n[7 "A" user_control]\n');
});

test("a failed handoff neither reports success nor stops the turn", async () => {
  const calls = [];
  const task = handoffTask(calls, () => ({ error: "handoff denied" }));
  start(nonce);
  await assert.rejects(task.handOff(), /handoff denied/);
  await withSpace(8, () => log.log("continued"));
  await end({ id, thrown: false });
  assert.ok(calls.includes("rollback"));
  assert.match(stdout, /^continued\n/);
  assert.doesNotMatch(stdout, /EGO1/);
});

test("caught takeover stops other spaces, queued work and detached calls, not the next turn", async () => {
  const calls = [];
  const gate = new NativeOperationGate({
    selectSpace: (space) => calls.push(space),
    ensureSession: () => "session",
  });
  const next = Promise.withResolvers();
  const operate = () => gate.withSpace(2, () => calls.push("B"));
  start();
  log.log("private");
  log.warn("private");
  const late = next.promise.then(operate);
  const a = gate.withSpace(1, () =>
    invokeEgo("listTabs", () => ({ ...control, error: "manual_takeover" })),
  );
  const b = operate();
  await Promise.all([assert.rejects(a, control), assert.rejects(b, control)]);
  await assert.rejects(operate, control);
  await assert.rejects(
    invokeEgo("profiles", () => calls.push("profiles")),
    control,
  );
  log.error("private");
  await end({ id, thrown: false });
  assert.deepEqual([stdout, stderr], ["", marker]);
  start();
  next.resolve();
  await assert.rejects(late, control);
  await operate();
  log.log("ok");
  await end({ id, thrown: false });
  assert.deepEqual(calls, [1, 2, "B"]);
  assert.deepEqual([stdout, stderr], ["ok\n", ""]);
});

test("native CDP takeover stops the sending turn even outside its async context", async () => {
  const failed = AsyncResource.bind(() =>
    globalThis.ego.onSendCDPMessageError("manual_takeover", control.error_code),
  );
  let sends = 0;
  globalThis.ego = {
    sendCDPMessage() {
      sends++;
      failed();
    },
    setAgentTaskState() {
      throw new Error("do not send a probe");
    },
  };
  start();
  log.log("private");
  await assert.rejects(browserCdp("Browser.getVersion"), control);
  await assert.rejects(browserCdp("Browser.getVersion"), control);
  await end({ id, thrown: true });
  assert.equal(sends, 1);
  assert.deepEqual([stdout, stderr], ["", marker]);
});

test("a takeover discovered during refresh discards output, voluntary handoff keeps it", async () => {
  const delegated = { state: "user_control", pages: null };
  start();
  touchRoundSpace(1, "A", async () => delegated);
  log.log("private");
  await end({ id, thrown: false });
  assert.deepEqual([stdout, stderr], ["", marker]);
  start();
  touchRoundSpace(1, "A", async () => delegated);
  recordRoundSpaceStatus(1, delegated);
  log.log("handed off");
  await end({ id, thrown: false });
  assert.deepEqual(
    [stdout, stderr],
    ['handed off\n[1 "A" user_control]\n', ""],
  );
});

test("a listing only stops work for a space used in this turn", async () => {
  globalThis.ego = {
    listTaskSpaces: () => ({
      taskSpaces: [{ id: 1, ownership: "agentDelegatedToUser" }],
    }),
  };
  start();
  touchRoundSpace(2, "B");
  await listTaskSpaces();
  log.log("private");
  touchRoundSpace(1, "A");
  await listTaskSpaces();
  await assert.rejects(listTaskSpaces(), control);
  await end({ id, thrown: false });
  assert.deepEqual([stdout, stderr], ["", marker]);
});

test("MCP request header injects EGO_DEVICE_DIR and preserves legacy header compatibility", async () => {
  const previousDeviceDir = globalThis.EGO_DEVICE_DIR;
  const previousOutputDir = globalThis.EGO_BROWSER_OUTPUT_DIR;
  delete globalThis.EGO_DEVICE_DIR;
  delete globalThis.EGO_BROWSER_OUTPUT_DIR;
  try {
    const code = "var path = EGO_DEVICE_DIR;\n";
    assert.equal(
      globalThis.__egoEvaluateProgram(
        "turn.js",
        `#!ego-js-repl-v1 ${nonce} 30000 {"deviceDir":"/var/ego/files"}\n${code}`,
      ),
      code,
    );
    assert.equal(globalThis.EGO_DEVICE_DIR, "/var/ego/files");
    assert.equal(globalThis.EGO_BROWSER_OUTPUT_DIR, undefined);
    assert.equal(sessionTurn.getStore().mcpRequestId, nonce);
    assert.notEqual(sessionTurn.getStore().deadline, undefined);
    await end({ id, thrown: false });

    assert.equal(
      globalThis.__egoEvaluateProgram(
        "turn.js",
        `#!ego-js-repl-v1 ${nonce} {"deviceDir":"/var/ego/my {files}"}\n${code}`,
      ),
      code,
    );
    assert.equal(globalThis.EGO_DEVICE_DIR, "/var/ego/my {files}");
    assert.equal(globalThis.EGO_BROWSER_OUTPUT_DIR, undefined);
    assert.equal(sessionTurn.getStore().mcpRequestId, nonce);
    assert.equal(sessionTurn.getStore().deadline, undefined);
    await end({ id, thrown: false });

    delete globalThis.EGO_DEVICE_DIR;
    for (const meta of [
      '{"deviceDir":""}',
      '{"deviceDir":123}',
      "{not-json}",
    ]) {
      assert.equal(
        globalThis.__egoEvaluateProgram(
          "turn.js",
          `#!ego-js-repl-v1 ${nonce} 5000 ${meta}\n${code}`,
        ),
        code,
      );
      assert.equal(globalThis.EGO_DEVICE_DIR, undefined);
      assert.equal(globalThis.EGO_BROWSER_OUTPUT_DIR, undefined);
      assert.equal(sessionTurn.getStore().mcpRequestId, nonce);
      await end({ id, thrown: false });
    }

    for (const header of [
      `#!ego-js-repl-v1 ${nonce}\n`,
      `#!ego-js-repl-v1 ${nonce} 5000\n`,
    ]) {
      assert.equal(
        globalThis.__egoEvaluateProgram("turn.js", header + code),
        code,
      );
      assert.equal(globalThis.EGO_DEVICE_DIR, undefined);
      assert.equal(sessionTurn.getStore().mcpRequestId, nonce);
      await end({ id, thrown: false });
    }
  } finally {
    if (previousDeviceDir === undefined) delete globalThis.EGO_DEVICE_DIR;
    else globalThis.EGO_DEVICE_DIR = previousDeviceDir;
    if (previousOutputDir === undefined)
      delete globalThis.EGO_BROWSER_OUTPUT_DIR;
    else globalThis.EGO_BROWSER_OUTPUT_DIR = previousOutputDir;
  }
});

test("MCP request header strips line 1 before VM evaluation so line 1 errors keep zero line-number shift", () => {
  const sdk = new URL("../dist/src/index.js", import.meta.url).href;
  const script = `
    import assert from "node:assert/strict";
    import vm from "node:vm";

    let id = 0;
    globalThis.__egoEvaluateProgram = (file, source) => {
      process.emit("ego:script-start", { id: ++id });
      return vm.runInThisContext(source, { filename: file });
    };
    await import(${JSON.stringify(sdk)});

    const deviceDir = "/tmp/ego-managed/files";
    const header = \`#!ego-js-repl-v1 ${nonce} 30000 \${JSON.stringify({ deviceDir })}\\n\`;
    assert.throws(
      () =>
        __egoEvaluateProgram(
          "user-turn.js",
          header + 'throw new Error("line1:" + EGO_DEVICE_DIR);\\n',
        ),
      (error) => {
        assert.equal(error.message, "line1:" + deviceDir);
        assert.match(error.stack, /user-turn\\.js:1:/);
        assert.doesNotMatch(error.stack, /user-turn\\.js:2:/);
        return true;
      },
    );
    assert.equal(globalThis.EGO_DEVICE_DIR, deviceDir);
    assert.equal(globalThis.EGO_BROWSER_OUTPUT_DIR, undefined);

    assert.throws(
      () =>
        __egoEvaluateProgram(
          "legacy-turn.js",
          "#!ego-js-repl-v1 ${nonce} 5000\\nthrow new Error(\\"legacy-line1\\");\\n",
        ),
      (error) => {
        assert.equal(error.message, "legacy-line1");
        assert.match(error.stack, /legacy-turn\\.js:1:/);
        return true;
      },
    );
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
});

test("persistent session allows top-level var bindings to override getter-only globals without shifting line numbers", () => {
  const sdk = new URL("../dist/src/index.js", import.meta.url).href;
  const sha256Abc =
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const script = `
    import assert from "node:assert/strict";
    import vm from "node:vm";

    let id = 0;
    globalThis.__egoEvaluateProgram = (file, source) => {
      process.emit("ego:script-start", { id: ++id });
      return vm.runInThisContext(source, { filename: file });
    };
    await import(${JSON.stringify(sdk)});

    const header = "#!ego-js-repl-v1 ${nonce}\\n";
    const runTurn = (file, code) =>
      __egoEvaluateProgram(file, header + code);

    assert.equal(
      runTurn("turn1.js", 'typeof crypto.subtle?.digest'),
      "function",
    );
    assert.equal(
      runTurn("turn2.js", 'var crypto; typeof crypto.subtle?.digest'),
      "function",
    );
    assert.equal(
      runTurn("turn3.js", 'typeof navigator.userAgent'),
      "string",
    );
    assert.throws(
      () => runTurn("turn4.js", "document.body"),
      (error) => {
        assert.equal(error.name, "ReferenceError");
        assert.match(error.message, /page\\.evaluate\\(\\)/);
        return true;
      },
    );

    assert.equal(
      runTurn(
        "turn5.js",
        'var crypto = require("crypto"); crypto.createHash("sha256").update("abc").digest("hex");',
      ),
      ${JSON.stringify(sha256Abc)},
    );
    assert.equal(
      runTurn("turn6.js", 'typeof crypto.createHash'),
      "function",
    );
    assert.equal(
      runTurn("turn7.js", 'var crypto = undefined; crypto === undefined'),
      true,
    );
    assert.equal(
      runTurn("turn8.js", 'var navigator = { custom: true }; navigator.custom'),
      true,
    );
    assert.equal(
      runTurn("turn9.js", 'navigator.custom'),
      true,
    );

    assert.throws(
      () =>
        runTurn(
          "crypto-line1.js",
          'throw new Error("line1:" + typeof crypto);\\n',
        ),
      (error) => {
        assert.equal(error.message, "line1:undefined");
        assert.match(error.stack, /crypto-line1\\.js:1:/);
        assert.doesNotMatch(error.stack, /crypto-line1\\.js:2:/);
        return true;
      },
    );
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
});

test("plain persistent session without MCP header also allows top-level var override of getter-only globals", () => {
  const sdk = new URL("../dist/src/index.js", import.meta.url).href;
  const sha256Abc =
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const script = `
    import assert from "node:assert/strict";
    import vm from "node:vm";

    let id = 0;
    globalThis.__egoEvaluateProgram = (file, source) => {
      process.emit("ego:script-start", { id: ++id });
      return vm.runInThisContext(source, { filename: file });
    };
    await import(${JSON.stringify(sdk)});

    assert.equal(
      __egoEvaluateProgram("plain1.js", 'typeof crypto.subtle?.digest'),
      "function",
    );
    assert.equal(
      __egoEvaluateProgram(
        "plain2.js",
        'var crypto = require("crypto"); crypto.createHash("sha256").update("abc").digest("hex");',
      ),
      ${JSON.stringify(sha256Abc)},
    );
    assert.equal(
      __egoEvaluateProgram("plain3.js", 'typeof crypto.createHash'),
      "function",
    );
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
});
