import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdtempSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// The shared download directory lives under the runtime state directory;
// keep this test process away from the user's real one.
const stateDir = mkdtempSync(join(tmpdir(), "ego-download-state-"));
process.env.EGO_BROWSER_STATE_DIR = stateDir;

const {
  disposeDownloadArtifacts,
  downloadDirectory,
  downloadRestoreUnconfirmed,
  drainDownloadArtifacts,
  preparePageDownload,
} = await import("../../dist/src/driver/downloads.js");

const sharedDirectory = join(stateDir, "downloads");
const waiterMarker = (pid) => join(sharedDirectory, "waiters", String(pid));

function recordingServices(calls = [], listeners = new Map()) {
  return {
    calls,
    listeners,
    async verifyOwner() {},
    async cdp(method, params, sessionId) {
      calls.push({ method, params, sessionId });
      return {};
    },
    subscribePageEvents(targetId, listener) {
      listeners.set(targetId, listener);
      return () => listeners.delete(targetId);
    },
  };
}

function beginDownload(services, targetId, guid, suggestedFilename) {
  services.listeners.get(targetId)({
    method: "Page.downloadWillBegin",
    params: { guid, url: `https://example.test/${guid}`, suggestedFilename },
  });
}

function completeDownload(services, targetId, guid) {
  services.listeners.get(targetId)({
    method: "Page.downloadProgress",
    params: { guid, state: "completed" },
  });
}

function behaviorCalls(calls) {
  return calls
    .filter((call) => call.method === "Page.setDownloadBehavior")
    .map((call) => ({
      behavior: call.params.behavior,
      sessionId: call.sessionId,
    }));
}

async function taskWithWaiter(id, gate, services, overrides = {}) {
  const { createTaskSpaceHandle } =
    await import("../../dist/src/page-model.js");
  const { PageLedgerStore } = await import("../../dist/src/page-ledger.js");
  const ledger = new PageLedgerStore({
    rootDir: mkdtempSync(join(stateDir, "ledger-")),
  });
  const targetId = "page-" + id;
  await ledger.initializeCreatedSpace(id, targetId);
  return createTaskSpaceHandle(
    { id, name: targetId, ownership: "agent" },
    {
      ledger,
      gate,
      async listTabs() {
        return [{ targetId, url: "https://example.test/" }];
      },
      prepareDownload(target, options) {
        return preparePageDownload(services, target, options);
      },
      ...overrides,
    },
  );
}

for (const phase of ["lookup", "queue", "select", "attach", "configure"]) {
  test(`a Page download wait expires during ${phase} without late setup`, async () => {
    const { NativeOperationGate } =
      await import("../../dist/src/native-gate.js");
    const slow = Promise.withResolvers();
    const services = recordingServices();
    const attachments = [];
    const gate = new NativeOperationGate({
      async selectSpace(id) {
        if (id === 7 && phase === "select") await slow.promise;
      },
      async ensureSession(target, timeout) {
        attachments.push(target);
        assert.ok(timeout > 0 && timeout <= 30);
        if (phase === "attach") await slow.promise;
        return "session-7";
      },
    });
    const task = await taskWithWaiter(7, gate, services, {
      ledger: {
        async getPage() {
          if (phase === "lookup") await slow.promise;
          return { targetId: "page-7", openedBy: "agent" };
        },
      },
    });
    const cdp = services.cdp;
    services.cdp = async (...args) => {
      await cdp(...args);
      if (args[1].behavior === "allowAndName") await slow.promise;
    };
    const occupying =
      phase === "queue" && gate.withSpace(10, () => slow.promise);
    let late = false;
    const guard = setTimeout(() => {
      late = true;
      slow.resolve();
    }, 500);
    try {
      await assert.rejects(
        task.page("p1").waitForEvent("download", { timeout: 30 }),
        /waitForEvent\("download"\) timed out after 30ms/,
      );
      assert.equal(late, false);
    } finally {
      clearTimeout(guard);
      slow.resolve();
      await occupying;
      await gate.withSpace(10, () => {});
      await drainDownloadArtifacts();
    }
    assert.deepEqual(
      attachments,
      phase === "attach" || phase === "configure" ? ["page-7"] : [],
    );
    assert.deepEqual(
      behaviorCalls(services.calls).map(({ behavior }) => behavior),
      phase === "configure" ? ["allowAndName", "default"] : [],
    );
  });
}

test("download attachment spends only the budget left after selecting the space", async (t) => {
  const { NativeOperationGate } = await import("../../dist/src/native-gate.js");
  let now = Date.now();
  const budgets = [];
  const gate = new NativeOperationGate({
    selectSpace() {
      now += 750;
    },
    async ensureSession(_target, timeout) {
      budgets.push(timeout);
      throw new Error("attachment failed");
    },
  });
  const task = await taskWithWaiter(7, gate, recordingServices());
  t.mock.method(Date, "now", () => now);
  const wait = (timeout) =>
    task.page("p1").waitForEvent("download", { timeout });
  await assert.rejects(wait(1000), /attachment failed/);
  // A response can arrive after the deadline before the timer gets to run.
  await assert.rejects(
    wait(750),
    /waitForEvent\("download"\) timed out after 750ms/,
  );
  assert.deepEqual(budgets, [250]);
});

test("a Page can wait again after timeout while the previous reset is pending", async (t) => {
  const { NativeOperationGate } = await import("../../dist/src/native-gate.js");
  const gate = new NativeOperationGate({
    selectSpace() {},
    async ensureSession() {
      return "session-7";
    },
  });
  const services = recordingServices();
  const release = Promise.withResolvers();
  const restoring = Promise.withResolvers();
  const rearmed = Promise.withResolvers();
  t.after(async () => {
    release.resolve();
    await drainDownloadArtifacts();
  });
  const cdp = services.cdp;
  services.cdp = async (...args) => {
    await cdp(...args);
    if (args[1].behavior === "default") {
      restoring.resolve();
      await release.promise;
    } else if (services.calls.length > 1) rearmed.resolve();
  };
  const task = await taskWithWaiter(7, gate, services);
  const wait = (timeout) =>
    task.page("p1").waitForEvent("download", { timeout });
  await assert.rejects(wait(50), /timed out after 50ms/);
  await restoring.promise;
  // A second timeout cannot shorten or steal the first wait's cleanup.
  await assert.rejects(wait(30), /timed out after 30ms/);
  const next = wait(1000);
  assert.throws(() => wait(1000), /already has an active download wait/);
  await new Promise(setImmediate);
  assert.equal(services.calls.length, 2);
  release.resolve();
  await Promise.race([rearmed.promise, next]);
  beginDownload(services, "page-7", "next", "next.txt");
  const file = await next;
  assert.throws(() => wait(1000), /already has an active download wait/);
  await writeFile(join(sharedDirectory, "next"), "received");
  completeDownload(services, "page-7", "next");
  assert.equal(await file.failure(), null);
  assert.deepEqual(
    behaviorCalls(services.calls).map((call) => call.behavior),
    ["allowAndName", "default", "allowAndName", "default"],
  );
});

test("handOff detaches only its own in-flight download and leaves other tasks and files intact", async () => {
  const { NativeOperationGate } = await import("../../dist/src/native-gate.js");
  const services = recordingServices();
  const gate = new NativeOperationGate({
    selectSpace() {},
    async ensureSession(id) {
      return id;
    },
  });
  const armed = new Map([
    ["page-1", Promise.withResolvers()],
    ["page-12", Promise.withResolvers()],
  ]);
  const cdp = services.cdp;
  services.cdp = async (method, params, session) => {
    await cdp(method, params, session);
    if (params.behavior === "allowAndName") armed.get(session).resolve();
  };
  const first = await taskWithWaiter(1, gate, services, {
    async handOffTaskSpace() {
      assert.deepEqual([...services.listeners.keys()], ["page-12"]);
      assert.equal(behaviorCalls(services.calls).length, 2);
    },
  });
  const second = await taskWithWaiter(12, gate, services);
  const original = await completedDownload("already-completed");
  const waiting = first.page("p1").waitForEvent("download", { timeout: 1000 });
  const other = second.page("p1").waitForEvent("download", { timeout: 1000 });
  await Promise.all([...armed.values()].map((x) => x.promise));
  beginDownload(services, "page-1", "incomplete", "first.txt");
  const file = await waiting;
  await first.handOff();
  assert.match(await file.failure(), /task ended/);
  assert.equal(await readFile(await original.path(), "utf8"), "original");
  beginDownload(services, "page-12", "remaining", "other.txt");
  const next = await other;
  await writeFile(join(sharedDirectory, "remaining"), "other");
  completeDownload(services, "page-12", "remaining");
  assert.equal(await readFile(await next.path(), "utf8"), "other");
  assert.deepEqual(behaviorCalls(services.calls).slice(2), [
    { behavior: "default", sessionId: "page-12" },
  ]);
  disposeDownloadArtifacts();
});

for (const outcome of ["reset", "refused", "takeover"]) {
  test(`CLI separates download restoration from task handoff (${outcome})`, async (t) => {
    const { NativeOperationGate } =
      await import("../../dist/src/native-gate.js");
    const { bufferOutput, flushSink, resetSink } =
      await import("../../dist/src/output-sink.js");
    const { buildEgoError } = await import("../../dist/src/ego-errors.js");
    resetSink();
    t.after(async () => {
      await drainDownloadArtifacts();
      resetSink();
    });
    const services = recordingServices();
    const gate = new NativeOperationGate({
      selectSpace() {},
      async ensureSession() {
        return "session-7";
      },
    });
    const armed = Promise.withResolvers();
    const cdp = services.cdp;
    services.cdp = async (...args) => {
      await cdp(...args);
      if (args[1].behavior === "allowAndName") armed.resolve();
      else if (outcome === "refused") throw new Error("reset refused");
    };
    services.verifyOwner = async () => {
      if (outcome === "takeover")
        throw buildEgoError({ error_code: "EGO_TASK_SPACE_USER_IN_CONTROL" });
    };
    let handedOff = false;
    const task = await taskWithWaiter(7, gate, services, {
      async handOffTaskSpace() {
        handedOff = true;
      },
    });
    bufferOutput("business output\n");
    void task.page("p1").waitForEvent("download");
    await armed.promise;
    if (outcome === "takeover")
      await assert.rejects(task.handOff(), {
        error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
      });
    else await task.handOff();
    assert.equal(handedOff, outcome !== "takeover");
    assert.equal(services.calls.length, outcome === "takeover" ? 1 : 2);
    const stdout = [];
    const stderr = [];
    flushSink({ write: (s) => stdout.push(s) }, false, {
      write: (s) => stderr.push(s),
    });
    assert.equal(stdout.includes("business output\n"), handedOff);
    assert.doesNotMatch(stdout.join(""), /next download/i);
    assert.equal(
      stderr.filter((s) => /next download.*folder/i.test(s)).length,
      outcome === "reset" ? 0 : 1,
    );
    assert.equal(downloadRestoreUnconfirmed(), false);
  });
}

test("a rejected MCP download reset is recorded once without changing the verified result", async (t) => {
  const context = await import("../../dist/src/mcp-context.js");
  context.setMcpMode(true);
  context.enterMcpRound(1);
  t.after(() => {
    disposeDownloadArtifacts();
    context.leaveMcpRound();
    context.setMcpMode(false);
  });
  const services = recordingServices();
  services.cdp = async (_method, { behavior }) => {
    if (behavior === "default") throw new Error("reset refused");
  };
  const waiter = preparePageDownload(services, "A", { timeoutMs: 1000 });
  await waiter.ready("session-A");
  beginDownload(services, "A", "refused-reset", "ok.txt");
  const file = await waiter.event;
  await writeFile(join(sharedDirectory, "refused-reset"), "ok");
  completeDownload(services, "A", "refused-reset");
  assert.equal(await file.failure(), null);
  assert.equal(await readFile(await file.path(), "utf8"), "ok");
  assert.equal(context.mcpCleanupFailed(), false);
  assert.equal(downloadRestoreUnconfirmed(), true);
  assert.equal(downloadRestoreUnconfirmed(), false);
});

test("starting the first waiter leaves old downloads with unknown owners alone", async () => {
  await mkdir(sharedDirectory, { recursive: true });
  const unknown = join(sharedDirectory, "user-download");
  await writeFile(unknown, "theirs");
  await utimes(unknown, new Date(0), new Date(0));
  assert.equal(downloadDirectory(), sharedDirectory);
  disposeDownloadArtifacts();
  assert.equal(await readFile(unknown, "utf8"), "theirs");
});

test("only the armed session and matching download guid can settle the wait", async () => {
  const services = recordingServices();
  const waiter = preparePageDownload(services, "active", { timeoutMs: 1000 });
  const send = services.listeners.get("active");
  const event = (sessionId, guid) =>
    send({
      sessionId,
      method: "Page.downloadWillBegin",
      params: {
        guid,
        url: "https://example.test/" + guid,
        suggestedFilename: "file",
      },
    });
  event("new", "too-early");
  await waiter.ready("new");
  event("other", "unrelated");
  event("new", "../unexpected");
  event("new", "original");
  const download = await waiter.event;
  assert.equal(download.url, "https://example.test/original");
  for (const [sessionId, guid] of [
    ["other", "original"],
    ["new", "wrong"],
  ]) {
    send({
      sessionId,
      method: "Page.downloadProgress",
      params: { guid, state: "canceled" },
    });
  }
  await writeFile(join(sharedDirectory, "original"), "ok");
  completeDownload(services, "active", "original");
  assert.equal(await download.failure(), null);
  await download.delete();
});

test("a download observed after takeover is never exposed or deleted", async () => {
  const services = recordingServices();
  const gate = Promise.withResolvers();
  services.verifyOwner = () => gate.promise;
  const waiter = preparePageDownload(services, "A", { timeoutMs: 1000 });
  await waiter.ready("session-A");
  const path = join(sharedDirectory, "user-guid");
  beginDownload(services, "A", "user-guid", "personal.txt");
  await writeFile(path, "private");
  completeDownload(services, "A", "user-guid");
  gate.reject(new Error("User took control"));
  await assert.rejects(waiter.event, /User took control/);
  await waiter.dispose();
  disposeDownloadArtifacts();
  assert.equal(await readFile(path, "utf8"), "private");
  assert.deepEqual(behaviorCalls(services.calls), [
    { behavior: "allowAndName", sessionId: "session-A" },
  ]);
});

test("a late ownership check cannot claim a file after disposal", async () => {
  const services = recordingServices();
  const gate = Promise.withResolvers();
  services.verifyOwner = async () => {
    services.verifyOwner = async () => {};
    await gate.promise;
  };
  const waiter = preparePageDownload(services, "A", { timeoutMs: 1000 });
  await waiter.ready("session-A");
  const path = join(sharedDirectory, "late-guid");
  beginDownload(services, "A", "late-guid", "late.txt");
  await waiter.dispose();
  await writeFile(path, "unattributed");
  gate.resolve();
  await assert.rejects(waiter.event, /disposed/);
  disposeDownloadArtifacts();
  assert.equal(await readFile(path, "utf8"), "unattributed");
  assert.equal(behaviorCalls(services.calls).at(-1).behavior, "default");
});

for (const taken of [false, true]) {
  test(`a cancelled claim does not override a cleanup check (taken=${taken})`, async () => {
    const { runWithAbortSignal, runAmbientCleanups, throwIfAmbientAborted } =
      await import("../../dist/src/plugin-hooks.js");
    const services = recordingServices();
    const controller = new AbortController();
    const claim = Promise.withResolvers();
    const cleanup = Promise.withResolvers();
    const restore = Promise.withResolvers();
    let checks = 0;
    services.verifyOwner = async () => {
      if (++checks === 1) {
        await claim.promise;
        if (taken) throw new Error("User took control");
        throwIfAmbientAborted();
      } else {
        cleanup.resolve();
        await restore.promise;
      }
    };
    const guid = "cancel-claim-" + taken;
    const path = join(sharedDirectory, guid);
    const waiter = await runWithAbortSignal(controller.signal, async () => {
      const w = preparePageDownload(services, "A", { timeoutMs: 1000 });
      await w.ready("session-A");
      beginDownload(services, "A", guid, "private.txt");
      return w;
    });
    await writeFile(path, "unclaimed");
    controller.abort(new Error("round ended"));
    const done = runAmbientCleanups(
      controller.signal,
      500,
      controller.signal.reason,
    );
    await cleanup.promise;
    claim.resolve();
    await new Promise(setImmediate);
    restore.resolve();
    assert.ok(await done);
    await assert.rejects(waiter.event, /round ended/);
    assert.equal(checks, 2);
    assert.deepEqual(
      behaviorCalls(services.calls).slice(1),
      taken ? [] : [{ behavior: "default", sessionId: "session-A" }],
    );
    disposeDownloadArtifacts();
    assert.equal(await readFile(path, "utf8"), "unclaimed");
  });
}

test("a takeover after the event but before completion protects the original", async () => {
  const services = recordingServices();
  const waiter = preparePageDownload(services, "A", { timeoutMs: 1000 });
  await waiter.ready("session-A");
  beginDownload(services, "A", "taken-in-flight", "personal.txt");
  const download = await waiter.event;
  services.verifyOwner = async () => {
    throw new Error("User took control");
  };
  const path = join(sharedDirectory, "taken-in-flight");
  await writeFile(path, "private");
  completeDownload(services, "A", "taken-in-flight");
  await assert.rejects(download.path(), /ownership/);
  await assert.rejects(download.saveAs(path + ".copy"), /ownership/);
  await download.delete();
  disposeDownloadArtifacts();
  assert.equal(await readFile(path, "utf8"), "private");
  assert.deepEqual(
    behaviorCalls(services.calls).map((call) => call.behavior),
    ["allowAndName"],
  );
});

test("a CLI takeover reported by the reset itself protects the completed file", async (t) => {
  const { buildEgoError } = await import("../../dist/src/ego-errors.js");
  const { resetSink } = await import("../../dist/src/output-sink.js");
  resetSink();
  t.after(() => {
    disposeDownloadArtifacts();
    resetSink();
  });
  const services = recordingServices();
  services.cdp = async (_method, { behavior }) => {
    if (behavior === "default")
      throw buildEgoError({ error_code: "EGO_TASK_SPACE_USER_IN_CONTROL" });
  };
  const waiter = preparePageDownload(services, "A", { timeoutMs: 1000 });
  await waiter.ready("session-A");
  const path = join(sharedDirectory, "taken-at-reset");
  beginDownload(services, "A", "taken-at-reset", "personal.txt");
  const download = await waiter.event;
  await writeFile(path, "private");
  completeDownload(services, "A", "taken-at-reset");
  await assert.rejects(download.path(), /ownership/);
  await download.delete();
  disposeDownloadArtifacts();
  assert.equal(await readFile(path, "utf8"), "private");
});

test("download redirection requires an explicit ownership verifier", () => {
  const services = recordingServices();
  delete services.verifyOwner;
  assert.throws(
    () => preparePageDownload(services, "A", { timeoutMs: 5 }),
    /ownership verification/,
  );
  assert.deepEqual(services.calls, []);
});

for (const mode of ["agent", "takeover", "new-waiter"]) {
  test(`a timed-out ownership read cannot claim a file or reset another wait (${mode})`, async () => {
    const services = recordingServices();
    const firstRead = Promise.withResolvers();
    const restoring = Promise.withResolvers();
    const release = Promise.withResolvers();
    let checks = 0;
    services.verifyOwner = async () => {
      if (++checks === 1) return firstRead.promise;
      restoring.resolve();
      await release.promise;
      if (mode === "takeover") throw new Error("User took control");
    };
    const waiter = preparePageDownload(services, "A", { timeoutMs: 15 });
    await waiter.ready("session-A");
    const name = "delayed-" + mode;
    const path = join(sharedDirectory, name);
    beginDownload(services, "A", name, "pending.txt");
    await writeFile(path, "unclaimed");
    await restoring.promise;
    await access(waiterMarker(process.pid));
    let newer;
    if (mode === "new-waiter") {
      newer = preparePageDownload(services, "B", { timeoutMs: 1000 });
      await newer.ready("session-B");
    }
    release.resolve();
    await assert.rejects(
      waiter.event,
      /timed out.*verifying ownership.*Do not repeat/,
    );
    firstRead.resolve();
    await new Promise(setImmediate);
    const resets = () =>
      behaviorCalls(services.calls)
        .filter(({ behavior }) => behavior === "default")
        .map(({ sessionId }) => sessionId);
    assert.deepEqual(resets(), mode === "agent" ? ["session-A"] : []);
    if (newer) {
      await access(waiterMarker(process.pid));
      await newer.dispose();
      assert.deepEqual(resets(), ["session-B"]);
    }
    await assert.rejects(access(waiterMarker(process.pid)));
    disposeDownloadArtifacts();
    assert.equal(await readFile(path, "utf8"), "unclaimed");
  });
}

test("an owner read that exceeds the ambient cleanup deadline cannot send a late reset", async () => {
  const { runWithAbortSignal, runAmbientCleanups } =
    await import("../../dist/src/plugin-hooks.js");
  const services = recordingServices();
  const gate = Promise.withResolvers();
  services.verifyOwner = () => gate.promise;
  const controller = new AbortController();
  const waiter = runWithAbortSignal(controller.signal, () =>
    preparePageDownload(services, "A", { timeoutMs: 1000 }),
  );
  await waiter.ready("session-A");
  beginDownload(services, "A", "slow-owner", "pending.txt");
  controller.abort();
  await runAmbientCleanups(controller.signal, 25);
  await assert.rejects(waiter.event, /cancelled/);
  gate.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(behaviorCalls(services.calls), [
    { behavior: "allowAndName", sessionId: "session-A" },
  ]);
  await assert.rejects(access(waiterMarker(process.pid)));
});

test("ownership verification uses a snapshot of the matching event", async () => {
  const services = recordingServices();
  const gate = Promise.withResolvers();
  services.verifyOwner = () => gate.promise;
  const waiter = preparePageDownload(services, "A", { timeoutMs: 1000 });
  await waiter.ready("session-A");
  const params = {
    guid: "initial",
    url: "https://example.test/initial",
    suggestedFilename: "initial.txt",
  };
  services.listeners.get("A")({ method: "Page.downloadWillBegin", params });
  params.guid = "unrelated";
  params.url = "https://example.test/unrelated";
  params.suggestedFilename = "unrelated.txt";
  const original = join(sharedDirectory, "initial");
  const unrelated = join(sharedDirectory, "unrelated");
  await writeFile(original, "original");
  await writeFile(unrelated, "unrelated");
  gate.resolve();
  const file = await waiter.event;
  completeDownload(services, "A", "initial");
  assert.equal(file.url, "https://example.test/initial");
  assert.equal(file.suggestedFilename, "initial.txt");
  assert.equal(await file.path(), original);
  disposeDownloadArtifacts();
  await assert.rejects(access(original));
  assert.equal(await readFile(unrelated, "utf8"), "unrelated");
});

test("a concurrent takeover overrides an earlier successful owner check", async (t) => {
  const { setMcpMode, setMcpTaskGuard } =
    await import("../../dist/src/mcp-context.js");
  const services = recordingServices();
  const gate = Promise.withResolvers();
  services.verifyOwner = () => gate.promise;
  let stopped = false;
  setMcpMode(true);
  setMcpTaskGuard({ userInControl: () => stopped });
  t.after(() => {
    disposeDownloadArtifacts();
    setMcpMode(false);
    setMcpTaskGuard(undefined);
  });
  // Another wait already has a GUID, but the original hasn't arrived.
  const started = preparePageDownload(
    { ...services, verifyOwner: async () => {} },
    "B",
    { timeoutMs: 1000 },
  );
  await started.ready("session-B");
  beginDownload(services, "B", "in-progress", "in-progress.txt");
  const pending = await started.event;
  const waiter = preparePageDownload(services, "A", { timeoutMs: 1000 });
  await waiter.ready("session-A");
  beginDownload(services, "A", "taken", "taken.txt");
  const path = join(sharedDirectory, "taken");
  await writeFile(path, "user");
  gate.resolve();
  stopped = true;
  await assert.rejects(waiter.event, /stopped/);
  const late = join(sharedDirectory, "in-progress");
  await writeFile(late, "late");
  await assert.rejects(pending.path(), /stopped/);
  disposeDownloadArtifacts();
  assert.equal(await readFile(path, "utf8"), "user");
  assert.equal(await readFile(late, "utf8"), "late");
  assert.deepEqual(behaviorCalls(services.calls), [
    { behavior: "allowAndName", sessionId: "session-B" },
    { behavior: "allowAndName", sessionId: "session-A" },
  ]);
});

test("a cancellation during ownership verification still settles the matching download", async () => {
  const services = recordingServices();
  const gate = Promise.withResolvers();
  services.verifyOwner = () => gate.promise;
  const waiter = preparePageDownload(services, "A", { timeoutMs: 1000 });
  await waiter.ready("session-A");
  beginDownload(services, "A", "pending-guid", "pending.txt");
  services.listeners.get("A")({
    method: "Page.downloadProgress",
    params: { guid: "pending-guid", state: "canceled" },
  });
  gate.resolve();
  const file = await waiter.event;
  assert.equal(await file.failure(), "canceled");
  await file.delete();
});

test("a page download lands in the shared directory under its guid and can be saved", async () => {
  const services = recordingServices();
  const interception = preparePageDownload(services, "target-1", {
    timeoutMs: 1_000,
  });

  await interception.ready("session-1");
  const armed = services.calls.find(
    (call) => call.method === "Page.setDownloadBehavior",
  );
  assert.deepEqual(armed, {
    method: "Page.setDownloadBehavior",
    params: { behavior: "allowAndName", downloadPath: sharedDirectory },
    sessionId: "session-1",
  });
  assert.equal(downloadDirectory(), sharedDirectory);
  await access(waiterMarker(process.pid));

  beginDownload(services, "target-1", "guid-1", "report.txt");
  const download = await interception.event;
  await writeFile(join(sharedDirectory, "guid-1"), "contents");
  completeDownload(services, "target-1", "guid-1");

  const outputDir = await mkdtemp(join(tmpdir(), "ego-download-output-"));
  const outputPath = join(outputDir, "saved.txt");
  assert.equal(download.url, "https://example.test/guid-1");
  assert.equal(download.suggestedFilename, "report.txt");
  assert.equal(await download.failure(), null);
  await download.cancel();
  assert.equal(
    services.calls.some((call) => call.method === "Browser.cancelDownload"),
    false,
    "cancel is a no-op after completion",
  );
  assert.equal(await download.path(), join(sharedDirectory, "guid-1"));
  await download.saveAs(outputPath);
  assert.equal(await readFile(outputPath, "utf8"), "contents");
  assert.deepEqual(behaviorCalls(services.calls).at(-1), {
    behavior: "default",
    sessionId: "session-1",
  });
  await assert.rejects(
    access(waiterMarker(process.pid)),
    "the last waiter removes its marker",
  );

  await download.delete();
  await assert.rejects(access(join(sharedDirectory, "guid-1")));
  await access(sharedDirectory);
  await rm(outputDir, { recursive: true, force: true });
  disposeDownloadArtifacts();
});

test("saveAs waits for an in-progress download", async () => {
  const services = recordingServices();
  const interception = preparePageDownload(services, "target-slow", {
    timeoutMs: 1_000,
  });
  await interception.ready("session-slow");
  beginDownload(services, "target-slow", "guid-slow", "slow.txt");
  const download = await interception.event;
  const outputDir = await mkdtemp(join(tmpdir(), "ego-download-output-"));
  const outputPath = join(outputDir, "slow.txt");
  let saved = false;
  const save = download.saveAs(outputPath).then(() => {
    saved = true;
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(saved, false);
  await writeFile(join(sharedDirectory, "guid-slow"), "slow contents");
  completeDownload(services, "target-slow", "guid-slow");

  await save;
  assert.equal(await readFile(outputPath, "utf8"), "slow contents");
  await download.delete();
  await rm(outputDir, { recursive: true, force: true });
  disposeDownloadArtifacts();
});

test("saveAs detects a completed file without a final progress event", async () => {
  const services = recordingServices();
  const interception = preparePageDownload(
    services,
    "target-without-progress",
    {
      timeoutMs: 1_000,
    },
  );
  await interception.ready("session-without-progress");
  beginDownload(
    services,
    "target-without-progress",
    "guid-without-progress",
    "without-progress.txt",
  );
  const download = await interception.event;
  const outputDir = await mkdtemp(join(tmpdir(), "ego-download-output-"));
  const outputPath = join(outputDir, "without-progress.txt");
  const save = download.saveAs(outputPath).then(() => "saved");
  await writeFile(
    join(sharedDirectory, "guid-without-progress"),
    "completed without progress",
  );

  const outcome = await Promise.race([
    save,
    new Promise((resolve) => setTimeout(() => resolve("timed out"), 200)),
  ]);
  if (outcome === "saved") await download.delete();
  else await interception.dispose(new Error("test cleanup"));
  await rm(outputDir, { recursive: true, force: true });
  disposeDownloadArtifacts();

  assert.equal(outcome, "saved");
});

test("a partial .crdownload file does not complete the download", async () => {
  const services = recordingServices();
  const interception = preparePageDownload(services, "target-partial", {
    timeoutMs: 1_000,
  });
  await interception.ready("session-partial");
  beginDownload(services, "target-partial", "guid-partial", "partial.bin");
  const download = await interception.event;
  const partialPath = join(sharedDirectory, "guid-partial.crdownload");
  await writeFile(partialPath, "partial");
  let state = "pending";
  const path = download.path().then(
    (value) => {
      state = "resolved";
      return value;
    },
    () => {
      state = "rejected";
    },
  );

  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(state, "pending", "the intermediate file is not the download");

  await rename(partialPath, join(sharedDirectory, "guid-partial"));
  assert.equal(await path, join(sharedDirectory, "guid-partial"));
  await download.delete();
  disposeDownloadArtifacts();
});

test("cancel scopes the download guid to its browser context", async () => {
  const services = recordingServices();
  services.cdp = async (method, params, sessionId) => {
    services.calls.push({ method, params, sessionId });
    if (method === "Target.getTargetInfo") {
      return { targetInfo: { browserContextId: "context-1" } };
    }
    return {};
  };
  const interception = preparePageDownload(services, "target-1", {
    timeoutMs: 1_000,
  });
  await interception.ready("session-1");
  beginDownload(services, "target-1", "guid-cancel", "archive.zip");
  const download = await interception.event;

  await download.cancel();
  services.listeners.get("target-1")({
    method: "Page.downloadProgress",
    params: { guid: "guid-cancel", state: "canceled" },
  });

  assert(
    services.calls.some(
      (call) =>
        call.method === "Browser.cancelDownload" &&
        call.params.guid === "guid-cancel" &&
        call.params.browserContextId === "context-1" &&
        call.sessionId === undefined,
    ),
  );
  assert.equal(
    services.calls.some(
      (call) => call.method === "Browser.setDownloadBehavior",
    ),
    false,
  );
  assert.equal(await download.failure(), "canceled");
  await assert.rejects(download.path(), /download failed: canceled/);
  await download.delete();
  await assert.rejects(access(join(sharedDirectory, "guid-cancel")));
  disposeDownloadArtifacts();
});

test("only a confirmed configuration is reused and a new session is armed again", async () => {
  const services = recordingServices();
  const cdp = services.cdp;
  services.cdp = async (...args) => {
    await cdp(...args);
    if (services.calls.length === 1) throw new Error("not configured");
  };
  const waiter = preparePageDownload(services, "reconnect", {
    timeoutMs: 1000,
  });
  await assert.rejects(waiter.ready("old"), /not configured/);
  await waiter.ready("old");
  await waiter.ready("old");
  await waiter.ready("new");
  await waiter.ready("new");
  await waiter.dispose();
  assert.deepEqual(
    behaviorCalls(services.calls)
      .filter(({ behavior }) => behavior === "allowAndName")
      .map(({ sessionId }) => sessionId),
    ["old", "old", "new"],
  );
});

test("a rejected ready still restores the session it may have configured", async () => {
  const services = recordingServices();
  services.cdp = async (method, params, sessionId) => {
    services.calls.push({ method, params, sessionId });
    if (params.behavior === "allowAndName") {
      throw new Error("Page.setDownloadBehavior timed out after 3000ms");
    }
    return {};
  };
  const interception = preparePageDownload(services, "target-rejected", {
    timeoutMs: 1_000,
  });
  void interception.event.catch(() => {});

  await assert.rejects(interception.ready("session-rejected"), /timed out/);
  await access(waiterMarker(process.pid));
  await interception.dispose(new Error("arming failed"));

  assert.deepEqual(behaviorCalls(services.calls), [
    { behavior: "allowAndName", sessionId: "session-rejected" },
    { behavior: "default", sessionId: "session-rejected" },
  ]);
  await assert.rejects(access(waiterMarker(process.pid)));
  disposeDownloadArtifacts();
});

for (const phase of ["context", "configure"]) {
  test(`wait timeout includes ${phase} and ignores late replies`, async () => {
    const services = recordingServices();
    const delayed = Promise.withResolvers();
    const timeouts = [];
    services.browserContextId = async (timeout) => {
      timeouts.push(timeout);
      if (phase === "context") await delayed.promise;
      return "";
    };
    services.cdp = async (method, params, sessionId, timeout) => {
      services.calls.push({ method, params, sessionId });
      if (params.behavior === "allowAndName") {
        timeouts.push(timeout);
        await delayed.promise;
      }
    };
    const waiter = preparePageDownload(services, "slow", { timeoutMs: 30 });
    const timer = setTimeout(delayed.resolve, 500);
    try {
      await assert.rejects(
        waiter.ready("session-slow"),
        /timed out after 30ms/,
      );
      await assert.rejects(waiter.event, /timed out after 30ms/);
      await waiter.dispose();
      assert.ok(timeouts.every((timeout) => timeout > 0 && timeout <= 30));
    } finally {
      clearTimeout(timer);
      delayed.resolve();
      await new Promise(setImmediate);
    }
    assert.deepEqual(
      behaviorCalls(services.calls).map(({ behavior }) => behavior),
      phase === "context" ? [] : ["allowAndName", "default"],
    );
    await assert.rejects(access(waiterMarker(process.pid)));
  });
}

test("one target cannot arm two download waits at the same time", async () => {
  const services = recordingServices();
  const first = preparePageDownload(services, "target-shared", {
    timeoutMs: 1_000,
  });
  void first.event.catch(() => {});

  assert.throws(
    () =>
      preparePageDownload(services, "target-shared", {
        timeoutMs: 1_000,
      }),
    /target-shared is already waiting for a download/,
  );

  await first.dispose();
  disposeDownloadArtifacts();
});

test("reset and cross-process repair use the arming space after another task is selected", async (t) => {
  const runtime = await import("../../dist/src/browser-runtime.js");
  const services = recordingServices();
  const foreign = waiterMarker(process.ppid);
  const original = globalThis.ego;
  const calls = [];
  let selected = 7;
  globalThis.ego = {
    sendCDPMessage(...args) {
      const { id, params } = JSON.parse(args.pop());
      calls.push([params.behavior, args[0] ?? selected]);
      if (params.behavior === "default") fs.writeFileSync(foreign, "{}");
      this.onCDPMessage(JSON.stringify({ id, result: {} }));
    },
  };
  t.after(async () => {
    disposeDownloadArtifacts();
    runtime.disposeBrowserRuntime();
    globalThis.ego = original;
    await rm(foreign, { force: true });
  });
  services.cdp = runtime.browserCdp;
  const waiter = preparePageDownload(services, "A", {
    timeoutMs: 1000,
    spaceId: selected,
  });
  await waiter.ready("session-A");
  selected = 12;
  await waiter.dispose();
  assert.deepEqual(calls, [
    ["allowAndName", 7],
    ["default", 7],
    ["allowAndName", 7],
  ]);
  assert.equal(selected, 12);
});

test("a reset receipt cannot confirm the original timed-out configuration command", async (t) => {
  const context = await import("../../dist/src/mcp-context.js");
  const runtime = await import("../../dist/src/browser-runtime.js");
  const { roundCommandsConfirmed } =
    await import("../../dist/src/round-commands.js");
  const services = recordingServices();
  const original = globalThis.ego;
  let configured;
  globalThis.ego = {
    sendCDPMessage(payload) {
      const { id, params } = JSON.parse(payload);
      if (params.behavior === "allowAndName") configured = id;
      else this.onCDPMessage(JSON.stringify({ id, result: {} }));
    },
  };
  t.after(() => {
    disposeDownloadArtifacts();
    runtime.disposeBrowserRuntime();
    runtime.clearRoundCommands();
    context.leaveMcpRound();
    context.setMcpMode(false);
    globalThis.ego = original;
  });
  context.setMcpMode(true);
  context.enterMcpRound(1);
  services.cdp = runtime.browserCdp;
  const waiter = preparePageDownload(services, "slow", { timeoutMs: 30 });
  await assert.rejects(waiter.ready("session-slow"), /timed out/);
  await waiter.dispose();
  assert.equal(context.mcpCleanupFailed(), false);
  assert.equal(roundCommandsConfirmed(), false);
  ego.onCDPMessage(JSON.stringify({ id: configured, result: {} }));
  assert.equal(roundCommandsConfirmed(), true);
});

test("different targets download concurrently into the shared directory under their own guids", async () => {
  const services = recordingServices();
  const first = preparePageDownload(services, "target-a", {
    timeoutMs: 1_000,
  });
  const second = preparePageDownload(services, "target-b", {
    timeoutMs: 1_000,
  });
  await first.ready("session-a");
  // The first download starts before the second Page arms, so Chromium
  // determines its target under whichever setting is current: identical.
  beginDownload(services, "target-a", "guid-a", "a.txt");
  await second.ready("session-b");
  beginDownload(services, "target-b", "guid-b", "b.txt");
  const armed = services.calls.filter(
    (call) => call.method === "Page.setDownloadBehavior",
  );
  assert.deepEqual(
    armed.map((call) => call.params),
    [
      { behavior: "allowAndName", downloadPath: sharedDirectory },
      { behavior: "allowAndName", downloadPath: sharedDirectory },
    ],
    "every Page applies the same shared setting",
  );

  const [downloadA, downloadB] = await Promise.all([first.event, second.event]);
  await Promise.all([
    writeFile(join(sharedDirectory, "guid-a"), "contents-a"),
    writeFile(join(sharedDirectory, "guid-b"), "contents-b"),
  ]);
  completeDownload(services, "target-b", "guid-b");
  completeDownload(services, "target-a", "guid-a");

  assert.equal(await readFile(await downloadA.path(), "utf8"), "contents-a");
  assert.equal(await readFile(await downloadB.path(), "utf8"), "contents-b");
  assert.equal(
    behaviorCalls(services.calls).filter((call) => call.behavior === "default")
      .length,
    1,
    "only the last waiter restores the default behavior",
  );
  await Promise.all([downloadA.delete(), downloadB.delete()]);
  disposeDownloadArtifacts();
});

test("a download wait times out and restores the Page default", async () => {
  const services = recordingServices();
  const interception = preparePageDownload(services, "target-timeout", {
    timeoutMs: 5,
  });
  await interception.ready("session-timeout");

  await assert.rejects(
    interception.event,
    /page\.waitForEvent\("download"\) timed out after 5ms/,
  );
  await interception.dispose();
  assert.deepEqual(behaviorCalls(services.calls).at(-1), {
    behavior: "default",
    sessionId: "session-timeout",
  });
  disposeDownloadArtifacts();
});

for (const owner of ["agent", "user"]) {
  test(`SDK shutdown joins an ongoing reset and checks the last waiter (${owner})`, async () => {
    const services = recordingServices();
    const checking = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const first = preparePageDownload(
      {
        ...services,
        async verifyOwner() {
          checking.resolve();
          await reply.promise;
          if (owner !== "agent") throw new Error("User took control");
        },
      },
      "ending",
      { timeoutMs: 5 },
    );
    let checks = 0;
    const other = preparePageDownload(
      {
        ...services,
        async verifyOwner() {
          checks++;
        },
      },
      "other",
      { timeoutMs: 1000 },
    );
    await first.ready("session-ending");
    await other.ready("session-other");
    await checking.promise;
    const done = drainDownloadArtifacts();
    assert.equal(drainDownloadArtifacts(), done);
    await assert.rejects(other.event, /disposed/);
    await access(waiterMarker(process.pid));
    assert.equal(behaviorCalls(services.calls).length, 2);
    reply.resolve();
    await done;
    await assert.rejects(first.event, /timed out/);
    await assert.rejects(access(waiterMarker(process.pid)));
    assert.deepEqual(
      behaviorCalls(services.calls).slice(2),
      owner === "agent"
        ? [{ behavior: "default", sessionId: "session-ending" }]
        : [],
    );
    assert.equal(checks, 1, "a previous task cannot authorize this reset");
  });
}

test("a lost first waiter leaves the final reset to the authorized Page", async () => {
  const services = recordingServices();
  const first = preparePageDownload(
    {
      ...services,
      async verifyOwner() {
        throw new Error("User took control");
      },
    },
    "lost",
    { timeoutMs: 1000 },
  );
  const last = preparePageDownload(services, "last", { timeoutMs: 1000 });
  await first.ready("lost");
  await last.ready("last");
  await drainDownloadArtifacts();
  assert.deepEqual(behaviorCalls(services.calls).slice(2), [
    { behavior: "default", sessionId: "last" },
  ]);
});

test("forced disposal stops a pending reset and protects a later wait on the same Page", async () => {
  const services = recordingServices();
  const check = Promise.withResolvers();
  const first = preparePageDownload(
    { ...services, verifyOwner: () => check.promise },
    "A",
    { timeoutMs: 1000 },
  );
  let checks = 0;
  const other = preparePageDownload(
    {
      ...services,
      async verifyOwner() {
        checks++;
      },
    },
    "B",
    { timeoutMs: 1000 },
  );
  await first.ready("session-A");
  await other.ready("session-B");
  const pending = first.dispose();
  await other.dispose();
  disposeDownloadArtifacts();
  const next = preparePageDownload(services, "A", { timeoutMs: 1000 });
  check.reject(new Error("User took control"));
  await pending;
  assert.equal(checks, 1);
  assert.equal(behaviorCalls(services.calls).length, 2);
  assert.throws(
    () => preparePageDownload(services, "A", { timeoutMs: 1000 }),
    /already waiting/,
  );
  await next.dispose();
});

test("the target stays reserved until its Page behavior is restored", async () => {
  let restoreDefault;
  let markRestoreStarted;
  const restoreStarted = new Promise((resolve) => {
    markRestoreStarted = resolve;
  });
  const defaultRestored = new Promise((resolve) => {
    restoreDefault = resolve;
  });
  const services = recordingServices();
  services.cdp = async (method, params) => {
    if (
      method === "Page.setDownloadBehavior" &&
      params.behavior === "default"
    ) {
      markRestoreStarted();
      await defaultRestored;
    }
    return {};
  };
  const first = preparePageDownload(services, "target-restoring", {
    timeoutMs: 1_000,
  });
  await first.ready("session-restoring");
  beginDownload(
    services,
    "target-restoring",
    "guid-restoring",
    "restoring.txt",
  );
  const download = await first.event;
  await writeFile(join(sharedDirectory, "guid-restoring"), "restored");
  completeDownload(services, "target-restoring", "guid-restoring");
  const completed = download.failure();
  await restoreStarted;

  assert.throws(
    () =>
      preparePageDownload(services, "target-restoring", {
        timeoutMs: 1_000,
      }),
    /target-restoring is already waiting for a download/,
  );

  restoreDefault();
  assert.equal(await completed, null);
  const next = preparePageDownload(services, "target-restoring", {
    timeoutMs: 1_000,
  });
  void next.event.catch(() => {});
  await next.dispose();
  await download.delete();
  disposeDownloadArtifacts();
});

test("a finished download keeps the shared behavior while another target still waits", async () => {
  const services = recordingServices();
  const first = preparePageDownload(services, "target-a", { timeoutMs: 1_000 });
  const second = preparePageDownload(services, "target-b", {
    timeoutMs: 1_000,
  });
  await first.ready("session-a");
  await second.ready("session-b");

  beginDownload(services, "target-a", "guid-a", "a.txt");
  const downloadA = await first.event;
  await writeFile(join(sharedDirectory, "guid-a"), "contents-a");
  completeDownload(services, "target-a", "guid-a");
  await downloadA.path();

  assert.equal(
    behaviorCalls(services.calls).some((call) => call.behavior === "default"),
    false,
    "the shared behavior is not reset while another target waits",
  );
  await access(waiterMarker(process.pid));

  await second.dispose();
  assert.deepEqual(
    behaviorCalls(services.calls).at(-1),
    { behavior: "default", sessionId: "session-b" },
    "the last waiter to go restores the default behavior",
  );
  await downloadA.delete();
  disposeDownloadArtifacts();
});

test("the default behavior waits for a live waiter in another process", async () => {
  // The test runner's parent process stands in for another ego-browser round.
  const foreignMarker = waiterMarker(process.ppid);
  await writeFile(foreignMarker, JSON.stringify({ pid: process.ppid }));
  const services = recordingServices();
  const interception = preparePageDownload(services, "target-foreign", {
    timeoutMs: 1_000,
  });
  await interception.ready("session-foreign");
  beginDownload(services, "target-foreign", "guid-foreign", "foreign.txt");
  const download = await interception.event;
  await writeFile(join(sharedDirectory, "guid-foreign"), "foreign");
  completeDownload(services, "target-foreign", "guid-foreign");
  await download.path();

  assert.equal(
    behaviorCalls(services.calls).some((call) => call.behavior === "default"),
    false,
    "another process still waits, so the behavior stays",
  );
  await assert.rejects(
    access(waiterMarker(process.pid)),
    "this process still removes its own marker",
  );
  await access(foreignMarker);
  await rm(foreignMarker, { force: true });
  await download.delete();
  disposeDownloadArtifacts();
});

test("a process that registers while the reset is in flight gets the setting back", async () => {
  const foreignMarker = waiterMarker(process.ppid);
  const services = recordingServices();
  services.cdp = async (method, params, sessionId) => {
    services.calls.push({ method, params, sessionId });
    if (
      method === "Page.setDownloadBehavior" &&
      params.behavior === "default"
    ) {
      // Another process arms between this process's marker check and the
      // reset reaching Chromium.
      await writeFile(foreignMarker, JSON.stringify({ pid: process.ppid }));
    }
    return {};
  };
  const interception = preparePageDownload(services, "target-late", {
    timeoutMs: 1_000,
  });
  await interception.ready("session-late");
  beginDownload(services, "target-late", "guid-late", "late.txt");
  const download = await interception.event;
  await writeFile(join(sharedDirectory, "guid-late"), "late");
  completeDownload(services, "target-late", "guid-late");
  await download.path();

  assert.deepEqual(behaviorCalls(services.calls).slice(-2), [
    { behavior: "default", sessionId: "session-late" },
    { behavior: "allowAndName", sessionId: "session-late" },
  ]);
  await rm(foreignMarker, { force: true });
  await download.delete();
  disposeDownloadArtifacts();
});

test("a marker left by a dead process does not block the default behavior", async () => {
  const exited = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
  assert.equal(exited.status, 0);
  const staleMarker = waiterMarker(exited.pid);
  await writeFile(staleMarker, JSON.stringify({ pid: exited.pid }));
  const services = recordingServices();
  const interception = preparePageDownload(services, "target-stale", {
    timeoutMs: 1_000,
  });
  await interception.ready("session-stale");
  beginDownload(services, "target-stale", "guid-stale", "stale.txt");
  const download = await interception.event;
  await writeFile(join(sharedDirectory, "guid-stale"), "stale");
  completeDownload(services, "target-stale", "guid-stale");
  await download.path();

  assert.deepEqual(behaviorCalls(services.calls).at(-1), {
    behavior: "default",
    sessionId: "session-stale",
  });
  await assert.rejects(access(staleMarker), "the stale marker is removed");
  await download.delete();
  disposeDownloadArtifacts();
});

test("a marker that stopped aging is stale even when its pid is alive", async () => {
  // The runner's pid is alive, but a marker it has not refreshed for over an
  // hour belongs to a dead process whose pid was reused.
  const reusedMarker = waiterMarker(process.ppid);
  await writeFile(reusedMarker, JSON.stringify({ pid: process.ppid }));
  const old = new Date(Date.now() - 2 * 60 * 60 * 1_000);
  await utimes(reusedMarker, old, old);
  const services = recordingServices();
  const interception = preparePageDownload(services, "target-reused", {
    timeoutMs: 1_000,
  });
  await interception.ready("session-reused");
  beginDownload(services, "target-reused", "guid-reused", "reused.txt");
  const download = await interception.event;
  await writeFile(join(sharedDirectory, "guid-reused"), "reused");
  completeDownload(services, "target-reused", "guid-reused");
  await download.path();

  assert.deepEqual(behaviorCalls(services.calls).at(-1), {
    behavior: "default",
    sessionId: "session-reused",
  });
  await assert.rejects(access(reusedMarker));
  await download.delete();
  disposeDownloadArtifacts();
});

async function completedDownload(guid) {
  const services = recordingServices();
  const waiter = preparePageDownload(services, "A", { timeoutMs: 1000 });
  await waiter.ready("session-A");
  beginDownload(services, "A", guid, "file.txt");
  const download = await waiter.event;
  await writeFile(join(sharedDirectory, guid), "original");
  completeDownload(services, "A", guid);
  await download.finished;
  return download;
}

test("CLI saving a download to itself or a symlink preserves its version", async () => {
  const download = await completedDownload("same-name");
  const source = await download.path();
  const identity = fs.statSync(source, { bigint: true });
  await download.saveAs(source);
  assert.equal(await download.path(), source);
  if (process.platform !== "win32") {
    const alias = join(sharedDirectory, "same-alias");
    await symlink(source, alias);
    await download.saveAs(alias);
    assert.equal(await download.path(), source);
    assert.ok(fs.lstatSync(alias).isSymbolicLink());
  }
  assert.equal(fs.statSync(source, { bigint: true }).ctimeNs, identity.ctimeNs);
  assert.equal(await readFile(source, "utf8"), "original");
  disposeDownloadArtifacts();
  await assert.rejects(access(source));
});

for (const mode of ["cli", "mcp"]) {
  for (const phase of [
    "open",
    "rename-during-copy",
    "edit-during-copy",
    ...(mode === "mcp" ? ["queued", "missing", "expired"] : []),
  ]) {
    test(`${mode} refuses a changed source during saveAs (${phase})`, async (t) => {
      const artifacts = await import("../../dist/src/mcp-artifacts.js");
      const context = await import("../../dist/src/mcp-context.js");
      const download = await completedDownload("save-" + mode + "-" + phase);
      const source = await download.path();
      const root = mkdtempSync(join(stateDir, "save-"));
      const dir = (name) => fs.mkdirSync(join(root, name), { recursive: true });
      const out = dir("downloads");
      const target = join(out, "saved.txt");
      if (mode === "cli") fs.writeFileSync(target, "previous");
      else {
        context.setMcpMode(true);
        context.enterMcpRound(1);
        artifacts.resetRoundFiles({
          run_id: "r_test",
          download_dir: out,
          upload_dir: dir("uploads"),
          screenshot_dir: dir("captures"),
          file_limits: {
            max_artifacts: 4,
            max_file_bytes: 128,
            max_space_bytes: 1024,
            max_space_files: 10,
            used_files: 0,
            used_bytes: 0,
            capture_files_left: 0,
            capture_bytes_left: 0,
          },
        });
      }
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        artifacts.resetRoundFiles();
        context.leaveMcpRound();
        context.setMcpMode(false);
        disposeDownloadArtifacts();
      });
      const change = () => {
        if (phase !== "edit-during-copy")
          fs.renameSync(source, source + ".original");
        fs.writeFileSync(source, "personal");
        if (phase === "edit-during-copy") fs.utimesSync(source, 1, 1);
      };
      const open = fs.promises.open;
      t.mock.method(fs.promises, "open", async (name, ...args) => {
        if (phase === "open" && name === source) change();
        const handle = await open(name, ...args);
        if (
          phase.endsWith("-during-copy") &&
          String(args[0]).startsWith("wx")
        ) {
          const write = handle.writeFile.bind(handle);
          handle.writeFile = async (chunk) => {
            await write(chunk);
            change();
          };
        }
        return handle;
      });
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const link = fs.promises.link;
      if (phase === "queued")
        t.mock.method(fs.promises, "link", async (...args) => {
          started.resolve();
          await release.promise;
          return link(...args);
        });
      syncBuiltinESMExports();
      let other;
      if (phase === "queued") {
        other = artifacts.saveDownload(
          join(out, "first"),
          Buffer.from("earlier"),
        );
        await started.promise;
      }
      if (phase === "expired") disposeDownloadArtifacts();
      if (phase === "missing") fs.unlinkSync(source);
      const saving = download.saveAs(target);
      if (phase === "queued") {
        await new Promise(setImmediate);
        change();
        release.resolve();
        await other;
      }
      await assert.rejects(saving, /changed/);
      if (phase === "expired") {
        assert.deepEqual(artifacts.roundFileSaves(), []);
        return;
      }
      if (mode === "cli")
        assert.equal(fs.readFileSync(target, "utf8"), "previous");
      else {
        assert.equal(fs.existsSync(target), false);
        const saves = artifacts.roundFileSaves();
        const fact = saves.at(-1);
        assert.equal(fact.stage, "download_received");
        assert.equal(fact.saved, false);
        assert.equal(fact.artifact, undefined);
        assert.deepEqual(
          saves.filter((save) => save.artifact).map((save) => save.name),
          phase === "queued" ? ["first"] : [],
        );
      }
      assert.ok(!fs.readdirSync(out).some((name) => name.startsWith(".tmp-")));
      await download.delete();
      disposeDownloadArtifacts();
      if (phase === "missing") assert.equal(fs.existsSync(source), false);
      else assert.equal(fs.readFileSync(source, "utf8"), "personal");
    });
  }
}

test("a replaced temporary file is never returned, saved or deleted", async () => {
  for (const cleanup of ["explicit", "disposal"]) {
    const download = await completedDownload("replaced-" + cleanup);
    const path = await download.path();
    await rename(path, path + ".moved");
    await writeFile(path, "personal");
    await assert.rejects(download.path(), /changed/);
    await assert.rejects(download.saveAs(path + ".copy"), /changed/);
    await assert.rejects(access(path + ".copy"));
    if (cleanup === "explicit") await download.delete();
    disposeDownloadArtifacts();
    assert.equal(await readFile(path, "utf8"), "personal");
    assert.equal(await readFile(path + ".moved", "utf8"), "original");
  }
});

test(
  "CLI saveAs preserves copyFile permissions and symlink and hard link semantics",
  { skip: process.platform === "win32" },
  async () => {
    const root = mkdtempSync(join(stateDir, "overwrite-"));
    const download = await completedDownload("copy-target");
    const source = await download.path();
    const file = join(root, "existing");
    const alias = join(root, "alias");
    const hard = join(root, "hard");
    const missing = join(root, "missing");
    const dangling = join(root, "dangling");
    const locked = join(root, "readonly");
    fs.writeFileSync(file, "before", { mode: 0o600 });
    fs.linkSync(file, hard);
    fs.symlinkSync(file, alias);
    fs.symlinkSync(missing, dangling);
    fs.writeFileSync(locked, "keep", { mode: 0o400 });
    const inode = fs.statSync(file).ino;
    await download.saveAs(alias);
    assert.equal(fs.lstatSync(alias).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(hard, "utf8"), "original");
    assert.equal(fs.statSync(file).ino, inode);
    assert.equal(
      fs.statSync(file).mode & 0o777,
      fs.statSync(source).mode & 0o777,
    );
    await download.saveAs(dangling);
    assert.equal(fs.lstatSync(dangling).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(missing, "utf8"), "original");
    if (process.getuid() !== 0) {
      await assert.rejects(download.saveAs(locked), { code: "EACCES" });
      assert.equal(fs.readFileSync(locked, "utf8"), "keep");
    }
    assert.ok(
      !fs.readdirSync(sharedDirectory).some((name) => name.startsWith(".tmp-")),
    );
    await download.delete();
  },
);

test("an expired handle cannot act on another download using the same name", async () => {
  const old = await completedDownload("reused-name");
  disposeDownloadArtifacts();
  const current = await completedDownload("reused-name");
  const path = await current.path();
  await assert.rejects(old.path(), /no longer available/);
  await assert.rejects(old.saveAs(path + ".copy"), /no longer available/);
  await old.delete();
  assert.equal(await current.path(), path);
  await current.delete();
  await writeFile(path, "personal");
  await current.delete();
  disposeDownloadArtifacts();
  assert.equal(await readFile(path, "utf8"), "personal");
});

test("a symlink cannot complete a download or be removed as its original", async () => {
  const services = recordingServices();
  const waiter = preparePageDownload(services, "A", { timeoutMs: 1000 });
  await waiter.ready("session-A");
  beginDownload(services, "A", "alias", "alias.txt");
  const download = await waiter.event;
  const path = join(sharedDirectory, "alias");
  await writeFile(path + ".target", "personal");
  await symlink(path + ".target", path);
  completeDownload(services, "A", "alias");
  await assert.rejects(download.path(), /regular file/);
  await download.delete();
  disposeDownloadArtifacts();
  assert.equal(await readFile(path, "utf8"), "personal");
});

test("an unfinished download authorizes no deletions by GUID", async () => {
  const services = recordingServices();
  const interception = preparePageDownload(services, "target-dispose", {
    timeoutMs: 1_000,
  });
  await interception.ready("session-dispose");
  beginDownload(services, "target-dispose", "guid-dispose", "dispose.txt");
  const download = await interception.event;
  const path = join(sharedDirectory, "guid-dispose");
  const partial = path + ".crdownload";
  await writeFile(partial, "partial");

  disposeDownloadArtifacts();

  await writeFile(path, "theirs");
  await download.delete();
  assert.equal(await readFile(partial, "utf8"), "partial");
  assert.equal(await readFile(path, "utf8"), "theirs");
  await assert.rejects(access(waiterMarker(process.pid)));
});

test.after(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

test("a cancelled site plugin's download waiter restores the behavior and frees the Page", async () => {
  const { runAmbientCleanups, runWithAbortSignal } =
    await import("../../dist/src/plugin-hooks.js");
  const services = recordingServices();
  const controller = new AbortController();
  const interception = runWithAbortSignal(controller.signal, () =>
    preparePageDownload(services, "target-plugin", { timeoutMs: 60_000 }),
  );
  await interception.ready("session-plugin");
  controller.abort(new Error("plugin timed out"));
  await runAmbientCleanups(controller.signal);

  await assert.rejects(interception.event, /site plugin was cancelled/);
  assert.deepEqual(behaviorCalls(services.calls).at(-1), {
    behavior: "default",
    sessionId: "session-plugin",
  });
  const next = preparePageDownload(services, "target-plugin", {
    timeoutMs: 1_000,
  });
  await next.dispose();
});

test("a download waiter disposed inside a cancelled plugin still restores the behavior", async () => {
  const { ambientAbortSignal, runAmbientCleanups, runWithAbortSignal } =
    await import("../../dist/src/plugin-hooks.js");
  const calls = [];
  const listeners = new Map();
  const services = {
    calls,
    listeners,
    async verifyOwner() {},
    // Like rawCdp(): a cancelled plugin's commands are refused.
    async cdp(method, params, sessionId) {
      if (ambientAbortSignal()?.aborted) throw ambientAbortSignal().reason;
      calls.push({ method, params, sessionId });
      return {};
    },
    subscribePageEvents(targetId, listener) {
      listeners.set(targetId, listener);
      return () => listeners.delete(targetId);
    },
  };
  const controller = new AbortController();
  await runWithAbortSignal(controller.signal, async () => {
    const interception = preparePageDownload(services, "target-setup", {
      timeoutMs: 60_000,
    });
    await interception.ready("session-setup");
    controller.abort(new Error("plugin timed out"));
    // The plugin's own failure path disposes inside the cancelled context.
    await interception.dispose(new Error("plugin timed out"));
  });
  await runAmbientCleanups(controller.signal);
  assert.deepEqual(behaviorCalls(calls).at(-1), {
    behavior: "default",
    sessionId: "session-setup",
  });
});

test("a plugin's cleanup waits for a disposal already in progress", async () => {
  const { runAmbientCleanups, runWithAbortSignal } =
    await import("../../dist/src/plugin-hooks.js");
  const services = recordingServices();
  const cdp = services.cdp;
  // Restoring the behavior takes a moment.
  services.cdp = async (method, params, sessionId) => {
    if (params?.behavior === "default") {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return cdp(method, params, sessionId);
  };
  const controller = new AbortController();
  const interception = runWithAbortSignal(controller.signal, () =>
    preparePageDownload(services, "target-disposing", { timeoutMs: 60_000 }),
  );
  await interception.ready("session-disposing");
  // A failed setup disposes first and does not wait.
  void interception.dispose(new Error("setup failed"));
  controller.abort(new Error("plugin timed out"));
  await runAmbientCleanups(controller.signal);
  // The Page is free as soon as the cleanup returns.
  const next = preparePageDownload(services, "target-disposing", {
    timeoutMs: 1_000,
  });
  await next.dispose();
});
