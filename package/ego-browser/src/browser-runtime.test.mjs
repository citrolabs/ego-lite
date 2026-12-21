import test from "node:test";
import assert from "node:assert/strict";

import {
  CdpRequestTimeoutError,
  browserCdp,
  drainBrowserEvents,
  drainPageEvents,
  ensureFrameSessions,
  ensureNetworkTracking,
  ensureSession,
  invalidateSession,
  networkActivity,
  pageNetworkSessions,
  prepareFileChooser,
  subscribeBrowserEvents,
  subscribePageEvents,
  responseTimeoutMs,
} from "../dist/src/browser-runtime.js";
import { runWithAbortSignal } from "../dist/src/plugin-hooks.js";

test("browserCdp exposes a typed transport timeout", async () => {
  const previous = globalThis.ego;
  globalThis.ego = { sendCDPMessage() {} };
  try {
    await assert.rejects(
      () => browserCdp("Browser.getVersion", {}, undefined, 5),
      (error) => {
        assert(error instanceof CdpRequestTimeoutError);
        assert.equal(error.code, "EGO_CDP_REQUEST_TIMEOUT");
        assert.equal(error.method, "Browser.getVersion");
        assert.equal(error.timeoutMs, 5);
        assert.match(
          error.message,
          /CDP request timed out: Browser\.getVersion/,
        );
        return true;
      },
    );
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("a CDP error reply keeps the browser's message and carries method, code and data", async () => {
  const previous = globalThis.ego;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      queueMicrotask(() => {
        runtime.onCDPMessage(
          JSON.stringify({
            id: request.id,
            error: {
              code: -32602,
              message: "Invalid parameters",
              data: "Failed to deserialize params.bounds",
            },
          }),
        );
      });
    },
  };
  globalThis.ego = runtime;
  try {
    invalidateSession();
    await assert.rejects(
      () => browserCdp("Browser.setWindowBounds", { windowId: 1 }),
      (error) => {
        // Unchanged: the SDK's own recovery matches on the browser's text.
        assert.equal(error.message, "Invalid parameters");
        assert.equal(error.method, "Browser.setWindowBounds");
        assert.equal(error.code, -32602);
        assert.equal(error.data, "Failed to deserialize params.bounds");
        return true;
      },
    );
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("frame sessions follow one Page target and are invalidated with it", async () => {
  const previous = globalThis.ego;
  const attachCounts = new Map();
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      let result = {};
      if (request.method === "Target.getTargets") {
        result = {
          targetInfos: [
            { targetId: "page-main", type: "page" },
            {
              targetId: "frame-child",
              type: "iframe",
              parentFrameId: "same-process-frame",
            },
            {
              targetId: "frame-grandchild",
              type: "iframe",
              parentFrameId: "same-process-inside-child",
            },
            {
              targetId: "foreign-frame",
              type: "iframe",
              parentFrameId: "foreign-page",
            },
          ],
        };
      } else if (request.method === "Page.getFrameTree") {
        result = {
          frameTree: {
            frame: { id: "page-main" },
            childFrames: [
              {
                frame: { id: "same-process-frame" },
                childFrames: [
                  {
                    frame: { id: "frame-child" },
                    childFrames: [
                      {
                        frame: { id: "same-process-inside-child" },
                        childFrames: [{ frame: { id: "frame-grandchild" } }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      } else if (request.method === "Target.attachToTarget") {
        const targetId = request.params.targetId;
        attachCounts.set(targetId, (attachCounts.get(targetId) || 0) + 1);
        result = { sessionId: `session:${targetId}` };
      }
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
  };
  globalThis.ego = runtime;

  try {
    const first = await ensureFrameSessions("page-main");
    assert.deepEqual(
      [...first],
      [
        ["same-process-frame", "session:page-main"],
        ["frame-child", "session:frame-child"],
        ["same-process-inside-child", "session:frame-child"],
        ["frame-grandchild", "session:frame-grandchild"],
      ],
    );
    assert.deepEqual(
      [...first.parentFrameIds],
      [
        ["same-process-frame", "page-main"],
        ["frame-child", "same-process-frame"],
        ["same-process-inside-child", "frame-child"],
        ["frame-grandchild", "same-process-inside-child"],
      ],
      "frame sessions retain the ancestry needed to render an OOPIF cursor",
    );
    assert.equal(attachCounts.has("foreign-frame"), false);

    invalidateSession("page-main");
    const second = await ensureFrameSessions("page-main");
    assert.deepEqual([...second], [...first]);
    assert.equal(attachCounts.get("frame-child"), 2);
    assert.equal(attachCounts.get("frame-grandchild"), 2);
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("frame session discovery drops an enumerated iframe that disappears before attach", async () => {
  const previous = globalThis.ego;
  let discoveries = 0;
  let staleAttachAttempts = 0;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      let result = {};
      let error;
      if (request.method === "Target.getTargets") {
        discoveries += 1;
        result = {
          targetInfos: [
            { targetId: "page-main", type: "page" },
            {
              targetId: "frame-live",
              type: "iframe",
              parentFrameId: "page-main",
            },
            {
              targetId: "frame-stale",
              type: "iframe",
              parentFrameId: "page-main",
            },
          ],
        };
      } else if (request.method === "Page.getFrameTree") {
        result = {
          frameTree: {
            frame: { id: "page-main" },
            childFrames: [
              { frame: { id: "frame-live" } },
              { frame: { id: "frame-stale" } },
            ],
          },
        };
      } else if (request.method === "Target.attachToTarget") {
        const targetId = request.params.targetId;
        if (targetId === "frame-stale") {
          staleAttachAttempts += 1;
          error = { message: "No target with given id found" };
        } else {
          result = { sessionId: `session:${targetId}` };
        }
      }
      queueMicrotask(() => {
        runtime.onCDPMessage(
          JSON.stringify({
            id: request.id,
            ...(error ? { error } : { result }),
          }),
        );
      });
    },
  };
  globalThis.ego = runtime;

  try {
    invalidateSession();
    const sessions = await ensureFrameSessions("page-main", 1_000);
    assert.deepEqual([...sessions], [["frame-live", "session:frame-live"]]);
    assert.equal(
      discoveries,
      1,
      "a vanished iframe must not restart discovery",
    );
    assert.equal(staleAttachAttempts, 1);
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("frame session discovery fails fast when the page target is gone", async () => {
  const previous = globalThis.ego;
  let attachAttempts = 0;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      let result = {};
      let error;
      if (request.method === "Target.attachToTarget") {
        attachAttempts += 1;
        error = { message: "No target with given id found" };
      }
      queueMicrotask(() => {
        runtime.onCDPMessage(
          JSON.stringify({
            id: request.id,
            ...(error ? { error } : { result }),
          }),
        );
      });
    },
  };
  globalThis.ego = runtime;

  try {
    invalidateSession();
    await assert.rejects(
      () => ensureFrameSessions("page-closed", 500),
      /No target with given id found/,
    );
    assert.equal(attachAttempts, 1);
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("frame session discovery fails fast when the page session is lost", async () => {
  const previous = globalThis.ego;
  let frameTreeAttempts = 0;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      let result = {};
      let error;
      if (request.method === "Target.getTargets") {
        result = { targetInfos: [{ targetId: "page-main", type: "page" }] };
      } else if (request.method === "Page.getFrameTree") {
        frameTreeAttempts += 1;
        error = { message: "Session with given id not found" };
      } else if (request.method === "Target.attachToTarget") {
        result = { sessionId: `session:${request.params.targetId}` };
      }
      queueMicrotask(() => {
        runtime.onCDPMessage(
          JSON.stringify({
            id: request.id,
            ...(error ? { error } : { result }),
          }),
        );
      });
    },
  };
  globalThis.ego = runtime;

  try {
    invalidateSession();
    await assert.rejects(
      () => ensureFrameSessions("page-main", 500),
      /Session with given id not found/,
    );
    assert.equal(frameTreeAttempts, 1);
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("input a plugin presses again after session loss is tracked on the fresh session", async () => {
  const { runWithAbortSignal } = await import("../dist/src/plugin-hooks.js");
  const { heldInputEntries } = await import("../dist/src/browser-runtime.js");
  const previous = globalThis.ego;
  let attachments = 0;
  const runtime = {
    async listTabs() {
      return { tabs: [{ targetId: "page-input", active: true }] };
    },
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      let result = {};
      let error;
      if (request.method === "Target.getTargets") {
        result = { targetInfos: [{ targetId: "page-input", type: "page" }] };
      } else if (request.method === "Target.attachToTarget") {
        attachments += 1;
        result = { sessionId: `s${attachments}` };
      } else if (
        request.method === "Input.dispatchKeyEvent" &&
        request.sessionId === "s1"
      ) {
        error = { message: "Session with given id not found" };
      }
      queueMicrotask(() => {
        runtime.onCDPMessage(
          JSON.stringify({
            id: request.id,
            ...(error ? { error } : { result }),
          }),
        );
      });
    },
  };
  globalThis.ego = runtime;
  try {
    invalidateSession();
    const controller = new AbortController();
    await runWithAbortSignal(controller.signal, () =>
      browserCdp("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Shift",
        code: "ShiftLeft",
      }),
    );
    const held = heldInputEntries(controller.signal);
    assert.equal(held.length, 1, "one press is held");
    assert.equal(held[0][1].sessionId, "s2", "on the fresh session");
    assert.equal(held[0][1].targetId, "page-input");
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("a press by another caller takes the input over from a plugin's cleanup", async () => {
  const { runWithAbortSignal } = await import("../dist/src/plugin-hooks.js");
  const { heldInputEntries } = await import("../dist/src/browser-runtime.js");
  const previous = globalThis.ego;
  let failKeyUp = false;
  const runtime = {
    async listTabs() {
      return { tabs: [{ targetId: "page-owner", active: true }] };
    },
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      let result = {};
      if (request.method === "Target.getTargets") {
        result = { targetInfos: [{ targetId: "page-owner", type: "page" }] };
      } else if (request.method === "Target.attachToTarget") {
        result = { sessionId: "s-owner" };
      }
      const error =
        failKeyUp && request.params?.type === "keyUp"
          ? { message: "keyUp failed" }
          : undefined;
      queueMicrotask(() => {
        runtime.onCDPMessage(
          JSON.stringify({
            id: request.id,
            ...(error ? { error } : { result }),
          }),
        );
      });
    },
  };
  globalThis.ego = runtime;
  try {
    invalidateSession();
    const shift = { type: "keyDown", key: "Shift", code: "ShiftLeft" };
    const plugin = new AbortController();
    await runWithAbortSignal(plugin.signal, () =>
      browserCdp("Input.dispatchKeyEvent", shift),
    );
    assert.equal(heldInputEntries(plugin.signal).length, 1);
    // The Agent presses Shift itself: the plugin's cleanup must not lift it.
    await browserCdp("Input.dispatchKeyEvent", shift);
    assert.deepEqual(heldInputEntries(plugin.signal), []);

    // Same for another plugin's press.
    await runWithAbortSignal(plugin.signal, () =>
      browserCdp("Input.dispatchKeyEvent", shift),
    );
    const other = new AbortController();
    await runWithAbortSignal(other.signal, () =>
      browserCdp("Input.dispatchKeyEvent", shift),
    );
    assert.deepEqual(heldInputEntries(plugin.signal), []);
    assert.equal(heldInputEntries(other.signal).length, 1);

    // The Agent releases a plugin's press and presses again: the plugin's
    // cleanup must not lift the new press either.
    const third = new AbortController();
    await runWithAbortSignal(third.signal, () =>
      browserCdp("Input.dispatchKeyEvent", shift),
    );
    await browserCdp("Input.dispatchKeyEvent", { ...shift, type: "keyUp" });
    assert.deepEqual(heldInputEntries(third.signal), [], "released");
    await browserCdp("Input.dispatchKeyEvent", shift);
    assert.deepEqual(heldInputEntries(third.signal), []);

    // A release that fails leaves the press for the plugin's cleanup.
    const fourth = new AbortController();
    await runWithAbortSignal(fourth.signal, () =>
      browserCdp("Input.dispatchKeyEvent", shift),
    );
    failKeyUp = true;
    await assert.rejects(
      browserCdp("Input.dispatchKeyEvent", { ...shift, type: "keyUp" }),
    );
    assert.equal(heldInputEntries(fourth.signal).length, 1, "still held");
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("network tracking is continuous and does not consume Page events", async () => {
  const previous = globalThis.ego;
  const methods = [];
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      methods.push([request.method, request.sessionId]);
      const result =
        request.method === "Target.attachToTarget"
          ? { sessionId: "session:page-main" }
          : {};
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
  };
  globalThis.ego = runtime;

  try {
    const sessionId = await ensureSession("page-main");
    assert.equal(sessionId, "session:page-main");
    assert.equal(
      methods.filter(([method]) => method === "Network.enable").length,
      1,
      "a Page session starts network tracking before it is returned",
    );

    runtime.onCDPMessage(
      JSON.stringify({
        sessionId,
        method: "Network.requestWillBeSent",
        params: {
          requestId: "favicon-without-terminal-event",
          request: { url: "https://example.com/favicon.ico" },
        },
      }),
    );
    assert.equal(
      networkActivity([sessionId]).inflight,
      0,
      "favicon traffic must not keep a Page from reaching network idle",
    );
    assert.deepEqual(
      drainPageEvents(sessionId).map((event) => event.method),
      ["Network.requestWillBeSent"],
      "ignoring favicon activity for idle does not hide its public event",
    );

    runtime.onCDPMessage(
      JSON.stringify({
        sessionId,
        method: "Network.requestWillBeSent",
        params: {
          requestId: "favicon-without-terminal-event",
          redirectResponse: { status: 302 },
          request: { url: "https://example.com/assets/icon.png" },
        },
      }),
    );
    assert.equal(
      networkActivity([sessionId]).inflight,
      0,
      "a redirected favicon stays excluded for its entire request chain",
    );
    assert.deepEqual(
      drainPageEvents(sessionId).map((event) => event.method),
      ["Network.requestWillBeSent"],
      "excluding a favicon redirect does not hide its public event",
    );

    runtime.onCDPMessage(
      JSON.stringify({
        sessionId,
        method: "Network.loadingFinished",
        params: { requestId: "favicon-without-terminal-event" },
      }),
    );
    drainPageEvents(sessionId);
    runtime.onCDPMessage(
      JSON.stringify({
        sessionId,
        method: "Network.requestWillBeSent",
        params: {
          requestId: "favicon-without-terminal-event",
          request: { url: "https://example.com/api/data" },
        },
      }),
    );
    assert.equal(
      networkActivity([sessionId]).inflight,
      1,
      "a favicon request id is released when a terminal event arrives",
    );
    runtime.onCDPMessage(
      JSON.stringify({
        sessionId,
        method: "Network.loadingFinished",
        params: { requestId: "favicon-without-terminal-event" },
      }),
    );
    drainPageEvents(sessionId);

    runtime.onCDPMessage(
      JSON.stringify({
        sessionId,
        method: "Runtime.consoleAPICalled",
        params: { value: "keep me" },
      }),
    );
    runtime.onCDPMessage(
      JSON.stringify({
        sessionId,
        method: "Network.requestWillBeSent",
        params: { requestId: "slow-request" },
      }),
    );

    assert.deepEqual(networkActivity([sessionId]).inflight, 1);
    await ensureNetworkTracking([sessionId]);
    assert.equal(
      methods.filter(([method]) => method === "Network.enable").length,
      1,
      "ensuring an initialized tracker is idempotent",
    );
    assert.deepEqual(
      drainPageEvents(sessionId).map((event) => event.method),
      ["Runtime.consoleAPICalled", "Network.requestWillBeSent"],
      "reading tracker state leaves the public Page event queue intact",
    );

    runtime.onCDPMessage(
      JSON.stringify({
        sessionId,
        method: "Network.loadingFinished",
        params: { requestId: "slow-request" },
      }),
    );
    assert.equal(networkActivity([sessionId]).inflight, 0);

    await browserCdp("Network.disable", {}, sessionId);
    runtime.onCDPMessage(
      JSON.stringify({
        sessionId,
        method: "Network.loadingFinished",
        params: { requestId: "late-after-disable" },
      }),
    );
    assert.equal(
      networkActivity([sessionId]).tracking,
      false,
      "a late event after Network.disable must not resurrect tracking",
    );
    await ensureNetworkTracking([sessionId]);
    assert.equal(
      methods.filter(([method]) => method === "Network.enable").length,
      2,
      "the next sensitive operation must restore disabled tracking",
    );
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("a committed navigation releases requests orphaned by the replaced document", async () => {
  const previous = globalThis.ego;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      const result =
        request.method === "Target.attachToTarget"
          ? { sessionId: "session:page-main" }
          : {};
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
  };
  globalThis.ego = runtime;
  const emit = (sessionId, method, params) =>
    runtime.onCDPMessage(JSON.stringify({ sessionId, method, params }));
  const request = (sessionId, requestId, frameId, loaderId, type, url) =>
    emit(sessionId, "Network.requestWillBeSent", {
      requestId,
      frameId,
      loaderId,
      type,
      request: { url },
    });

  try {
    const mainSession = await ensureSession("page-main");
    emit(mainSession, "Target.attachedToTarget", {
      sessionId: "session:frame-oopif",
      targetInfo: { targetId: "frame-oopif", type: "iframe" },
      waitingForDebugger: false,
    });
    await new Promise((resolve) => setImmediate(resolve));
    const sessions = [mainSession, "session:frame-oopif"];

    request(mainSession, "L1", "page-main", "L1", "Document", "https://a/");
    emit(mainSession, "Network.loadingFinished", { requestId: "L1" });
    // An extension stylesheet answered but never finished before navigation.
    request(
      mainSession,
      "old-css",
      "page-main",
      "L1",
      "Stylesheet",
      "chrome-extension://ext/normalize.css",
    );
    emit(mainSession, "Network.responseReceived", { requestId: "old-css" });
    request(mainSession, "no-loader", "page-main", undefined, "Other", "x:");
    request(mainSession, "sibling", "same-process-child", "C1", "Script", "s");
    request(
      "session:frame-oopif",
      "oopif-xhr",
      "frame-oopif",
      "O1",
      "XHR",
      "https://b/api",
    );
    // The new document's navigation request starts before it commits.
    request(mainSession, "L2", "page-main", "L2", "Document", "https://a/2");
    assert.equal(
      networkActivity(sessions).inflight,
      5,
      "a navigation that has not committed releases nothing",
    );

    emit(mainSession, "Page.frameNavigated", {
      frame: { id: "page-main", loaderId: "L2", url: "https://a/2" },
      type: "Navigation",
    });
    request(mainSession, "new-css", "page-main", "L2", "Stylesheet", "c.css");
    assert.deepEqual(
      networkActivity(sessions).pendingRequests.sort(),
      [
        "Document https://a/2",
        "Other x:",
        "Script s",
        "Stylesheet c.css",
        "XHR https://b/api",
      ],
      "only the replaced document's requests in that frame are released",
    );

    for (const requestId of [
      "L2",
      "new-css",
      "no-loader",
      "sibling",
      "oopif-xhr",
    ]) {
      emit(
        requestId === "oopif-xhr" ? "session:frame-oopif" : mainSession,
        "Network.loadingFinished",
        { requestId },
      );
    }
    assert.equal(networkActivity(sessions).inflight, 0);
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("Page network sessions include only its known OOPIF descendants", async () => {
  const previous = globalThis.ego;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      let result = {};
      if (request.method === "Target.getTargets") {
        result = {
          targetInfos: [
            { targetId: "page-main", type: "page" },
            {
              targetId: "frame-child",
              type: "iframe",
              parentFrameId: "page-main",
            },
            {
              targetId: "foreign-frame",
              type: "iframe",
              parentFrameId: "foreign-page",
            },
          ],
        };
      } else if (request.method === "Page.getFrameTree") {
        result = {
          frameTree: {
            frame: { id: "page-main" },
            childFrames: [{ frame: { id: "frame-child" } }],
          },
        };
      } else if (request.method === "Target.attachToTarget") {
        result = { sessionId: `session:${request.params.targetId}` };
      }
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
  };
  globalThis.ego = runtime;

  try {
    const mainSessionId = await ensureSession("page-main");
    assert.deepEqual(await pageNetworkSessions(mainSessionId), [
      "session:page-main",
      "session:frame-child",
    ]);
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("a live auto-attached OOPIF survives a temporarily incomplete frame tree", async () => {
  const previous = globalThis.ego;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      let result = {};
      if (request.method === "Target.getTargets") {
        result = {
          targetInfos: [
            { targetId: "page-main", type: "page" },
            {
              targetId: "frame-child",
              type: "iframe",
              parentFrameId: "same-process-parent",
            },
          ],
        };
      } else if (request.method === "Page.getFrameTree") {
        // Target and frame-tree snapshots are not atomic. The target can be
        // visible one protocol turn before its parent frame appears here.
        result = { frameTree: { frame: { id: "page-main" } } };
      } else if (request.method === "Target.attachToTarget") {
        result = { sessionId: `session:${request.params.targetId}` };
      }
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
  };
  globalThis.ego = runtime;

  try {
    const mainSessionId = await ensureSession("page-main");
    runtime.onCDPMessage(
      JSON.stringify({
        sessionId: mainSessionId,
        method: "Target.attachedToTarget",
        params: {
          sessionId: "session:frame-child",
          targetInfo: {
            targetId: "frame-child",
            type: "iframe",
            parentFrameId: "same-process-parent",
          },
          waitingForDebugger: true,
        },
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(await pageNetworkSessions(mainSessionId), [
      "session:page-main",
      "session:frame-child",
    ]);
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("Page network session discovery honors its transport timeout", async () => {
  const previous = globalThis.ego;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      if (request.method === "Target.getTargets") return;
      const result =
        request.method === "Target.attachToTarget"
          ? { sessionId: `session:${request.params.targetId}` }
          : {};
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
  };
  globalThis.ego = runtime;

  try {
    const mainSessionId = await ensureSession("page-main");
    await assert.rejects(
      () => pageNetworkSessions(mainSessionId, 10),
      (error) => {
        assert(error instanceof CdpRequestTimeoutError);
        assert.equal(error.method, "Target.getTargets");
        assert(error.timeoutMs > 0 && error.timeoutMs <= 10);
        return true;
      },
    );
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("cleanup sent after a plugin was cancelled waits briefly, not the full timeout", async () => {
  const previous = globalThis.ego;
  // The renderer never answers.
  globalThis.ego = { sendCDPMessage() {} };
  try {
    const controller = new AbortController();
    controller.abort(new Error("plugin cancelled"));
    const startedAt = performance.now();
    await assert.rejects(
      runWithAbortSignal(controller.signal, () =>
        browserCdp(
          "Runtime.releaseObject",
          { objectId: "o-1" },
          "session:page",
          15_000,
        ),
      ),
      (error) => {
        assert(error instanceof CdpRequestTimeoutError);
        assert.equal(error.method, "Runtime.releaseObject");
        assert.equal(error.timeoutMs, 1000);
        return true;
      },
    );
    assert(performance.now() - startedAt < 1500);
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("a shorter network-tracking waiter does not cancel shared initialization", async () => {
  const previous = globalThis.ego;
  let delayedNetworkEnable;
  const methods = [];
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      methods.push([request.method, request.sessionId]);
      let result = {};
      if (request.method === "Target.attachToTarget") {
        result = { sessionId: `session:${request.params.targetId}` };
      } else if (request.method === "Target.getTargets") {
        result = {
          targetInfos: [
            { targetId: "page-main", type: "page" },
            {
              targetId: "frame-child",
              type: "iframe",
              parentFrameId: "page-main",
            },
          ],
        };
      } else if (request.method === "Page.getFrameTree") {
        result = {
          frameTree: {
            frame: { id: "page-main" },
            childFrames: [
              { frame: { id: "frame-child", parentId: "page-main" } },
            ],
          },
        };
      }
      const respond = () => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      };
      if (
        request.method === "Network.enable" &&
        request.sessionId === "session:frame-child"
      ) {
        delayedNetworkEnable = respond;
        setTimeout(respond, 80);
        return;
      }
      queueMicrotask(respond);
    },
  };
  globalThis.ego = runtime;

  try {
    const mainSessionId = await ensureSession("page-main");
    runtime.onCDPMessage(
      JSON.stringify({
        sessionId: mainSessionId,
        method: "Target.attachedToTarget",
        params: {
          sessionId: "session:frame-child",
          targetInfo: {
            targetId: "frame-child",
            type: "iframe",
            parentFrameId: "page-main",
          },
          waitingForDebugger: false,
        },
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));

    const discoveryStartedAt = performance.now();
    assert.deepEqual(await pageNetworkSessions(mainSessionId, 10), [
      "session:page-main",
      "session:frame-child",
    ]);
    assert(
      performance.now() - discoveryStartedAt < 60,
      "best-effort initialization must stay inside discovery's budget",
    );

    const startedAt = performance.now();
    await assert.rejects(
      () => ensureNetworkTracking(["session:frame-child"], 10),
      (error) => {
        assert(error instanceof CdpRequestTimeoutError);
        assert.equal(error.method, "Network.enable");
        assert.equal(error.timeoutMs, 10);
        return true;
      },
    );
    assert(
      performance.now() - startedAt < 60,
      "the short waiter must honor its own budget",
    );
    assert.equal(typeof delayedNetworkEnable, "function");
    assert.equal(
      methods.filter(
        ([method, sessionId]) =>
          method === "Network.enable" && sessionId === "session:frame-child",
      ).length,
      1,
      "the short waiter must reuse the existing Network.enable request",
    );

    await new Promise((resolve) => setTimeout(resolve, 90));
    await ensureNetworkTracking(["session:frame-child"], 10);
    assert.equal(
      methods.filter(
        ([method, sessionId]) =>
          method === "Network.enable" && sessionId === "session:frame-child",
      ).length,
      1,
      "the shared request still completes for later callers",
    );
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("a shorter session waiter does not cancel shared auto-attach initialization", async () => {
  const previous = globalThis.ego;
  const methods = [];
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      methods.push([request.method, request.sessionId]);
      let result = {};
      if (request.method === "Target.attachToTarget") {
        result = { sessionId: `session:${request.params.targetId}` };
      } else if (request.method === "Target.getTargets") {
        result = {
          targetInfos: [
            { targetId: "page-main", type: "page" },
            {
              targetId: "frame-child",
              type: "iframe",
              parentFrameId: "page-main",
            },
          ],
        };
      } else if (request.method === "Page.getFrameTree") {
        result = {
          frameTree: {
            frame: { id: "page-main" },
            childFrames: [
              { frame: { id: "frame-child", parentId: "page-main" } },
            ],
          },
        };
      }
      const respond = () => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      };
      if (
        request.method === "Target.setAutoAttach" &&
        request.sessionId === "session:frame-child"
      ) {
        setTimeout(respond, 80);
        return;
      }
      queueMicrotask(respond);
    },
  };
  globalThis.ego = runtime;

  try {
    const mainSessionId = await ensureSession("page-main");
    runtime.onCDPMessage(
      JSON.stringify({
        sessionId: mainSessionId,
        method: "Target.attachedToTarget",
        params: {
          sessionId: "session:frame-child",
          targetInfo: {
            targetId: "frame-child",
            type: "iframe",
            parentFrameId: "page-main",
          },
          waitingForDebugger: false,
        },
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));

    const discoveryStartedAt = performance.now();
    assert.deepEqual(await pageNetworkSessions(mainSessionId, 10), [
      "session:page-main",
      "session:frame-child",
    ]);
    assert(
      performance.now() - discoveryStartedAt < 60,
      "shared auto-attach must stay inside discovery's budget",
    );

    const startedAt = performance.now();
    assert.equal(await ensureSession("frame-child", 10), "session:frame-child");
    assert(
      performance.now() - startedAt < 60,
      "best-effort auto-attach must not outlive the session wait budget",
    );
    assert.equal(
      methods.filter(
        ([method, sessionId]) =>
          method === "Target.setAutoAttach" &&
          sessionId === "session:frame-child",
      ).length,
      1,
      "the short waiter must reuse the existing auto-attach request",
    );

    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(await ensureSession("frame-child", 10), "session:frame-child");
    assert.equal(
      methods.filter(
        ([method, sessionId]) =>
          method === "Target.setAutoAttach" &&
          sessionId === "session:frame-child",
      ).length,
      1,
      "the shared auto-attach request still completes for later callers",
    );
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("an OOPIF document request can finish in its child session", async () => {
  const previous = globalThis.ego;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      let result = {};
      if (request.method === "Target.getTargets") {
        result = {
          targetInfos: [
            { targetId: "page-main", type: "page" },
            {
              targetId: "frame-child",
              type: "iframe",
              parentFrameId: "page-main",
              url: "https://frame.example/",
            },
          ],
        };
      } else if (request.method === "Page.getFrameTree") {
        result = {
          frameTree: {
            frame: { id: "page-main" },
            childFrames: [{ frame: { id: "frame-child" } }],
          },
        };
      } else if (request.method === "Target.attachToTarget") {
        result = { sessionId: `session:${request.params.targetId}` };
      } else if (request.method === "Runtime.evaluate") {
        result = { result: { value: "loading" } };
      }
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
    emit(sessionId, method, params) {
      runtime.onCDPMessage(JSON.stringify({ sessionId, method, params }));
    },
  };
  globalThis.ego = runtime;

  try {
    const mainSession = await ensureSession("page-main");
    const foreignSession = await ensureSession("page-foreign");
    runtime.emit(mainSession, "Network.requestWillBeSent", {
      requestId: "document-request",
      frameId: "frame-child",
      loaderId: "document-request",
      type: "Document",
      request: { url: "https://frame.example/" },
    });
    runtime.emit(foreignSession, "Network.requestWillBeSent", {
      requestId: "document-request",
      frameId: "foreign-frame",
      loaderId: "document-request",
      type: "Document",
      request: { url: "https://foreign.example/" },
    });

    const sessions = await pageNetworkSessions(mainSession);
    runtime.emit("session:frame-child", "Network.loadingFinished", {
      requestId: "document-request",
    });

    assert.equal(networkActivity(sessions).inflight, 0);
    assert.equal(
      networkActivity([foreignSession]).inflight,
      1,
      "a terminal event must not clear an unrelated Page's request",
    );

    runtime.emit(mainSession, "Network.requestWillBeSent", {
      requestId: "reattached-document",
      frameId: "frame-child",
      loaderId: "reattached-document",
      type: "Document",
    });
    await pageNetworkSessions(mainSession);
    runtime.emit(mainSession, "Target.targetDestroyed", {
      targetId: "frame-child",
    });
    assert.equal(
      networkActivity([mainSession]).tracking,
      true,
      "destroying an OOPIF must not detach its parent Page session",
    );
    assert.equal(
      networkActivity([mainSession]).inflight,
      0,
      "destroying a reattached OOPIF removes its migrated document request",
    );
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("a cancelled plugin stops waiting for shared network tracking", async () => {
  const previous = globalThis.ego;
  let releaseNetworkEnable;
  const methods = [];
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      methods.push([request.method, request.sessionId]);
      let result = {};
      if (request.method === "Target.attachToTarget") {
        result = { sessionId: `session:${request.params.targetId}` };
      } else if (request.method === "Target.getTargets") {
        result = { targetInfos: [{ targetId: "page-main", type: "page" }] };
      }
      const respond = () => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      };
      if (
        request.method === "Network.enable" &&
        request.sessionId === "session:frame-child"
      ) {
        // Held, like a Page whose pending navigation has not committed.
        releaseNetworkEnable = respond;
        return;
      }
      queueMicrotask(respond);
    },
  };
  globalThis.ego = runtime;

  try {
    const mainSessionId = await ensureSession("page-main");
    runtime.onCDPMessage(
      JSON.stringify({
        sessionId: mainSessionId,
        method: "Target.attachedToTarget",
        params: {
          sessionId: "session:frame-child",
          targetInfo: {
            targetId: "frame-child",
            type: "iframe",
            parentFrameId: "page-main",
          },
          waitingForDebugger: false,
        },
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(typeof releaseNetworkEnable, "function");

    // A plugin waits with a long budget, then times out and is cancelled.
    const controller = new AbortController();
    const reason = new Error("plugin cancelled");
    const waiting = runWithAbortSignal(controller.signal, () =>
      ensureNetworkTracking(["session:frame-child"], 5_000),
    );
    const startedAt = performance.now();
    setTimeout(() => controller.abort(reason), 10);
    await assert.rejects(waiting, (error) => error === reason);
    assert(
      performance.now() - startedAt < 200,
      "cancellation must end the wait, not the 5 s budget",
    );

    // The shared request keeps running and completes for later callers.
    releaseNetworkEnable();
    await ensureNetworkTracking(["session:frame-child"], 100);
    assert.equal(
      methods.filter(
        ([method, sessionId]) =>
          method === "Network.enable" && sessionId === "session:frame-child",
      ).length,
      1,
    );
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("auto-attached OOPIFs are instrumented and resumed without waiting for Network.enable", async () => {
  const previous = globalThis.ego;
  const sent = [];
  let delayedChildNetworkEnable;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      sent.push(request);
      if (
        request.method === "Network.enable" &&
        request.sessionId === "session:frame-child"
      ) {
        delayedChildNetworkEnable = request;
        return;
      }
      queueMicrotask(() => {
        if (
          request.method === "Target.setAutoAttach" &&
          request.sessionId === "session:page-main"
        ) {
          runtime.onCDPMessage(
            JSON.stringify({
              sessionId: "session:page-main",
              method: "Network.requestWillBeSent",
              params: {
                requestId: "oopif-document",
                frameId: "frame-child",
                loaderId: "oopif-document",
                type: "Document",
              },
            }),
          );
          runtime.onCDPMessage(
            JSON.stringify({
              sessionId: "session:page-main",
              method: "Target.attachedToTarget",
              params: {
                sessionId: "session:frame-child",
                targetInfo: {
                  targetId: "frame-child",
                  type: "iframe",
                  parentFrameId: "same-process-parent",
                },
                waitingForDebugger: true,
              },
            }),
          );
        }
        const result =
          request.method === "Target.attachToTarget"
            ? { sessionId: `session:${request.params.targetId}` }
            : {};
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
        if (
          request.method === "Runtime.runIfWaitingForDebugger" &&
          request.sessionId === "session:frame-child" &&
          delayedChildNetworkEnable
        ) {
          runtime.onCDPMessage(
            JSON.stringify({ id: delayedChildNetworkEnable.id, result: {} }),
          );
          delayedChildNetworkEnable = undefined;
        }
      });
    },
  };
  globalThis.ego = runtime;

  try {
    await ensureSession("page-main");
    await new Promise((resolve) => setImmediate(resolve));

    const mainAutoAttach = sent.find(
      (request) =>
        request.method === "Target.setAutoAttach" &&
        request.sessionId === "session:page-main",
    );
    assert.equal(mainAutoAttach?.params?.autoAttach, true);
    assert.equal(mainAutoAttach?.params?.waitForDebuggerOnStart, true);
    assert.equal(mainAutoAttach?.params?.flatten, true);

    const childNetworkIndex = sent.findIndex(
      (request) =>
        request.method === "Network.enable" &&
        request.sessionId === "session:frame-child",
    );
    const childResumeIndex = sent.findIndex(
      (request) =>
        request.method === "Runtime.runIfWaitingForDebugger" &&
        request.sessionId === "session:frame-child",
    );
    assert.ok(childNetworkIndex >= 0, "the child Network domain is enabled");
    assert.ok(childResumeIndex >= 0, "the paused child is resumed");
    assert.ok(
      childNetworkIndex < childResumeIndex,
      "Network.enable is sent before the child resumes",
    );
    const childAutomationIndex = sent.findIndex(
      (request) =>
        request.method === "egoAutomated.enable" &&
        request.sessionId === "session:frame-child",
    );
    assert.ok(
      childAutomationIndex >= 0 && childAutomationIndex < childNetworkIndex,
      "automation hooks are the first command on the child session",
    );
    assert.equal(
      sent.filter((request) => request.method === "egoAutomated.enable").length,
      2,
      "the page and the OOPIF session each enable automation hooks once",
    );
    assert.equal(
      delayedChildNetworkEnable,
      undefined,
      "resuming does not await the Network.enable response",
    );
    assert.equal(
      networkActivity(["session:page-main"]).inflight,
      1,
      "a migrated request stays counted for the parent until the child is enumerated",
    );
    assert.equal(
      networkActivity(["session:page-main", "session:frame-child"]).inflight,
      1,
      "enabling the child Network domain preserves the migrated request",
    );
    runtime.onCDPMessage(
      JSON.stringify({
        sessionId: "session:frame-child",
        method: "Network.loadingFinished",
        params: { requestId: "oopif-document" },
      }),
    );
    assert.equal(
      networkActivity(["session:page-main", "session:frame-child"]).inflight,
      0,
    );
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("automation hooks are enabled once per session and tolerate older browsers", async () => {
  const previous = globalThis.ego;
  const sent = [];
  let attachCount = 0;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      sent.push(request);
      queueMicrotask(() => {
        if (request.method === "egoAutomated.enable") {
          // Browsers without the Ego automation domain reject the command.
          runtime.onCDPMessage(
            JSON.stringify({
              id: request.id,
              error: {
                code: -32601,
                message: "'egoAutomated.enable' wasn't found",
              },
            }),
          );
          return;
        }
        const result =
          request.method === "Target.attachToTarget"
            ? {
                sessionId: `session:${request.params.targetId}:${++attachCount}`,
              }
            : {};
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
  };
  globalThis.ego = runtime;
  const automationSessions = () =>
    sent
      .filter((request) => request.method === "egoAutomated.enable")
      .map((request) => request.sessionId);

  try {
    const sessionId = await ensureSession("page-main");
    await ensureSession("page-main");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(automationSessions(), [sessionId]);
    assert.equal(
      sent.findIndex((request) => request.sessionId === sessionId),
      sent.findIndex((request) => request.method === "egoAutomated.enable"),
      "automation hooks are the first command on the session",
    );

    // Scripts that attach their own session, such as js(expr, targetId),
    // get the hooks before their first command too.
    const attached = await browserCdp("Target.attachToTarget", {
      targetId: "frame-child",
      flatten: true,
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(automationSessions(), [
      sessionId,
      attached.result.sessionId,
    ]);
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

for (const targetType of ["worker", "worklet", "shared_worker"]) {
  test(`${targetType} targets are auto-attached, resumed, then detached`, async () => {
    const previous = globalThis.ego;
    const sent = [];
    const runtime = {
      sendCDPMessage(payload) {
        const request = JSON.parse(payload);
        sent.push(request);
        const result =
          request.method === "Target.attachToTarget"
            ? { sessionId: "session:page-main" }
            : {};
        queueMicrotask(() => {
          runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
        });
      },
    };
    globalThis.ego = runtime;

    try {
      const mainSessionId = await ensureSession("page-main");
      const autoAttach = sent.find(
        (request) =>
          request.method === "Target.setAutoAttach" &&
          request.sessionId === mainSessionId,
      );
      // No catch-all exclude: ego lite pauses excluded targets without
      // attaching them, which leaves them paused forever.
      assert.deepEqual(autoAttach?.params?.filter, [{}]);

      runtime.onCDPMessage(
        JSON.stringify({
          sessionId: mainSessionId,
          method: "Target.attachedToTarget",
          params: {
            sessionId: "session:child",
            targetInfo: {
              targetId: "child",
              type: targetType,
              parentId: "page-main",
            },
            waitingForDebugger: true,
          },
        }),
      );
      await new Promise((resolve) => setImmediate(resolve));

      const resumeIndex = sent.findIndex(
        (request) =>
          request.method === "Runtime.runIfWaitingForDebugger" &&
          request.sessionId === "session:child",
      );
      const detachIndex = sent.findIndex(
        (request) =>
          request.method === "Target.detachFromTarget" &&
          request.params?.sessionId === "session:child",
      );
      assert.ok(resumeIndex >= 0, "a target paused by auto-attach is resumed");
      assert.ok(
        detachIndex > resumeIndex,
        "the session is detached only after the resume was answered",
      );
      assert.equal(sent[detachIndex].sessionId, mainSessionId);
      assert.equal(
        sent.some(
          (request) =>
            request.sessionId === "session:child" &&
            request.method !== "Runtime.runIfWaitingForDebugger",
        ),
        false,
        "the harness must not drive a non-frame target",
      );
    } finally {
      invalidateSession();
      if (previous === undefined) delete globalThis.ego;
      else globalThis.ego = previous;
    }
  });
}

test("explicitly attached pages are never released as related targets", async () => {
  const previous = globalThis.ego;
  const sent = [];
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      sent.push(request);
      const result =
        request.method === "Target.attachToTarget"
          ? { sessionId: "session:page-main" }
          : {};
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
  };
  globalThis.ego = runtime;

  try {
    const mainSessionId = await ensureSession("page-main");
    // A browser-level Target.attachToTarget also emits attachedToTarget, with
    // no owning session.
    runtime.onCDPMessage(
      JSON.stringify({
        method: "Target.attachedToTarget",
        params: {
          sessionId: mainSessionId,
          targetInfo: { targetId: "page-main", type: "page" },
          waitingForDebugger: false,
        },
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(
      sent.some((request) => request.method === "Target.detachFromTarget"),
      false,
    );
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

// Gap A: ensureSession() calls the raw listTabs binding to attach a session.
// When the task is blocked it returns { error, error_code }; the result must
// surface the ego-browser-owned wording for the code (not the native error
// message) and carry error_code, instead of throwing the bare native error message.
test("browserCdp surfaces the owned message and error_code when ensureSession is blocked", async () => {
  globalThis.ego = {
    async listTabs() {
      return {
        error: "Task space 10 is not assigned to an agent.",
        error_code: "EGO_TASK_SPACE_INACTIVE",
      };
    },
  };
  try {
    await assert.rejects(
      () => browserCdp("Runtime.evaluate", {}, undefined, 1000),
      (err) => {
        assert.equal(err.error_code, "EGO_TASK_SPACE_INACTIVE");
        // Owned guidance block, not the native "Task space 10 ..." text.
        assert.match(err.message, /claimTaskSpace\(name\)/);
        assert.doesNotMatch(err.message, /\b10\b/);
        return true;
      },
    );
  } finally {
    delete globalThis.ego;
  }
});

// Gap B: a raw CDP send that fails locally is reported through
// ego.onSendCDPMessageError, not as a CDP response. Without wiring the request
// would hang until the 15s timeout; wired, it rejects immediately with the
// owned message and error_code.
test("browserCdp rejects the in-flight request via onSendCDPMessageError", async () => {
  globalThis.ego = {
    sendCDPMessage() {
      // The binding delivers the failure asynchronously through the event loop.
      queueMicrotask(() =>
        globalThis.ego.onSendCDPMessageError(
          "native reconstructed text",
          "EGO_TASK_SPACE_INACTIVE",
        ),
      );
    },
  };
  try {
    await assert.rejects(
      // Browser-level method skips ensureSession; short timeout bounds a regression.
      () => browserCdp("Browser.getVersion", {}, undefined, 1000),
      (err) => {
        assert.equal(err.error_code, "EGO_TASK_SPACE_INACTIVE");
        // Owned guidance block, not the native reconstructed text.
        assert.match(err.message, /claimTaskSpace\(name\)/);
        assert.doesNotMatch(err.message, /native reconstructed text/);
        return true;
      },
    );
  } finally {
    delete globalThis.ego;
  }
});

test("a non-user-control CDP failure does not run the permission probe", async () => {
  const previous = globalThis.ego;
  let probes = 0;
  const runtime = {
    async setAgentTaskState() {
      probes += 1;
      return undefined;
    },
    sendCDPMessage() {
      queueMicrotask(() => {
        runtime.onSendCDPMessageError(
          "The task space is inactive.",
          "EGO_TASK_SPACE_INACTIVE",
        );
      });
    },
  };
  globalThis.ego = runtime;

  try {
    await assert.rejects(
      () => browserCdp("Browser.getVersion", {}, undefined, 1000),
      (error) => {
        assert.equal(error.error_code, "EGO_TASK_SPACE_INACTIVE");
        assert.match(error.message, /no longer assigned to the agent/);
        return true;
      },
    );
    assert.equal(probes, 0);
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("a user-control CDP failure probes the native permission reason before rejecting", async () => {
  const previous = globalThis.ego;
  let probes = 0;
  const runtime = {
    async setAgentTaskState() {
      probes += 1;
      return {
        error: "microphone",
        error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
      };
    },
    sendCDPMessage() {
      queueMicrotask(() => {
        runtime.onSendCDPMessageError(
          "The task is under user control.",
          "EGO_TASK_SPACE_USER_IN_CONTROL",
        );
      });
    },
  };
  globalThis.ego = runtime;

  try {
    await assert.rejects(
      () => browserCdp("Browser.getVersion", {}, undefined, 1000),
      (error) => {
        assert.equal(error.error_code, "EGO_TASK_SPACE_USER_IN_CONTROL");
        assert.match(error.message, /microphone access/);
        return true;
      },
    );
    assert.equal(probes, 1);
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("concurrent user-control CDP failures share one permission probe", async () => {
  const previous = globalThis.ego;
  let probes = 0;
  let finishProbe;
  const runtime = {
    setAgentTaskState() {
      probes += 1;
      return new Promise((resolve) => {
        finishProbe = resolve;
      });
    },
    sendCDPMessage() {
      queueMicrotask(() => {
        runtime.onSendCDPMessageError(
          "The task is under user control.",
          "EGO_TASK_SPACE_USER_IN_CONTROL",
        );
      });
    },
  };
  globalThis.ego = runtime;

  try {
    const requests = [
      browserCdp("Browser.getVersion", {}, undefined, 1000),
      browserCdp("Browser.getBrowserCommandLine", {}, undefined, 1000),
    ];
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(probes, 1);
    finishProbe({
      error: "camera",
      error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
    });
    const results = await Promise.allSettled(requests);
    assert.deepEqual(
      results.map((result) => result.status),
      ["rejected", "rejected"],
    );
    for (const result of results) {
      assert.match(result.reason.message, /camera access/);
    }
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("a failed permission probe falls back to generic user-control guidance", async () => {
  const previous = globalThis.ego;
  const runtime = {
    async setAgentTaskState() {
      throw new Error("probe transport failed");
    },
    sendCDPMessage() {
      queueMicrotask(() => {
        runtime.onSendCDPMessageError(
          "The task is under user control.",
          "EGO_TASK_SPACE_USER_IN_CONTROL",
        );
      });
    },
  };
  globalThis.ego = runtime;

  try {
    await assert.rejects(
      () => browserCdp("Browser.getVersion", {}, undefined, 1000),
      (error) => {
        assert.match(
          error.message,
          /Control of this task space is with the user/,
        );
        assert.doesNotMatch(error.message, /probe transport failed/);
        return true;
      },
    );
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("a recovered probe allows a later takeover to be detected", async () => {
  const previous = globalThis.ego;
  let probes = 0;
  const runtime = {
    async setAgentTaskState() {
      probes += 1;
      if (probes === 1) return undefined;
      return {
        error: "location",
        error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
      };
    },
    sendCDPMessage() {
      queueMicrotask(() => {
        runtime.onSendCDPMessageError(
          "The task is under user control.",
          "EGO_TASK_SPACE_USER_IN_CONTROL",
        );
      });
    },
  };
  globalThis.ego = runtime;

  try {
    await assert.rejects(
      () => browserCdp("Browser.getVersion", {}, undefined, 1000),
      /The task is under user control/,
    );
    await assert.rejects(
      () => browserCdp("Browser.getVersion", {}, undefined, 1000),
      /location access/,
    );
    assert.equal(probes, 2);
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("CDP events are drained only by the target session that received them", async () => {
  const previous = globalThis.ego;
  let nextSession = 1;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      const result =
        request.method === "Target.attachToTarget"
          ? { sessionId: `session-${nextSession++}` }
          : {};
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
    emit(sessionId, method, params = {}) {
      runtime.onCDPMessage(JSON.stringify({ sessionId, method, params }));
    },
  };
  globalThis.ego = runtime;

  try {
    const attachedA = await browserCdp("Target.attachToTarget", {
      targetId: "target-a",
      flatten: true,
    });
    const attachedB = await browserCdp("Target.attachToTarget", {
      targetId: "target-b",
      flatten: true,
    });
    const sessionA = attachedA.result.sessionId;
    const sessionB = attachedB.result.sessionId;

    runtime.emit(sessionA, "Network.requestWillBeSent", {
      requestId: "request-a",
    });

    assert.deepEqual(
      drainBrowserEvents(sessionB),
      [],
      "target B must not consume target A events",
    );
    assert.deepEqual(
      drainBrowserEvents(sessionA).map((event) => event.params.requestId),
      ["request-a"],
      "target A retains its own event queue",
    );
  } finally {
    if (previous === undefined) {
      delete globalThis.ego;
    } else {
      globalThis.ego = previous;
    }
  }
});

test("a JavaScript dialog interrupts the blocked Page input command", async () => {
  const previous = globalThis.ego;
  let sessionId;
  let pendingDisableRequestId;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      if (request.method === "Target.attachToTarget") {
        sessionId = "session-dialog";
        queueMicrotask(() => {
          runtime.onCDPMessage(
            JSON.stringify({ id: request.id, result: { sessionId } }),
          );
        });
        return;
      }
      if (request.method === "Page.enable") {
        queueMicrotask(() => {
          runtime.onCDPMessage(JSON.stringify({ id: request.id, result: {} }));
        });
        return;
      }
      if (request.method === "Page.setInterceptFileChooserDialog") {
        if (request.params.enabled) {
          queueMicrotask(() => {
            runtime.onCDPMessage(
              JSON.stringify({ id: request.id, result: {} }),
            );
          });
        } else {
          pendingDisableRequestId = request.id;
        }
        return;
      }
      if (request.method === "Input.dispatchMouseEvent") {
        // Chromium keeps this request pending until the modal dialog closes.
        queueMicrotask(() => {
          runtime.onCDPMessage(
            JSON.stringify({
              sessionId,
              method: "Page.javascriptDialogOpening",
              params: {
                type: "alert",
                message: "Confirm action",
                url: "https://example.test/dialog",
              },
            }),
          );
        });
      }
    },
  };
  globalThis.ego = runtime;

  try {
    const attached = await browserCdp("Target.attachToTarget", {
      targetId: "target-dialog",
      flatten: true,
    });
    await browserCdp("Page.enable", {}, attached.result.sessionId);
    const fileChooser = prepareFileChooser(attached.result.sessionId, {
      timeoutMs: 1_000,
      cancel: true,
    });
    await fileChooser.ready;

    await assert.rejects(
      () =>
        browserCdp(
          "Input.dispatchMouseEvent",
          { type: "mouseReleased", x: 10, y: 10 },
          attached.result.sessionId,
          100,
        ),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_DIALOG_OPENED");
        assert.deepEqual(error.dialog, {
          type: "alert",
          message: "Confirm action",
          url: "https://example.test/dialog",
        });
        return true;
      },
    );

    await assert.rejects(
      () =>
        browserCdp(
          "Runtime.releaseObject",
          { objectId: "element-1" },
          attached.result.sessionId,
          100,
        ),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_DIALOG_OPENED");
        assert.equal(error.method, "Runtime.releaseObject");
        return true;
      },
    );

    const disposeStartedAt = Date.now();
    setTimeout(() => {
      runtime.onCDPMessage?.(
        JSON.stringify({ id: pendingDisableRequestId, result: {} }),
      );
    }, 60);
    await fileChooser.dispose();
    assert(
      Date.now() - disposeStartedAt < 40,
      "dialog handling must not wait for file chooser cleanup",
    );
  } finally {
    invalidateSession();
    if (previous === undefined) {
      delete globalThis.ego;
    } else {
      globalThis.ego = previous;
    }
  }
});

function withDialogRuntime(fn, { hold = [] } = {}) {
  const previous = globalThis.ego;
  const sent = [];
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      sent.push(request);
      // Held methods behave like renderer commands stalled behind a dialog.
      if (hold.includes(request.method)) return;
      const result =
        request.method === "Target.attachToTarget"
          ? { sessionId: "session-page" }
          : {};
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
    emit(sessionId, method, params) {
      runtime.onCDPMessage(JSON.stringify({ sessionId, method, params }));
    },
  };
  globalThis.ego = runtime;
  invalidateSession();
  return Promise.resolve()
    .then(() => fn({ runtime, sent }))
    .finally(() => {
      invalidateSession();
      if (previous === undefined) delete globalThis.ego;
      else globalThis.ego = previous;
    });
}

const CONFIRM_DIALOG = {
  type: "confirm",
  message: "Submit? This cannot be undone.",
  url: "https://example.test/form",
};

test("an open JavaScript dialog fails renderer commands fast and names the dialog", async () => {
  await withDialogRuntime(async ({ runtime, sent }) => {
    const attached = await browserCdp("Target.attachToTarget", {
      targetId: "target-page",
      flatten: true,
    });
    const sessionId = attached.result.sessionId;
    runtime.emit(sessionId, "Page.javascriptDialogOpening", CONFIRM_DIALOG);
    sent.length = 0;

    for (const method of [
      "Page.getFrameTree",
      "Page.captureScreenshot",
      "Page.getLayoutMetrics",
      "Accessibility.getFullAXTree",
      "DOM.getBoxModel",
    ]) {
      await assert.rejects(
        () => browserCdp(method, {}, sessionId, 10_000),
        (error) => {
          assert.equal(error.code, "EGO_PAGE_DIALOG_OPENED");
          assert.equal(error.method, method);
          assert.deepEqual(error.dialog, CONFIRM_DIALOG);
          assert.equal(
            error.message,
            `${method} cannot run while a JavaScript confirm dialog ` +
              `("Submit? This cannot be undone.") is open; call ` +
              "page.acceptDialog() or page.dismissDialog() first before other page commands",
          );
          return true;
        },
      );
    }
    assert.deepEqual(sent, []);

    // Browser-process methods still answer while the dialog is open.
    await browserCdp("Target.getTargets", {});
    await browserCdp(
      "Page.setDownloadBehavior",
      { behavior: "default" },
      sessionId,
    );
    await browserCdp(
      "Page.handleJavaScriptDialog",
      { accept: false },
      sessionId,
    );
    assert.deepEqual(
      sent.map((request) => request.method),
      [
        "Target.getTargets",
        "Page.setDownloadBehavior",
        "Page.handleJavaScriptDialog",
      ],
    );

    runtime.emit(sessionId, "Page.javascriptDialogClosed", { result: false });
    await browserCdp("Page.getFrameTree", {}, sessionId);
  });
});

test("a dialog rejects stalled in-flight commands across the Page's frame sessions", async () => {
  await withDialogRuntime(
    async ({ runtime, sent }) => {
      const attached = await browserCdp("Target.attachToTarget", {
        targetId: "target-page",
        flatten: true,
      });
      const pageSession = attached.result.sessionId;
      runtime.emit(pageSession, "Target.attachedToTarget", {
        sessionId: "session-frame",
        targetInfo: { targetId: "target-frame", type: "iframe" },
        waitingForDebugger: false,
      });

      const pageTree = browserCdp("Page.getFrameTree", {}, pageSession, 10_000);
      const frameTree = browserCdp(
        "Page.getFrameTree",
        {},
        "session-frame",
        10_000,
      );
      let downloadSettled = false;
      const download = browserCdp(
        "Page.setDownloadBehavior",
        { behavior: "default" },
        pageSession,
        50,
      ).finally(() => {
        downloadSettled = true;
      });
      await new Promise((resolve) => setImmediate(resolve));

      // Chromium reports a dialog opened by any frame on the Page session.
      runtime.emit(pageSession, "Page.javascriptDialogOpening", CONFIRM_DIALOG);

      for (const [promise, sessionId] of [
        [pageTree, pageSession],
        [frameTree, "session-frame"],
      ]) {
        await assert.rejects(promise, (error) => {
          assert.equal(error.code, "EGO_PAGE_DIALOG_OPENED");
          assert.equal(error.sessionId, sessionId);
          assert.match(
            error.message,
            /^a JavaScript confirm dialog \("Submit\? This cannot be undone\."\) opened while Page\.getFrameTree was running;/,
          );
          return true;
        });
      }
      assert.equal(downloadSettled, false, "safe commands stay in flight");
      await assert.rejects(download, CdpRequestTimeoutError);

      // New commands on the frame session fail before they are sent.
      sent.length = 0;
      await assert.rejects(
        () =>
          browserCdp(
            "Accessibility.getFullAXTree",
            {},
            "session-frame",
            10_000,
          ),
        (error) => error.code === "EGO_PAGE_DIALOG_OPENED",
      );
      assert.deepEqual(sent, []);
    },
    { hold: ["Page.getFrameTree", "Page.setDownloadBehavior"] },
  );
});

test("a raw command stalled by a known dialog reports it instead of a bare timeout", async () => {
  await withDialogRuntime(
    async ({ runtime }) => {
      const attached = await browserCdp("Target.attachToTarget", {
        targetId: "target-page",
        flatten: true,
      });
      const sessionId = attached.result.sessionId;
      runtime.emit(sessionId, "Page.javascriptDialogOpening", CONFIRM_DIALOG);

      // Network tracking sends Network.enable directly, outside browserCdp's
      // pre-send check, so only its timeout can name the dialog.
      await assert.rejects(
        () => ensureNetworkTracking([sessionId], 20),
        (error) => {
          assert.equal(error.code, "EGO_PAGE_DIALOG_OPENED");
          assert.equal(error.method, "Network.enable");
          assert.match(error.message, /^Network\.enable cannot run while/);
          return true;
        },
      );

      runtime.emit(sessionId, "Page.javascriptDialogClosed", { result: true });
      await assert.rejects(
        () => ensureNetworkTracking([sessionId], 20),
        CdpRequestTimeoutError,
      );
    },
    { hold: ["Network.enable"] },
  );
});

test("page event drains exclude unscoped browser events", async () => {
  const previous = globalThis.ego;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      const result =
        request.method === "Target.attachToTarget"
          ? { sessionId: "session-page" }
          : {};
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
    emit(event) {
      runtime.onCDPMessage(JSON.stringify(event));
    },
  };
  globalThis.ego = runtime;

  try {
    const attached = await browserCdp("Target.attachToTarget", {
      targetId: "target-page",
      flatten: true,
    });
    const sessionId = attached.result.sessionId;
    runtime.emit({ method: "Target.targetCreated", params: { targetId: "x" } });
    runtime.emit({
      sessionId,
      method: "Runtime.consoleAPICalled",
      params: { value: "page" },
    });

    assert.deepEqual(
      drainPageEvents(sessionId).map((event) => event.method),
      ["Runtime.consoleAPICalled"],
    );
    assert.deepEqual(
      drainBrowserEvents(sessionId).map((event) => event.method),
      ["Target.targetCreated"],
      "legacy drain still exposes unscoped browser events",
    );
  } finally {
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("browser event subscribers are isolated and can unsubscribe", async () => {
  const previous = globalThis.ego;
  const originalConsoleError = console.error;
  const received = [];
  const reported = [];
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result: {} }));
      });
    },
    emit(event) {
      runtime.onCDPMessage(JSON.stringify(event));
    },
  };
  globalThis.ego = runtime;
  console.error = (...args) => reported.push(args);

  const unsubscribeThrowing = subscribeBrowserEvents(() => {
    throw new Error("subscriber failed");
  });
  const unsubscribe = subscribeBrowserEvents((event) => received.push(event));
  try {
    await browserCdp("Target.setDiscoverTargets", { discover: true });
    runtime.emit({
      method: "Target.targetCreated",
      params: { targetInfo: { targetId: "popup-1", type: "page" } },
    });
    unsubscribe();
    runtime.emit({
      method: "Target.targetCreated",
      params: { targetInfo: { targetId: "popup-2", type: "page" } },
    });

    assert.deepEqual(
      received.map((event) => event.params.targetInfo.targetId),
      ["popup-1"],
    );
    assert.equal(reported.length, 2, "each throwing callback is contained");
  } finally {
    unsubscribe();
    unsubscribeThrowing();
    console.error = originalConsoleError;
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("page event subscribers receive only events from their target", async () => {
  const previous = globalThis.ego;
  const received = [];
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      const result =
        request.method === "Target.attachToTarget"
          ? { sessionId: `session:${request.params.targetId}` }
          : {};
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
    emit(event) {
      runtime.onCDPMessage(JSON.stringify(event));
    },
  };
  globalThis.ego = runtime;

  const unsubscribe = subscribePageEvents("target-a", (event) =>
    received.push(event),
  );
  try {
    const sessionA = await ensureSession("target-a");
    const sessionB = await ensureSession("target-b");
    runtime.emit({
      sessionId: sessionB,
      method: "Page.downloadWillBegin",
      params: { guid: "download-b" },
    });
    runtime.emit({
      sessionId: sessionA,
      method: "Page.downloadWillBegin",
      params: { guid: "download-a" },
    });
    unsubscribe();
    runtime.emit({
      sessionId: sessionA,
      method: "Page.downloadProgress",
      params: { guid: "download-a", state: "completed" },
    });

    assert.deepEqual(
      received.map((event) => event.params.guid),
      ["download-a"],
    );
  } finally {
    unsubscribe();
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("a native CDP callback contains internal handler failures", async () => {
  const previous = globalThis.ego;
  const originalConsoleError = console.error;
  const reported = [];
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      const result =
        request.method === "Target.attachToTarget"
          ? { sessionId: "session-callback-guard" }
          : {};
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
  };
  globalThis.ego = runtime;
  console.error = (...args) => reported.push(args);
  let interception;

  try {
    const attached = await browserCdp("Target.attachToTarget", {
      targetId: "target-callback-guard",
      flatten: true,
    });
    const sessionId = attached.result.sessionId;
    interception = prepareFileChooser(sessionId, {
      timeoutMs: 1_000,
      cancel: false,
    });
    await interception.ready;
    interception.resolve = () => {
      throw new Error("file chooser handler failed");
    };

    assert.doesNotThrow(() => {
      runtime.onCDPMessage(
        JSON.stringify({
          sessionId,
          method: "Page.fileChooserOpened",
          params: { backendNodeId: 42, mode: "selectSingle" },
        }),
      );
    });
    assert.equal(reported.length, 1);
    assert.match(String(reported[0][0]), /onCDPMessage/);

    const response = await browserCdp(
      "Runtime.evaluate",
      { expression: "1" },
      sessionId,
      1_000,
    );
    assert.deepEqual(response.result, {});
  } finally {
    console.error = originalConsoleError;
    await interception?.dispose();
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("runtime callbacks can be released without deleting a foreign replacement", async () => {
  const previous = globalThis.ego;
  const runtimeModule = await import("../dist/src/browser-runtime.js");
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      queueMicrotask(() => {
        runtime.onCDPMessage(
          JSON.stringify({ id: request.id, result: { ok: true } }),
        );
      });
    },
  };
  globalThis.ego = runtime;

  try {
    assert.equal(
      typeof runtimeModule.releaseRuntimeCallbacks,
      "function",
      "the SDK lifecycle needs an explicit callback release hook",
    );
    await browserCdp("Target.getTargets", {}, undefined, 1_000);
    assert.equal(typeof runtime.onCDPMessage, "function");
    assert.equal(typeof runtime.onSendCDPMessageError, "function");

    runtimeModule.releaseRuntimeCallbacks(runtime);
    assert.equal(runtime.onCDPMessage, undefined);
    assert.equal(runtime.onSendCDPMessageError, undefined);

    await browserCdp("Target.getTargets", {}, undefined, 1_000);
    const foreignMessage = () => {};
    const foreignError = () => {};
    runtime.onCDPMessage = foreignMessage;
    runtime.onSendCDPMessageError = foreignError;
    runtimeModule.releaseRuntimeCallbacks(runtime);
    assert.equal(runtime.onCDPMessage, foreignMessage);
    assert.equal(runtime.onSendCDPMessageError, foreignError);
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("file chooser interception suppresses the native picker and returns its input", async () => {
  const previous = globalThis.ego;
  const calls = [];
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      calls.push(request);
      const result =
        request.method === "Target.attachToTarget"
          ? { sessionId: "session-upload" }
          : {};
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
    emit(event) {
      runtime.onCDPMessage(JSON.stringify(event));
    },
  };
  globalThis.ego = runtime;

  try {
    const attached = await browserCdp("Target.attachToTarget", {
      targetId: "target-upload",
      flatten: true,
    });
    const sessionId = attached.result.sessionId;
    const interception = prepareFileChooser(sessionId, {
      timeoutMs: 1_000,
      cancel: true,
    });
    await interception.ready;

    runtime.emit({
      sessionId,
      method: "Page.fileChooserOpened",
      params: {
        backendNodeId: 42,
        frameId: "frame-upload",
        mode: "selectMultiple",
      },
    });
    assert.equal((await interception.event).backendNodeId, 42);
    await interception.dispose();

    assert(
      calls.some(
        (call) =>
          call.method === "Page.setInterceptFileChooserDialog" &&
          call.params.enabled === true,
      ),
    );
    assert(
      calls.some(
        (call) =>
          call.method === "DOM.setFileInputFiles" &&
          call.params.backendNodeId === 42 &&
          call.params.files.length === 0,
      ),
      "the safety interceptor cancels the chooser with an empty file list",
    );
    assert(
      calls.some(
        (call) =>
          call.method === "Page.setInterceptFileChooserDialog" &&
          call.params.enabled === false,
      ),
    );
  } finally {
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("a second file chooser dispose waits for the disposal in progress, and a stalled chooser cancel is bounded", async () => {
  const previous = globalThis.ego;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      // The automatic chooser cancel never answers.
      if (request.method === "DOM.setFileInputFiles") return;
      const result =
        request.method === "Target.attachToTarget"
          ? { sessionId: "session-stalled-cancel" }
          : {};
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
  };
  globalThis.ego = runtime;
  try {
    const attached = await browserCdp("Target.attachToTarget", {
      targetId: "target-stalled-cancel",
      flatten: true,
    });
    const sessionId = attached.result.sessionId;
    const interception = prepareFileChooser(sessionId, {
      timeoutMs: 60_000,
      cancel: true,
    });
    await interception.ready;
    runtime.onCDPMessage(
      JSON.stringify({
        sessionId,
        method: "Page.fileChooserOpened",
        params: { backendNodeId: 9, frameId: "frame", mode: "selectSingle" },
      }),
    );
    await interception.event;

    const started = Date.now();
    const first = interception.dispose();
    let secondDone = false;
    const second = interception
      .dispose(new Error("the site plugin was cancelled"))
      .then(() => {
        secondDone = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(
      secondDone,
      false,
      "the second dispose waits for the first one's stalled cancel",
    );
    await Promise.all([first, second]);
    assert(
      Date.now() - started < 5_000,
      `disposal is bounded by the chooser cancel timeout (${Date.now() - started}ms)`,
    );
  } finally {
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("a cancelled site plugin's file chooser waiter is disposed by its cleanup", async () => {
  const { runAmbientCleanups, runWithAbortSignal } =
    await import("../dist/src/plugin-hooks.js");
  const previous = globalThis.ego;
  const calls = [];
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      calls.push(request);
      const result =
        request.method === "Target.attachToTarget"
          ? { sessionId: "session-plugin-upload" }
          : {};
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
  };
  globalThis.ego = runtime;
  try {
    const attached = await browserCdp("Target.attachToTarget", {
      targetId: "target-plugin-upload",
      flatten: true,
    });
    const sessionId = attached.result.sessionId;
    const controller = new AbortController();
    const interception = runWithAbortSignal(controller.signal, () =>
      prepareFileChooser(sessionId, { timeoutMs: 60_000, cancel: false }),
    );
    await interception.ready;
    controller.abort(new Error("plugin timed out"));
    await runAmbientCleanups(controller.signal);

    await assert.rejects(interception.event, /site plugin was cancelled/);
    assert(
      calls.some(
        (call) =>
          call.method === "Page.setInterceptFileChooserDialog" &&
          call.params.enabled === false,
      ),
      "interception was turned off",
    );
    // The caller can wait for a chooser on the same Page again.
    const next = prepareFileChooser(sessionId, {
      timeoutMs: 1_000,
      cancel: false,
    });
    await next.ready;
    await next.dispose();

    // Cancelled after the chooser opened but before setFiles() disposed it.
    calls.length = 0;
    const opened = new AbortController();
    const received = runWithAbortSignal(opened.signal, () =>
      prepareFileChooser(sessionId, { timeoutMs: 60_000, cancel: false }),
    );
    await received.ready;
    runtime.onCDPMessage(
      JSON.stringify({
        sessionId,
        method: "Page.fileChooserOpened",
        params: { backendNodeId: 7, frameId: "frame", mode: "selectSingle" },
      }),
    );
    assert.equal((await received.event).backendNodeId, 7);
    opened.abort(new Error("plugin timed out"));
    await runAmbientCleanups(opened.signal);
    assert(
      calls.some(
        (call) =>
          call.method === "Page.setInterceptFileChooserDialog" &&
          call.params.enabled === false,
      ),
      "interception was turned off after the chooser opened",
    );
    const again = prepareFileChooser(sessionId, {
      timeoutMs: 1_000,
      cancel: false,
    });
    await again.ready;
    await again.dispose();
  } finally {
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("a site plugin cancelled before the chooser interception is enabled turns it off", async () => {
  const { runAmbientCleanups, runWithAbortSignal } =
    await import("../dist/src/plugin-hooks.js");
  const previous = globalThis.ego;
  const calls = [];
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      calls.push(request);
      // The enable is held: its response never arrives.
      if (
        request.method === "Page.setInterceptFileChooserDialog" &&
        request.params.enabled === true
      ) {
        return;
      }
      const result =
        request.method === "Target.attachToTarget"
          ? { sessionId: "session-enable-held" }
          : {};
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
  };
  globalThis.ego = runtime;
  try {
    const attached = await browserCdp("Target.attachToTarget", {
      targetId: "target-enable-held",
      flatten: true,
    });
    const sessionId = attached.result.sessionId;
    const controller = new AbortController();
    const interception = runWithAbortSignal(controller.signal, () =>
      prepareFileChooser(sessionId, { timeoutMs: 60_000, cancel: false }),
    );
    void interception.ready.catch(() => {});
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort(new Error("plugin timed out"));
    await interception.ready.catch(() => {});
    await runAmbientCleanups(controller.signal);
    assert(
      calls.some(
        (call) =>
          call.method === "Page.setInterceptFileChooserDialog" &&
          call.params.enabled === false,
      ),
      "interception was turned off",
    );
  } finally {
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("a plugin's chooser cleanup leaves no response timer behind when the browser does not answer", async () => {
  const { runAmbientCleanups, runWithAbortSignal } =
    await import("../dist/src/plugin-hooks.js");
  const previous = globalThis.ego;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      // The disable is never answered.
      if (
        request.method === "Page.setInterceptFileChooserDialog" &&
        request.params.enabled === false
      ) {
        return;
      }
      const result =
        request.method === "Target.attachToTarget"
          ? { sessionId: "session-silent-disable" }
          : {};
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
  };
  globalThis.ego = runtime;
  const timers = () =>
    process.getActiveResourcesInfo().filter((kind) => kind === "Timeout")
      .length;
  try {
    const attached = await browserCdp("Target.attachToTarget", {
      targetId: "target-silent-disable",
      flatten: true,
    });
    const sessionId = attached.result.sessionId;
    const controller = new AbortController();
    const interception = runWithAbortSignal(controller.signal, () =>
      prepareFileChooser(sessionId, { timeoutMs: 60_000, cancel: false }),
    );
    await interception.ready;
    controller.abort(new Error("plugin timed out"));
    const before = timers();
    await runAmbientCleanups(controller.signal);
    // The waiter's own timer was cleared; no 15 s response timer remains.
    assert.ok(timers() < before, "no timer outlives the cleanup");
  } finally {
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

function oopifUploadRuntime({
  holdFrameIntercept = false,
  failFrameTree = false,
  failPageIntercept = false,
} = {}) {
  let failHeldPageIntercept;
  const runtime = {
    calls: [],
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      runtime.calls.push(request);
      if (
        failPageIntercept &&
        request.method === "Page.setInterceptFileChooserDialog" &&
        request.params.enabled
      ) {
        // The Page fails only once a frame is armed, which is what leaks.
        if (request.sessionId === "session:page-main") {
          failHeldPageIntercept = () => {
            runtime.onCDPMessage(
              JSON.stringify({
                id: request.id,
                error: { message: "intercept unavailable" },
              }),
            );
          };
          return;
        }
        queueMicrotask(failHeldPageIntercept);
      }
      if (
        holdFrameIntercept &&
        request.method === "Page.setInterceptFileChooserDialog" &&
        request.sessionId === "session:frame-child"
      ) {
        return;
      }
      let result = {};
      if (request.method === "Target.getTargets") {
        result = {
          targetInfos: [
            { targetId: "page-main", type: "page" },
            {
              targetId: "frame-child",
              type: "iframe",
              parentFrameId: "page-main",
            },
          ],
        };
      } else if (request.method === "Page.getFrameTree") {
        if (failFrameTree) {
          queueMicrotask(() => {
            runtime.onCDPMessage(
              JSON.stringify({
                id: request.id,
                error: { message: "frame tree unavailable" },
              }),
            );
          });
          return;
        }
        result = {
          frameTree: {
            frame: { id: "page-main" },
            childFrames: [{ frame: { id: "frame-child" } }],
          },
        };
      } else if (request.method === "Target.attachToTarget") {
        result = { sessionId: `session:${request.params.targetId}` };
      }
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
    emit(event) {
      runtime.onCDPMessage(JSON.stringify(event));
    },
    interceptSessions(enabled) {
      return runtime.calls
        .filter(
          (call) =>
            call.method === "Page.setInterceptFileChooserDialog" &&
            call.params.enabled === enabled,
        )
        .map((call) => call.sessionId);
    },
  };
  return runtime;
}

async function withOopifUploadRuntime(options, body) {
  const previous = globalThis.ego;
  const runtime = oopifUploadRuntime(options);
  globalThis.ego = runtime;
  try {
    await body(runtime, await ensureSession("page-main"));
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
}

test("a Page file chooser waiter observes a chooser opened in an existing OOPIF", async () => {
  await withOopifUploadRuntime({}, async (runtime, mainSession) => {
    const interception = prepareFileChooser(mainSession, {
      timeoutMs: 1_000,
      cancel: false,
    });
    await interception.ready;
    assert.deepEqual(runtime.interceptSessions(true), [
      "session:page-main",
      "session:frame-child",
    ]);

    runtime.emit({
      sessionId: "session:frame-child",
      method: "Page.fileChooserOpened",
      params: {
        backendNodeId: 42,
        frameId: "frame-child",
        mode: "selectSingle",
      },
    });
    const opened = await interception.event;
    assert.equal(opened.backendNodeId, 42);
    assert.equal(opened.targetId, "frame-child");

    await interception.dispose();
    assert.deepEqual(runtime.interceptSessions(false), [
      "session:page-main",
      "session:frame-child",
    ]);
  });
});

test("the file chooser safety guard cancels an OOPIF chooser on its own session", async () => {
  await withOopifUploadRuntime({}, async (runtime, mainSession) => {
    const interception = prepareFileChooser(mainSession, {
      timeoutMs: 1_000,
      cancel: true,
    });
    await interception.ready;

    runtime.emit({
      sessionId: "session:frame-child",
      method: "Page.fileChooserOpened",
      params: { backendNodeId: 43, frameId: "frame-child" },
    });
    assert.equal(interception.peek().backendNodeId, 43);
    await interception.dispose();

    const cancel = runtime.calls.find(
      (call) => call.method === "DOM.setFileInputFiles",
    );
    assert.equal(cancel.sessionId, "session:frame-child");
    assert.deepEqual(cancel.params, { files: [], backendNodeId: 43 });
  });
});

test("an OOPIF attached during a file chooser wait is intercepted before it resumes", async () => {
  await withOopifUploadRuntime({}, async (runtime, mainSession) => {
    const interception = prepareFileChooser(mainSession, {
      timeoutMs: 1_000,
      cancel: false,
    });
    await interception.ready;
    runtime.calls.length = 0;

    // Nested under another OOPIF, so routing must walk up to the Page.
    runtime.emit({
      sessionId: "session:frame-child",
      method: "Target.attachedToTarget",
      params: {
        sessionId: "session:frame-late",
        targetInfo: { targetId: "frame-late", type: "iframe" },
        waitingForDebugger: true,
      },
    });
    const lateMethods = runtime.calls
      .filter((call) => call.sessionId === "session:frame-late")
      .map((call) => call.method);
    const interceptIndex = lateMethods.indexOf(
      "Page.setInterceptFileChooserDialog",
    );
    assert(interceptIndex >= 0, "the late OOPIF enables interception");
    assert(
      lateMethods.indexOf("Page.enable") < interceptIndex,
      "the Page domain that reports the chooser is enabled first",
    );
    assert(
      interceptIndex < lateMethods.indexOf("Runtime.runIfWaitingForDebugger"),
      "the frame cannot run script before interception is requested",
    );

    runtime.emit({
      sessionId: "session:frame-late",
      method: "Page.fileChooserOpened",
      params: { backendNodeId: 44, frameId: "frame-late" },
    });
    const opened = await interception.event;
    assert.equal(opened.targetId, "frame-late");
    await interception.dispose();
    assert(runtime.interceptSessions(false).includes("session:frame-late"));
  });
});

test("a timed out file chooser wait releases interception on every frame session", async () => {
  await withOopifUploadRuntime({}, async (runtime, mainSession) => {
    const interception = prepareFileChooser(mainSession, {
      timeoutMs: 5,
      cancel: false,
    });
    await interception.ready;
    await assert.rejects(
      () => interception.event,
      (error) => error.code === "EGO_FILE_CHOOSER_TIMEOUT",
    );
    assert.deepEqual(runtime.interceptSessions(false), [
      "session:page-main",
      "session:frame-child",
    ]);
  });
});

test("a failed file chooser setup releases interception on every frame session", async () => {
  await withOopifUploadRuntime(
    { failPageIntercept: true },
    async (runtime, mainSession) => {
      const interception = prepareFileChooser(mainSession, {
        timeoutMs: 1_000,
        cancel: false,
      });
      await assert.rejects(() => interception.ready, /intercept unavailable/);
      await assert.rejects(() => interception.event, /intercept unavailable/);
      assert.deepEqual(runtime.interceptSessions(true), [
        "session:page-main",
        "session:frame-child",
      ]);
      // Sent before the rejection is observed, so a retry's enable follows it.
      assert.deepEqual(runtime.interceptSessions(false), [
        "session:page-main",
        "session:frame-child",
      ]);

      // The wait is over, so a later disposal must not release anything again.
      runtime.calls.length = 0;
      await interception.dispose();
      assert.deepEqual(runtime.interceptSessions(false), []);
    },
  );
});

test("file chooser interception does not depend on OOPIF setup succeeding", async () => {
  await withOopifUploadRuntime(
    { failFrameTree: true },
    async (runtime, mainSession) => {
      const interception = prepareFileChooser(mainSession, {
        timeoutMs: 1_000,
        cancel: false,
      });
      await interception.ready;
      assert.deepEqual(runtime.interceptSessions(true), ["session:page-main"]);
      await interception.dispose();
    },
  );
  await withOopifUploadRuntime(
    { holdFrameIntercept: true },
    async (runtime, mainSession) => {
      // An unresponsive third-party frame must not stall every Page action,
      // since the click guard waits for interception to be ready.
      const interception = prepareFileChooser(mainSession, {
        timeoutMs: 1_000,
        cancel: false,
      });
      await interception.ready;
      assert(runtime.interceptSessions(true).includes("session:frame-child"));
      await interception.dispose();
    },
  );
});

function pageEnableHoldingRuntime(methods) {
  const held = new Map();
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      methods.push([request.method, request.sessionId]);
      const result =
        request.method === "Target.attachToTarget"
          ? { sessionId: `session:${request.params.targetId}` }
          : {};
      const respond = () => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      };
      if (held.has(request.method)) {
        held.get(request.method).push(respond);
        return;
      }
      queueMicrotask(respond);
    },
    hold(method) {
      held.set(method, []);
    },
    release(method) {
      for (const respond of held.get(method) || []) respond();
      held.delete(method);
    },
  };
  return runtime;
}

test("ensureSession bounds its wait for an unanswered Page.enable and shares the request", async () => {
  const previous = globalThis.ego;
  const methods = [];
  const runtime = pageEnableHoldingRuntime(methods);
  runtime.hold("Page.enable");
  globalThis.ego = runtime;
  const pageEnables = () =>
    methods.filter(([method]) => method === "Page.enable").length;

  try {
    let startedAt = performance.now();
    assert.equal(await ensureSession("page-main", 50), "session:page-main");
    assert(
      performance.now() - startedAt < 200,
      "an unanswered Page.enable must not hold the session wait beyond its budget",
    );
    assert.equal(pageEnables(), 1);

    startedAt = performance.now();
    assert.equal(await ensureSession("page-main", 50), "session:page-main");
    assert(
      performance.now() - startedAt < 200,
      "a cached session must not wait a full budget again",
    );
    assert.equal(
      pageEnables(),
      1,
      "the second caller reuses the still-pending Page.enable request",
    );

    runtime.release("Page.enable");
    await new Promise((resolve) => setImmediate(resolve));
    await ensureSession("page-main", 50);
    assert.equal(
      pageEnables(),
      1,
      "a late Page.enable answer records the enabled state for later callers",
    );
  } finally {
    runtime.release("Page.enable");
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("ensureSession caps the setup wait below the transport timeout", async () => {
  const previous = globalThis.ego;
  const methods = [];
  const runtime = pageEnableHoldingRuntime(methods);
  runtime.hold("Page.enable");
  runtime.hold("Network.enable");
  globalThis.ego = runtime;

  try {
    const startedAt = performance.now();
    assert.equal(await ensureSession("page-main"), "session:page-main");
    const elapsed = performance.now() - startedAt;
    assert(
      elapsed >= 1_500 && elapsed < 3_500,
      `the default session wait is capped near two seconds, got ${elapsed}ms`,
    );
  } finally {
    runtime.release("Page.enable");
    runtime.release("Network.enable");
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("ensureFrameSessions reports an unanswered frame tree as an unresponsive Page", async () => {
  const previous = globalThis.ego;
  const methods = [];
  const runtime = pageEnableHoldingRuntime(methods);
  runtime.hold("Page.getFrameTree");
  globalThis.ego = runtime;

  try {
    const startedAt = performance.now();
    await assert.rejects(
      () => ensureFrameSessions("page-main", 100),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_UNRESPONSIVE");
        assert.equal(error.name, "PageUnresponsiveError");
        assert(
          error instanceof CdpRequestTimeoutError,
          "budget-driven retry loops still recognize it as a request timeout",
        );
        assert.equal(error.method, "Page.getFrameTree");
        assert.equal(error.targetId, "page-main");
        assert(error.waitedMs >= 90, `waited ${error.waitedMs}ms`);
        assert.match(error.message, /did not answer Page\.getFrameTree/);
        assert.match(error.message, /navigation has not committed/);
        return true;
      },
    );
    assert(
      performance.now() - startedAt < 400,
      "the unresponsive Page is reported inside the caller's budget",
    );
    assert.equal(
      methods.filter(([method]) => method === "Page.getFrameTree").length,
      1,
    );
  } finally {
    runtime.release("Page.getFrameTree");
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("the runtime response timeout defaults to 15 s and honors a test override", () => {
  const previous = process.env.EGO_BROWSER_RESPONSE_TIMEOUT_MS;
  try {
    delete process.env.EGO_BROWSER_RESPONSE_TIMEOUT_MS;
    assert.equal(responseTimeoutMs(), 15_000);
    process.env.EGO_BROWSER_RESPONSE_TIMEOUT_MS = "4000";
    assert.equal(responseTimeoutMs(), 4_000);
    for (const invalid of ["0", "-1", "abc", "1.5", ""]) {
      process.env.EGO_BROWSER_RESPONSE_TIMEOUT_MS = invalid;
      assert.equal(
        responseTimeoutMs(),
        15_000,
        `ignores ${JSON.stringify(invalid)}`,
      );
    }
  } finally {
    if (previous === undefined)
      delete process.env.EGO_BROWSER_RESPONSE_TIMEOUT_MS;
    else process.env.EGO_BROWSER_RESPONSE_TIMEOUT_MS = previous;
  }
});

test("a cancelled plugin stops waiting for a stalled session attachment others still share", async () => {
  const { runWithAbortSignal } = await import("../dist/src/plugin-hooks.js");
  const previous = globalThis.ego;
  let releaseAttach;
  const runtime = {
    async listTabs() {
      return { tabs: [{ targetId: "page-held", active: true }] };
    },
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      const answer = (result) =>
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      if (request.method === "Target.attachToTarget") {
        // Held until the test releases it, like a browser that stalls.
        releaseAttach = () => answer({ sessionId: "held-session" });
        return;
      }
      queueMicrotask(() => answer({}));
    },
  };
  globalThis.ego = runtime;
  try {
    invalidateSession();
    const controller = new AbortController();
    const pluginWait = runWithAbortSignal(controller.signal, () =>
      ensureSession("page-held", 10_000),
    );
    while (!releaseAttach) await new Promise((r) => setTimeout(r, 5));
    const reason = new Error("plugin timed out");
    const started = Date.now();
    controller.abort(reason);
    await assert.rejects(pluginWait, (error) => error === reason);
    assert.ok(
      Date.now() - started < 1_000,
      "the cancelled caller stops at once",
    );

    // The attachment keeps running for everyone else.
    const later = ensureSession("page-held", 10_000);
    releaseAttach();
    assert.equal(await later, "held-session");
  } finally {
    invalidateSession();
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});
