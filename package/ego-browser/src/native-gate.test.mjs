import test from "node:test";
import assert from "node:assert/strict";

import { NativeOperationGate } from "../dist/src/native-gate.js";

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function turn() {
  return new Promise((resolve) => setImmediate(resolve));
}

test("NativeOperationGate holds the selected space for the full operation", async () => {
  const firstMayFinish = deferred();
  const log = [];
  let selectedSpace = null;
  let activeOperations = 0;
  let maxActiveOperations = 0;
  const gate = new NativeOperationGate({
    async selectSpace(spaceId) {
      selectedSpace = spaceId;
      log.push(`select:${spaceId}`);
    },
    async ensureSession() {
      throw new Error("not used");
    },
  });

  const first = gate.withSpace(1, async ({ spaceId }) => {
    activeOperations += 1;
    maxActiveOperations = Math.max(maxActiveOperations, activeOperations);
    log.push(`start:${spaceId}`);
    assert.equal(selectedSpace, 1);
    await firstMayFinish.promise;
    assert.equal(
      selectedSpace,
      1,
      "space must not change while work is pending",
    );
    log.push(`end:${spaceId}`);
    activeOperations -= 1;
    return "first";
  });
  const second = gate.withSpace(2, async ({ spaceId }) => {
    activeOperations += 1;
    maxActiveOperations = Math.max(maxActiveOperations, activeOperations);
    log.push(`start:${spaceId}`);
    assert.equal(selectedSpace, 2);
    log.push(`end:${spaceId}`);
    activeOperations -= 1;
    return "second";
  });

  await turn();
  assert.deepEqual(log, ["select:1", "start:1"]);
  firstMayFinish.resolve();

  assert.deepEqual(await Promise.all([first, second]), ["first", "second"]);
  assert.equal(maxActiveOperations, 1);
  assert.deepEqual(log, [
    "select:1",
    "start:1",
    "end:1",
    "select:2",
    "start:2",
    "end:2",
  ]);
});

test("NativeOperationGate releases the queue after an operation fails", async () => {
  const selected = [];
  const gate = new NativeOperationGate({
    async selectSpace(spaceId) {
      selected.push(spaceId);
    },
    async ensureSession() {
      throw new Error("not used");
    },
  });

  const failed = gate.withSpace(1, async () => {
    throw new Error("operation failed");
  });
  const recovered = gate.withSpace(2, async () => "recovered");

  await assert.rejects(failed, /operation failed/);
  assert.equal(await recovered, "recovered");
  assert.deepEqual(selected, [1, 2]);
});

test("NativeOperationGate resolves an explicit page session inside the space lock", async () => {
  const log = [];
  let selectedSpace = null;
  const gate = new NativeOperationGate({
    async selectSpace(spaceId) {
      selectedSpace = spaceId;
      log.push(`select:${spaceId}`);
    },
    async ensureSession(targetId) {
      assert.equal(
        selectedSpace,
        7,
        "session attach must run after space selection",
      );
      log.push(`attach:${targetId}`);
      return "session-a";
    },
  });

  const result = await gate.withPage(
    { spaceId: 7, targetId: "target-a" },
    async (page) => {
      log.push(`run:${page.sessionId}`);
      return page;
    },
  );

  assert.deepEqual(result, {
    spaceId: 7,
    targetId: "target-a",
    sessionId: "session-a",
  });
  assert.deepEqual(log, ["select:7", "attach:target-a", "run:session-a"]);
});

test("NativeOperationGate reuses same-space ownership for nested operations", async () => {
  const log = [];
  const gate = new NativeOperationGate({
    async selectSpace(spaceId) {
      log.push(`select:${spaceId}`);
    },
    async ensureSession(targetId) {
      log.push(`attach:${targetId}`);
      return `session:${targetId}`;
    },
  });

  const result = await gate.withSpace(7, () =>
    gate.withPage({ spaceId: 7, targetId: "target-a" }, ({ sessionId }) => {
      log.push(`run:${sessionId}`);
      return "nested";
    }),
  );

  assert.equal(result, "nested");
  assert.deepEqual(log, [
    "select:7",
    "attach:target-a",
    "run:session:target-a",
  ]);
});

test("NativeOperationGate rejects nested selection of another space", async () => {
  const gate = new NativeOperationGate({
    async selectSpace() {},
    async ensureSession() {
      throw new Error("not used");
    },
  });

  await assert.rejects(
    () => gate.withSpace(7, () => gate.withSpace(8, async () => undefined)),
    /cannot select space 8 while space 7 is active/,
  );
  assert.equal(await gate.withSpace(9, async () => "recovered"), "recovered");
});

test("NativeOperationGate forwards the withPage session budget to ensureSession", async () => {
  const budgets = [];
  const gate = new NativeOperationGate({
    async selectSpace() {},
    async ensureSession(targetId, timeoutMs) {
      budgets.push(timeoutMs);
      return `session:${targetId}`;
    },
  });

  await gate.withPage({ spaceId: 7, targetId: "target-a" }, () => "a");
  await gate.withPage({ spaceId: 7, targetId: "target-a" }, () => "b", {
    sessionTimeoutMs: 1_234,
  });

  assert.deepEqual(budgets, [undefined, 1_234]);
});

function recordingGate(log) {
  return new NativeOperationGate({
    async selectSpace(spaceId) {
      log.push(`select:${spaceId}`);
    },
    async ensureSession(targetId) {
      return `session:${targetId}`;
    },
  });
}

/** Start an operation that logs its start and waits until released. */
function held(gate, log, name, spaceId, mode, page) {
  const release = deferred();
  const operation = async () => {
    log.push(`start:${name}`);
    await release.promise;
    log.push(`end:${name}`);
    return name;
  };
  const done = page
    ? gate.withPage({ spaceId, targetId: page }, operation, { mode })
    : gate.withSpace(spaceId, operation, { mode });
  return { done, release: release.resolve };
}

test("shared operations in one space run together and select it once", async () => {
  const log = [];
  const gate = recordingGate(log);
  const a = held(gate, log, "a", 1, "shared", "t-a");
  const b = held(gate, log, "b", 1, "shared", "t-b");
  const c = held(gate, log, "c", 1, "shared");
  await turn();
  await turn();
  assert.equal(log[0], "select:1");
  assert.deepEqual(log.slice(1).sort(), ["start:a", "start:b", "start:c"]);
  a.release();
  b.release();
  c.release();
  assert.deepEqual(await Promise.all([a.done, b.done, c.done]), [
    "a",
    "b",
    "c",
  ]);
});

test("switching spaces waits for every shared holder, and later shared work waits its turn", async () => {
  const log = [];
  const gate = recordingGate(log);
  const a = held(gate, log, "a", 1, "shared");
  const b = held(gate, log, "b", 1, "shared");
  await turn();
  const other = held(gate, log, "other", 2, "shared");
  // Same space as the current lease, but queued behind the switch.
  const late = held(gate, log, "late", 1, "shared");
  await turn();
  assert.deepEqual(log, ["select:1", "start:a", "start:b"]);

  a.release();
  await a.done;
  await turn();
  assert.equal(log.includes("start:other"), false, "b still holds space 1");

  b.release();
  await b.done;
  await turn();
  assert.deepEqual(log.slice(-2), ["select:2", "start:other"]);
  assert.equal(log.includes("start:late"), false);

  other.release();
  await other.done;
  await turn();
  assert.deepEqual(log.slice(-2), ["select:1", "start:late"]);
  late.release();
  await late.done;
});

test("an exclusive operation waits for shared work and holds the space alone", async () => {
  const log = [];
  const gate = recordingGate(log);
  const read = held(gate, log, "read", 1, "shared", "t-a");
  await turn();
  const input = held(gate, log, "input", 1, "exclusive", "t-b");
  const laterRead = held(gate, log, "laterRead", 1, "shared", "t-c");
  await turn();
  assert.deepEqual(log, ["select:1", "start:read"]);

  read.release();
  await read.done;
  await turn();
  await turn();
  assert.deepEqual(log.slice(-2), ["select:1", "start:input"]);
  assert.equal(log.includes("start:laterRead"), false);

  input.release();
  await input.done;
  await turn();
  await turn();
  assert.equal(log.at(-1), "start:laterRead");
  laterRead.release();
  await laterRead.done;
});

test("operations on the same Page run one at a time even when shared", async () => {
  const log = [];
  const gate = recordingGate(log);
  const elsewhere = held(gate, log, "elsewhere", 1, "shared", "t-b");
  const first = held(gate, log, "first", 1, "shared", "t-a");
  const second = held(gate, log, "second", 1, "shared", "t-a");
  // Requests keep their arrival order: work behind a busy Page waits too.
  const later = held(gate, log, "later", 1, "shared", "t-c");
  await turn();
  await turn();
  assert.deepEqual(log, ["select:1", "start:elsewhere", "start:first"]);

  first.release();
  await first.done;
  await turn();
  await turn();
  assert.deepEqual(log.slice(-2), ["start:second", "start:later"]);
  second.release();
  elsewhere.release();
  later.release();
  await Promise.all([second.done, elsewhere.done, later.done]);
});

test("a queued operation that aborts never selects its space", async () => {
  const log = [];
  const gate = recordingGate(log);
  const busy = held(gate, log, "busy", 1, "exclusive");
  await turn();
  const controller = new AbortController();
  const queued = gate.withSpace(
    2,
    async () => {
      log.push("start:queued");
    },
    { mode: "shared", signal: controller.signal },
  );
  controller.abort();
  await assert.rejects(queued, { name: "AbortError" });

  busy.release();
  await busy.done;
  await turn();
  assert.deepEqual(log, ["select:1", "start:busy", "end:busy"]);
});

test("nested Page work inside a shared operation does not wait for itself", async () => {
  const log = [];
  const gate = recordingGate(log);
  const result = await gate.withPage(
    { spaceId: 1, targetId: "t-a" },
    () =>
      gate.withPage(
        { spaceId: 1, targetId: "t-a" },
        ({ sessionId }) => sessionId,
        { mode: "exclusive" },
      ),
    { mode: "shared" },
  );
  assert.equal(result, "session:t-a");
  assert.deepEqual(log, ["select:1"]);
});

test("a lifecycle operation does not overtake a Page request made before it", async () => {
  const log = [];
  const gate = recordingGate(log);
  const a1 = held(gate, log, "a1", 1, "shared", "t-a");
  await turn();
  const a2 = held(gate, log, "a2", 1, "shared", "t-a");
  const finish = held(gate, log, "finish", 1, "exclusive");
  await turn();
  assert.deepEqual(log, ["select:1", "start:a1"]);

  a1.release();
  await a1.done;
  await turn();
  await turn();
  assert.equal(log.at(-1), "start:a2", "a2 was requested before finish");

  a2.release();
  await a2.done;
  await turn();
  await turn();
  assert.deepEqual(log.slice(-2), ["select:1", "start:finish"]);
  finish.release();
  await finish.done;
});

test("operations queued under an ambient abort signal are dropped when it aborts", async () => {
  const { runWithAbortSignal } = await import("../dist/src/tool-hooks.js");
  const ran = [];
  const gate = new NativeOperationGate({
    async selectSpace() {},
    async ensureSession() {
      throw new Error("not used");
    },
  });
  let release;
  const holding = gate.withSpace(
    1,
    () => new Promise((resolve) => (release = resolve)),
  );
  const controller = new AbortController();
  const queued = runWithAbortSignal(controller.signal, () =>
    gate.withSpace(1, () => ran.push("queued")),
  );
  controller.abort(new Error("toolset timed out"));
  await assert.rejects(queued, /toolset timed out/);
  release();
  await holding;
  await gate.withSpace(1, () => ran.push("later"));
  assert.deepEqual(ran, ["later"]);
});

test("an operation whose ambient signal aborts during space selection never runs", async () => {
  const { runWithAbortSignal } = await import("../dist/src/tool-hooks.js");
  let finishSelect;
  const gate = new NativeOperationGate({
    selectSpace: () => new Promise((resolve) => (finishSelect = resolve)),
    async ensureSession() {
      throw new Error("not used");
    },
  });
  const controller = new AbortController();
  let ran = false;
  const pending = runWithAbortSignal(controller.signal, () =>
    gate.withSpace(2, () => {
      ran = true;
    }),
  );
  while (!finishSelect) await new Promise((resolve) => setTimeout(resolve, 5));
  controller.abort(new Error("toolset timed out"));
  finishSelect();
  await assert.rejects(pending, /toolset timed out/);
  assert.equal(ran, false);
});

test("a cancelled holder does not fail the next waiter's space selection", async () => {
  const { runWithAbortSignal, throwIfAmbientAborted } =
    await import("../dist/src/tool-hooks.js");
  const gate = new NativeOperationGate({
    // Like the real selection through invokeEgo(), which checks the ambient
    // abort signal.
    async selectSpace() {
      throwIfAmbientAborted();
    },
    async ensureSession() {
      throw new Error("not used");
    },
  });
  const controller = new AbortController();
  let release;
  const holding = runWithAbortSignal(controller.signal, () =>
    gate.withSpace(1, () => new Promise((resolve) => (release = resolve))),
  );
  while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
  const next = gate.withSpace(2, () => "ran");
  controller.abort(new Error("toolset timed out"));
  release();
  // The holder finishes its own operation (it keeps the lease until then).
  await holding;
  assert.equal(await next, "ran");
});

test("a cancelled toolset's operation keeps the lease until it settles", async () => {
  const { runWithAbortSignal, ambientAbortSignal } =
    await import("../dist/src/tool-hooks.js");
  const log = [];
  const gate = new NativeOperationGate({
    async selectSpace() {},
    async ensureSession() {
      throw new Error("not used");
    },
  });
  const controller = new AbortController();
  let started;
  const running = new Promise((resolve) => (started = resolve));
  // Like an operation awaiting a CDP request, which rejects on cancellation;
  // it still records its state change before giving up the lease.
  const cancelled = runWithAbortSignal(controller.signal, () =>
    gate.withSpace(1, async () => {
      started();
      const signal = ambientAbortSignal();
      try {
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        );
      } finally {
        await new Promise((resolve) => setTimeout(resolve, 20));
        log.push("first:commit");
      }
    }),
  );
  await running;
  const next = gate.withSpace(1, () => log.push("second"));
  controller.abort(new Error("toolset timed out"));
  await assert.rejects(cancelled, /toolset timed out/);
  await next;
  assert.deepEqual(log, ["first:commit", "second"]);
});

test("a cancelled toolset stops waiting for a slow selection, which stays serialized", async () => {
  const { runWithAbortSignal } = await import("../dist/src/tool-hooks.js");
  const log = [];
  let finishFirst;
  const gate = new NativeOperationGate({
    selectSpace(spaceId) {
      log.push(`select:${spaceId}`);
      if (log.length === 1) {
        return new Promise((resolve) => {
          finishFirst = () => {
            log.push(`selected:${spaceId}`);
            resolve();
          };
        });
      }
      return undefined;
    },
    async ensureSession() {
      throw new Error("not used");
    },
  });
  const controller = new AbortController();
  const stalled = runWithAbortSignal(controller.signal, () =>
    gate.withSpace(1, () => "never"),
  );
  while (!finishFirst) await new Promise((resolve) => setTimeout(resolve, 5));
  controller.abort(new Error("toolset timed out"));
  await assert.rejects(stalled, /toolset timed out/);
  const next = gate.withSpace(2, () => log.push("run:2"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(log, ["select:1"], "space 2 waits for the selection");
  finishFirst();
  await next;
  assert.deepEqual(log, ["select:1", "selected:1", "select:2", "run:2"]);
});

test("a cancelled toolset's session setup keeps its space selected until it ends", async () => {
  const { abortableWait, runAsSharedWork, runWithAbortSignal } =
    await import("../dist/src/tool-hooks.js");
  const log = [];
  let finishAttach;
  let attach = null;
  const gate = new NativeOperationGate({
    selectSpace(spaceId) {
      log.push(`select:${spaceId}`);
    },
    // Like ensureSession(): the attachment is shared work, and a cancelled
    // caller only stops waiting for it.
    ensureSession() {
      attach ??= runAsSharedWork(
        () =>
          new Promise((resolve) => {
            finishAttach = () => {
              log.push("setup:1");
              attach = null;
              resolve("S1");
            };
          }),
      );
      return abortableWait(attach);
    },
    sessionAttachInProgress: () => attach,
  });
  const controller = new AbortController();
  const cancelled = runWithAbortSignal(controller.signal, () =>
    gate.withPage({ spaceId: 1, targetId: "A" }, () => "never"),
  );
  while (!finishAttach) await new Promise((resolve) => setTimeout(resolve, 5));
  controller.abort(new Error("toolset timed out"));
  await assert.rejects(cancelled, /toolset timed out/);

  const other = gate.withSpace(2, () => log.push("run:2"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(log, ["select:1"], "space 2 waits for space 1's setup");
  finishAttach();
  await other;
  assert.deepEqual(log, ["select:1", "setup:1", "select:2", "run:2"]);
});
