import test from "node:test";
import assert from "node:assert/strict";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";

import { NativeOperationGate } from "../dist/src/native-gate.js";
import {
  CdpRequestTimeoutError,
  PageUnresponsiveError,
  cdpReplyError,
} from "../dist/src/browser-runtime.js";
import { PageLedgerStore } from "../dist/src/page-ledger.js";
import {
  finalizeRoundStatus,
  flushSink,
  resetSink,
} from "../dist/src/output-sink.js";
import { refreshRoundStatus } from "../dist/src/round-status.js";
import {
  captureTaskSpaceUserBoundary,
  createTaskSpaceHandle,
  initializeTaskSpaceHandle,
  touchTaskSpaceForRound,
} from "../dist/src/page-model.js";
import { PageRefRegistry } from "../dist/src/page-ref-registry.js";
import { snapshotRaw } from "../dist/src/driver/observe.js";
import { browserRefMap } from "../dist/src/ref-state.js";
import {
  consumeUnhandledPageNotices,
  resetPageNotices,
} from "../dist/src/page-discovery.js";

async function withFixture(fn) {
  const rootDir = await mkdtemp(join(tmpdir(), "ego-page-model-test-"));
  try {
    return await fn(createFixture(rootDir));
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

function createFixture(rootDir) {
  const calls = [];
  const tabs = new Map();
  let nextTarget = 1;
  let selectedSpace = null;
  let activeTarget = null;
  let popupOnNextClick = null;
  let fileChooserOnNextClick = null;
  let activeFileChooserWaiter = null;
  let systemFileChooserOpened = false;
  let timeoutNextMouseDispatch = false;
  let loseSessionOnNextMouseRelease = false;
  let loseFrameOnNextResolution = null;
  const cdpErrorReplies = new Map();
  let dialogOnNextClick = null;
  let dialogOnNextFileSet = null;
  const pendingDialogs = new Map();
  let rejectedClickPointsRemaining = 0;
  let interceptedClickPointsRemaining = 0;
  let scrollClickPointsRemaining = 0;
  let trapClickPoints = false;
  let wheelDispatchDurationMs = 0;
  let fillElementKind = "input";
  let fillText = "";
  let fillTransform = null;
  let fillInsertionCount = 0;
  let ignoredFillInsertionsRemaining = 0;
  let focusResult = { focused: true };
  let unsafeFillActivationTarget = null;
  let selectedValues = [];
  let selectOptions = [
    { value: "nl", label: "Netherlands" },
    { value: "one", label: "One" },
    { value: "two", label: "Two" },
  ];
  let navigateOnNextClickUrl = null;
  let elementPresent = true;
  let elementVisible = true;
  let documentReadyState = "complete";
  let domContentLoaded = true;
  let timeoutNextLifecycleEvaluate = false;
  let timeoutNextUrlEvaluate = false;
  let waitFunctionResults = [];
  let fetchFailure = null;
  let nowMs = 1_000;
  const pageEvents = new Map();
  const networkSessions = new Set();
  const networkRequests = new Map();
  const networkLastActivityAt = new Map();
  const sessionOverrides = new Map();
  const sessionTargets = new Map();
  const snapshotOptions = [];
  const browserEventListeners = new Set();
  const sleepDurations = [];
  let targetDiscovery = true;
  let domActivity = null;
  let fileInputClicked = false;

  function dispatchBrowserEvent(event) {
    for (const listener of [...browserEventListeners]) listener(event);
  }

  function openPendingPopup() {
    if (!popupOnNextClick) return;
    const targetId = `target-${nextTarget++}`;
    tabs.set(targetId, {
      targetId,
      url: popupOnNextClick,
      title: "Popup",
      active: false,
    });
    popupOnNextClick = null;
    dispatchBrowserEvent({
      method: "Target.targetCreated",
      params: {
        targetInfo: { targetId, type: "page", url: tabs.get(targetId).url },
      },
    });
  }
  async function ensureTargetSession(targetId) {
    assert(tabs.has(targetId), `unknown target ${targetId}`);
    calls.push(["ensureSession", targetId]);
    const sessionId = sessionOverrides.get(targetId) || `session:${targetId}`;
    sessionTargets.set(sessionId, targetId);
    return sessionId;
  }
  function targetForSession(sessionId) {
    return sessionTargets.get(sessionId) || sessionId?.slice("session:".length);
  }
  const gate = new NativeOperationGate({
    async selectSpace(spaceId) {
      selectedSpace = spaceId;
      calls.push(["selectSpace", spaceId]);
    },
    ensureSession: ensureTargetSession,
  });
  const services = {
    gate,
    pageRefs: new PageRefRegistry(),
    hostNavigationTimeouts: new Map(),
    pageWaiters: new Map(),
    async createTab(url) {
      assert.equal(selectedSpace, 7);
      const targetId = `target-${nextTarget++}`;
      tabs.set(targetId, { targetId, url, title: url, active: true });
      activeTarget = targetId;
      calls.push(["createTab", url, targetId]);
      return targetId;
    },
    async listTabs() {
      assert.equal(selectedSpace, 7);
      return [...tabs.values()].map((tab) => ({
        ...tab,
        active: tab.targetId === activeTarget,
      }));
    },
    async cdp(method, params, sessionId, timeoutMs) {
      const call = ["cdp", method, params, sessionId];
      if (timeoutMs !== undefined) call.push(timeoutMs);
      calls.push(call);
      if (cdpErrorReplies.has(method)) {
        throw cdpReplyError(method, cdpErrorReplies.get(method), sessionId);
      }
      if (method === "Page.getFrameTree")
        return {
          frameTree: {
            frame: { id: "frame-1", loaderId: "main-document" },
            childFrames: ["frame-same", "frame-oopif", "frame-child"].map(
              (id) => ({
                frame: { id, loaderId: `document:${id}` },
              }),
            ),
          },
        };
      if (method === "Page.navigate") {
        const targetId = targetForSession(sessionId);
        tabs.get(targetId).url = params.url;
        tabs.get(targetId).title = params.url;
        return { frameId: "frame-1" };
      }
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("__egoBrowserFileInputProbe")) {
          const reading = params.expression.includes("probe.seen === true");
          calls.push([
            reading ? "fileInputProbeRead" : "fileInputProbeInstall",
            sessionId,
          ]);
          return {
            result: {
              type: "boolean",
              value: reading ? fileInputClicked : true,
            },
          };
        }
        if (loseFrameOnNextResolution) {
          const failure = loseFrameOnNextResolution;
          loseFrameOnNextResolution = null;
          const error = new Error(failure.message);
          if (failure.sessionId) error.sessionId = failure.sessionId;
          throw error;
        }
        const targetId = targetForSession(sessionId);
        const tab = tabs.get(targetId);
        if (params.expression.includes("__egoPageEvaluate")) {
          if (params.expression.includes("missingClosureForE2E")) {
            return {
              result: {
                type: "object",
                subtype: "error",
                description:
                  "ReferenceError: missingClosureForE2E is not defined",
              },
              exceptionDetails: {
                text: "Uncaught",
                lineNumber: 0,
                columnNumber: 0,
              },
            };
          }
          const match = /JSON\.parse\(("(?:\\.|[^"\\])*")\)/.exec(
            params.expression,
          );
          const argument = match ? JSON.parse(JSON.parse(match[1])) : undefined;
          if (params.expression.includes("window.fetch")) {
            if (fetchFailure) {
              const message = fetchFailure;
              fetchFailure = null;
              return {
                result: {
                  type: "object",
                  value: { fetchError: message },
                },
              };
            }
            const binary = argument?.responseType === "base64";
            return {
              result: {
                type: "object",
                value: {
                  ok: false,
                  status: 418,
                  statusText: "I'm a Teapot",
                  url: "https://example.test/api/teapot",
                  headers: {
                    "content-type": "text/plain",
                    "x-fixture": "page-fetch",
                  },
                  ...(binary
                    ? {
                        bodyBase64:
                          Buffer.from("\x89PNG\r\n\x1a\n").toString("base64"),
                      }
                    : { body: "short and stout" }),
                },
              },
            };
          }
          return {
            result: {
              type: "object",
              value: argument ?? null,
            },
          };
        }
        if (params.expression.includes("__egoActionableMatches")) {
          return params.returnByValue === false
            ? {
                result: {
                  type: "object",
                  objectId: elementVisible ? `element:${targetId}` : undefined,
                },
              }
            : { result: { type: "number", value: elementVisible ? 1 : 0 } };
        }
        if (params.expression.includes("__egoWaitForFunction")) {
          return {
            result: {
              type: "object",
              value: {
                matched: waitFunctionResults.shift() ?? false,
                url: tab.url,
                title: tab.title,
              },
            },
          };
        }
        if (
          timeoutNextLifecycleEvaluate &&
          (params.expression === "document.readyState" ||
            params.expression.includes("domContentLoadedEventEnd"))
        ) {
          timeoutNextLifecycleEvaluate = false;
          nowMs += timeoutMs ?? 0;
          throw new Error("CDP request timed out: Runtime.evaluate");
        }
        if (params.expression === "globalThis") {
          return {
            result: {
              type: "object",
              objectId: `global:${targetId}`,
            },
          };
        }
        if (params.expression === "location.href") {
          if (timeoutNextUrlEvaluate) {
            timeoutNextUrlEvaluate = false;
            nowMs += timeoutMs ?? 0;
            throw new Error("CDP request timed out: Runtime.evaluate");
          }
          return { result: { type: "string", value: tab.url } };
        }
        if (params.expression === "document.title") {
          return { result: { type: "string", value: tab.title } };
        }
        if (params.expression === "document.readyState") {
          return { result: { type: "string", value: documentReadyState } };
        }
        if (params.expression.includes("domContentLoadedEventEnd")) {
          return {
            result: {
              type: "object",
              value: {
                readyState: documentReadyState,
                domContentLoaded,
              },
            },
          };
        }
        if (params.expression.includes("performance.timeOrigin")) {
          return {
            result: {
              type: "object",
              value: {
                readyState: "complete",
                url: tab.url,
                timeOrigin: Date.now() + 1_000,
              },
            },
          };
        }
        if (params.expression.includes("__egoNavigationState")) {
          return {
            result: {
              type: "object",
              value: {
                url: tab.url,
                readyState: documentReadyState,
              },
            },
          };
        }
        if (params.expression.includes("__egoMatches")) {
          return {
            result: {
              type: "object",
              value: {
                matched: elementPresent ? 1 : 0,
                visible: elementPresent && elementVisible ? 1 : 0,
              },
            },
          };
        }
        if (
          /return __egoQueryAllOpenShadow\([^;]+\)\.length;/.test(
            params.expression,
          )
        ) {
          return {
            result: { type: "number", value: elementPresent ? 1 : 0 },
          };
        }
        if (params.expression.includes("ORDERED_NODE_SNAPSHOT_TYPE")) {
          return {
            result: { type: "number", value: elementPresent ? 1 : 0 },
          };
        }
        if (params.expression.includes("innerWidth")) {
          return {
            result: {
              type: "object",
              value: {
                url: tab.url,
                title: tab.title,
                w: targetId === "target-1" ? 801 : 802,
                h: 600,
                sx: 0,
                sy: 0,
                pw: 1200,
                ph: 900,
              },
            },
          };
        }
        if (params.expression.includes("__egoBrowserDomActivity")) {
          calls.push(["domActivityProbe", sessionId]);
          return domActivity
            ? { result: { type: "object", value: domActivity } }
            : { result: { type: "string", value: "complete" } };
        }
        if (params.returnByValue === false) {
          if (!elementPresent) {
            return { result: { type: "undefined" } };
          }
          return {
            result: {
              type: "object",
              objectId: `element:${targetId}`,
            },
          };
        }
        return { result: { type: "string", value: "complete" } };
      }
      if (method === "Runtime.callFunctionOn") {
        if (params.functionDeclaration.includes("missingClosureForE2E")) {
          return {
            result: {
              type: "object",
              subtype: "error",
              description:
                "ReferenceError: missingClosureForE2E is not defined",
            },
            exceptionDetails: {
              text: "Uncaught",
              lineNumber: 0,
              columnNumber: 0,
            },
          };
        }
        if (params.functionDeclaration.includes("focusElementForAction")) {
          return {
            result: { type: "object", value: focusResult },
          };
        }
        if (params.functionDeclaration.includes("safeFillActivationTarget")) {
          return {
            result: {
              type: "object",
              value: unsafeFillActivationTarget
                ? { error: unsafeFillActivationTarget }
                : { safe: true },
            },
          };
        }
        if (params.functionDeclaration.includes("resolveFileInputForUpload")) {
          const targetId = targetForSession(sessionId);
          return {
            result: {
              type: "object",
              objectId: `file-input:${targetId}`,
            },
          };
        }
        if (params.functionDeclaration.includes("resolveFillTargetForAction")) {
          const targetId = targetForSession(sessionId);
          return {
            result: {
              type: "object",
              objectId: `element:${targetId}`,
            },
          };
        }
        if (params.functionDeclaration.includes("fillPreparation")) {
          return {
            result: {
              type: "object",
              value: {
                status: "needsinput",
                kind: fillElementKind,
                cursorPoint: { x: 40, y: 60 },
                before: fillText,
              },
            },
          };
        }
        if (params.functionDeclaration.includes("selectOptionsForAction")) {
          const choices = params.arguments?.[0]?.value ?? [];
          selectedValues = choices.map((choice) => {
            const option =
              typeof choice === "string"
                ? selectOptions.find(
                    (candidate) =>
                      candidate.value === choice || candidate.label === choice,
                  )
                : selectOptions.find(
                    (candidate, index) =>
                      (choice.value === undefined ||
                        candidate.value === choice.value) &&
                      (choice.label === undefined ||
                        candidate.label === choice.label) &&
                      (choice.index === undefined || index === choice.index),
                  );
            return option?.value;
          });
          return {
            result: { type: "object", value: { selected: selectedValues } },
          };
        }
        if (params.functionDeclaration.includes("readFilledValue")) {
          return {
            result: {
              type: "object",
              value: {
                actual: fillText,
                type: fillElementKind === "input" ? "text" : "",
              },
            },
          };
        }
        if (params.functionDeclaration.includes("checkVisibility")) {
          return { result: { type: "boolean", value: elementVisible } };
        }
        if (params.functionDeclaration.includes("window.scrollBy")) {
          return {
            result: {
              type: "object",
              value: {
                x: params.arguments?.[0]?.value?.deltaX ?? 0,
                y: params.arguments?.[0]?.value?.deltaY ?? 0,
              },
            },
          };
        }
        if (params.functionDeclaration.includes("window.fetch")) {
          if (fetchFailure) {
            const message = fetchFailure;
            fetchFailure = null;
            return {
              result: {
                type: "object",
                value: { fetchError: message },
              },
            };
          }
          const binary =
            params.arguments?.[0]?.value?.responseType === "base64";
          return {
            result: {
              type: "object",
              value: {
                ok: false,
                status: 418,
                statusText: "I'm a Teapot",
                url: "https://example.test/api/teapot",
                headers: {
                  "content-type": "text/plain",
                  "x-fixture": "page-fetch",
                },
                ...(binary
                  ? {
                      bodyBase64:
                        Buffer.from("\x89PNG\r\n\x1a\n").toString("base64"),
                    }
                  : { body: "short and stout" }),
              },
            },
          };
        }
        if (params.functionDeclaration.includes("getBoundingClientRect")) {
          if (trapClickPoints) {
            // The wheel point sits on an element that swallows wheel events:
            // the target never moves, so every evaluation asks for the same
            // scroll until a programmatic scroll finally brings it in.
            return {
              result: {
                type: "object",
                value: {
                  scroll: { x: 80, y: 599, deltaX: 0, deltaY: 900 },
                },
              },
            };
          }
          if (scrollClickPointsRemaining > 0) {
            scrollClickPointsRemaining -= 1;
            return {
              result: {
                type: "object",
                value: {
                  scroll: { x: 80, y: 300, deltaX: 0, deltaY: 600 },
                },
              },
            };
          }
          if (
            interceptedClickPointsRemaining > 0 &&
            params.functionDeclaration.includes("elementFromPoint")
          ) {
            interceptedClickPointsRemaining -= 1;
            return {
              result: {
                type: "object",
                value: {
                  error: '<button id="overlay"> intercepts pointer events',
                },
              },
            };
          }
          if (rejectedClickPointsRemaining > 0) {
            rejectedClickPointsRemaining -= 1;
            return {
              result: {
                type: "object",
                value: { error: "element is not visible in the viewport" },
              },
            };
          }
          return {
            result: { type: "object", value: { x: 40, y: 60 } },
          };
        }
        if (params.functionDeclaration.includes("const probe = { seen")) {
          return { result: { type: "boolean", value: true } };
        }
        if (params.functionDeclaration.includes("target.dispatchEvent")) {
          openPendingPopup();
          return {
            result: {
              type: "object",
              value: { seen: false, fallback: true },
            },
          };
        }
        return {
          result: {
            type: "object",
            value: params.arguments?.[0]?.value ?? null,
          },
        };
      }
      if (method === "DOM.resolveNode") {
        const targetId = targetForSession(sessionId);
        return {
          object: {
            type: "object",
            objectId: `element:${targetId}:${params.backendNodeId}`,
          },
        };
      }
      if (method === "Runtime.releaseObject") return {};
      if (method === "Input.insertText") {
        if (ignoredFillInsertionsRemaining > 0) {
          ignoredFillInsertionsRemaining -= 1;
        } else {
          fillInsertionCount += 1;
          fillText = fillTransform
            ? fillTransform(params.text, fillText, fillInsertionCount)
            : params.text;
        }
        return {};
      }
      if (method === "Input.dispatchKeyEvent") {
        if (params.type === "rawKeyDown" && params.key === "Delete") {
          fillText = "";
        }
        return {};
      }
      if (method === "DOM.setFileInputFiles") {
        if (dialogOnNextFileSet) {
          const dialog = dialogOnNextFileSet;
          dialogOnNextFileSet = null;
          pendingDialogs.set(sessionId, dialog);
          const error = new Error(
            "a JavaScript dialog opened while DOM.setFileInputFiles was running",
          );
          error.code = "EGO_PAGE_DIALOG_OPENED";
          error.dialog = dialog;
          throw error;
        }
        return {};
      }
      if (method === "Network.enable") {
        if (!networkSessions.has(sessionId)) {
          networkRequests.set(sessionId, new Set());
          networkLastActivityAt.set(sessionId, nowMs);
        }
        networkSessions.add(sessionId);
        return {};
      }
      if (method === "Network.disable") {
        networkSessions.delete(sessionId);
        networkRequests.delete(sessionId);
        networkLastActivityAt.delete(sessionId);
        return {};
      }
      if (method === "Browser.getVersion") {
        return { product: "Ego Lite/Test" };
      }
      if (method === "DOM.scrollIntoViewIfNeeded") {
        trapClickPoints = false;
        return {};
      }
      if (method === "Input.dispatchMouseEvent") {
        if (params.type === "mouseWheel") nowMs += wheelDispatchDurationMs;
        if (timeoutNextMouseDispatch) {
          timeoutNextMouseDispatch = false;
          throw new Error("CDP request timed out: Input.dispatchMouseEvent");
        }
        if (params.type === "mouseReleased") {
          if (loseSessionOnNextMouseRelease) {
            loseSessionOnNextMouseRelease = false;
            throw new Error("Session with given id not found");
          }
          if (dialogOnNextClick) {
            const dialog = dialogOnNextClick;
            dialogOnNextClick = null;
            pendingDialogs.set(sessionId, dialog);
            const error = new Error(
              "a JavaScript dialog opened while Input.dispatchMouseEvent was running",
            );
            error.code = "EGO_PAGE_DIALOG_OPENED";
            error.dialog = dialog;
            throw error;
          }
          if (fileChooserOnNextClick) {
            if (activeFileChooserWaiter) {
              activeFileChooserWaiter.emit(fileChooserOnNextClick);
            } else {
              systemFileChooserOpened = true;
            }
            fileChooserOnNextClick = null;
          }
          if (navigateOnNextClickUrl) {
            const targetId = targetForSession(sessionId);
            tabs.get(targetId).url = navigateOnNextClickUrl;
            tabs.get(targetId).title = navigateOnNextClickUrl;
            navigateOnNextClickUrl = null;
          }
          openPendingPopup();
        }
        return {};
      }
      if (method === "Target.activateTarget") {
        activeTarget = params.targetId;
        return { success: true };
      }
      if (method === "Target.setDiscoverTargets") return {};
      if (method === "Page.handleJavaScriptDialog") {
        if (!pendingDialogs.has(sessionId)) {
          throw new Error("No dialog is showing");
        }
        pendingDialogs.delete(sessionId);
        return {};
      }
      if (method === "Target.closeTarget") {
        tabs.delete(params.targetId);
        if (activeTarget === params.targetId) activeTarget = null;
        return { success: true };
      }
      if (method === "Target.detachFromTarget") return {};
      if (method === "Page.screencastFrameAck") return {};
      throw new Error(`unexpected CDP method ${method}`);
    },
    async showAgentMousePosition(x, y) {
      calls.push(["showAgentMousePosition", x, y]);
    },
    async withTemporaryClipboardText(text, action) {
      calls.push(["clipboard", "write", text]);
      try {
        return await action();
      } finally {
        calls.push(["clipboard", "restore"]);
      }
    },
    async snapshot(options = {}) {
      const tab = tabs.get(activeTarget);
      snapshotOptions.push({ ...options });
      calls.push(["snapshot", activeTarget]);
      return {
        content: `snapshot:${tab?.url}`,
        refs: [
          {
            backendNodeId: 21,
            role: "button",
            name: "Run action",
          },
        ],
      };
    },
    async screenshot(path, options, sessionId) {
      calls.push(["screenshot", path, options, sessionId]);
      return path || "/tmp/generated-shot.png";
    },
    pendingDialog(sessionId) {
      return pendingDialogs.get(sessionId) || null;
    },
    prepareFileChooser(sessionId, { timeoutMs, cancel }) {
      calls.push(["prepareFileChooser", sessionId, { timeoutMs, cancel }]);
      let observed;
      let resolveEvent;
      let rejectEvent;
      const event = new Promise((resolve, reject) => {
        resolveEvent = resolve;
        rejectEvent = reject;
      });
      const waiter = {
        ready: Promise.resolve(),
        event,
        peek: () => observed,
        emit(value) {
          observed = value;
          resolveEvent(value);
        },
        async dispose(reason) {
          calls.push(["disposeFileChooser", sessionId, reason?.message]);
          if (activeFileChooserWaiter === waiter) {
            activeFileChooserWaiter = null;
          }
          if (!observed && reason) rejectEvent(reason);
        },
      };
      activeFileChooserWaiter = waiter;
      return waiter;
    },
    drainEvents(sessionId) {
      const events = pageEvents.get(sessionId) || [];
      pageEvents.set(sessionId, []);
      return events;
    },
    async ensureNetworkTracking(sessionIds) {
      for (const sessionId of new Set(sessionIds)) {
        if (!networkSessions.has(sessionId)) {
          await services.cdp("Network.enable", {}, sessionId);
        }
      }
    },
    async pageNetworkSessions(sessionId) {
      return [sessionId];
    },
    networkActivity(sessionIds) {
      let tracking = sessionIds.length > 0;
      let inflight = 0;
      let lastActivityAt = 0;
      for (const sessionId of new Set(sessionIds)) {
        if (!networkSessions.has(sessionId)) {
          tracking = false;
          continue;
        }
        inflight += networkRequests.get(sessionId)?.size ?? 0;
        lastActivityAt = Math.max(
          lastActivityAt,
          networkLastActivityAt.get(sessionId) ?? 0,
        );
      }
      return { tracking, inflight, lastActivityAt };
    },
    ensureSession: ensureTargetSession,
    async ensureFrameSessions() {
      return new Map();
    },
    invalidateSession(targetId) {
      calls.push(["invalidateSession", targetId]);
    },
    setPreferredTarget(targetId) {
      calls.push(["setPreferredTarget", targetId]);
    },
    supportsBackgroundPageDiscovery: () => true,
    async ensureTargetDiscovery(spaceId) {
      calls.push(["ensureTargetDiscovery", spaceId]);
      return targetDiscovery;
    },
    subscribeBrowserEvents(listener) {
      browserEventListeners.add(listener);
      return () => browserEventListeners.delete(listener);
    },
    now: () => nowMs,
    sleep: async (ms) => {
      sleepDurations.push(ms);
      nowMs += ms;
    },
  };
  return {
    activeTarget: () => activeTarget,
    calls,
    gate,
    rootDir,
    services,
    sleepDurations,
    snapshotOptions,
    tabs,
    addExternalTab(targetId, url, { active = false, ...details } = {}) {
      tabs.set(targetId, { targetId, url, title: url, active, ...details });
      if (active) activeTarget = targetId;
    },
    openPopupOnNextClick(url) {
      popupOnNextClick = url;
    },
    setTargetDiscovery(enabled) {
      targetDiscovery = enabled;
    },
    setDomActivity(value) {
      domActivity = value;
    },
    setFileInputClicked(value) {
      fileInputClicked = value;
    },
    emitFileChooser(value = { backendNodeId: 91 }) {
      activeFileChooserWaiter?.emit(value);
    },
    markNetworkTracked(sessionId, { lastActivityAt = 0 } = {}) {
      networkSessions.add(sessionId);
      networkLastActivityAt.set(sessionId, lastActivityAt);
    },
    openFileChooserOnNextClick(options = {}) {
      fileChooserOnNextClick = {
        backendNodeId: options.backendNodeId ?? 71,
        frameId: options.frameId ?? "frame-1",
        mode: options.mode ?? "selectSingle",
      };
    },
    systemFileChooserOpened: () => systemFileChooserOpened,
    timeoutNextMouseDispatch() {
      timeoutNextMouseDispatch = true;
    },
    loseSessionOnNextMouseRelease() {
      loseSessionOnNextMouseRelease = true;
    },
    loseFrameOnNextResolution(failure) {
      loseFrameOnNextResolution = failure;
    },
    replyWithCdpError(method, reply) {
      cdpErrorReplies.set(method, reply);
    },
    openDialogOnNextClick(dialog = {}) {
      dialogOnNextClick = {
        type: dialog.type ?? "alert",
        message: dialog.message ?? "Confirm action",
        url: dialog.url ?? "https://example.test/dialog",
        ...(dialog.defaultPrompt === undefined
          ? {}
          : { defaultPrompt: dialog.defaultPrompt }),
      };
    },
    openDialogOnNextFileSet(dialog = {}) {
      dialogOnNextFileSet = {
        type: dialog.type ?? "confirm",
        message: dialog.message ?? "Replace the current project?",
        url: dialog.url ?? "https://example.test/upload",
        ...(dialog.defaultPrompt === undefined
          ? {}
          : { defaultPrompt: dialog.defaultPrompt }),
      };
    },
    rejectNextClickPoint() {
      rejectedClickPointsRemaining = 1;
    },
    rejectClickPoints(count) {
      rejectedClickPointsRemaining = count;
    },
    interceptNextClickPoint() {
      interceptedClickPointsRemaining = 1;
    },
    interceptClickPoints(count) {
      interceptedClickPointsRemaining = count;
    },
    scrollNextClickPoint(count = 1) {
      scrollClickPointsRemaining = count;
    },
    trapClickPoints() {
      trapClickPoints = true;
    },
    setWheelDispatchDuration(ms) {
      wheelDispatchDurationMs = ms;
    },
    navigateOnNextClick(url) {
      navigateOnNextClickUrl = url;
    },
    configureFill({
      kind = "input",
      initialText = "",
      ignoreInsertions = 0,
      transform = null,
    }) {
      fillElementKind = kind;
      fillText = initialText;
      fillTransform = transform;
      fillInsertionCount = 0;
      ignoredFillInsertionsRemaining = ignoreInsertions;
    },
    configureFocusResult(result) {
      focusResult = result;
    },
    configureUnsafeFillActivation(target) {
      unsafeFillActivationTarget = target;
    },
    configureSelectOptions(options) {
      selectOptions = options.map((option) => ({ ...option }));
    },
    fillText: () => fillText,
    setElementState({ present = true, visible = true }) {
      elementPresent = present;
      elementVisible = visible;
    },
    setDocumentLifecycle({ readyState, domContentLoaded: loaded }) {
      documentReadyState = readyState;
      domContentLoaded = loaded;
    },
    timeoutNextLifecycleEvaluation() {
      timeoutNextLifecycleEvaluate = true;
    },
    timeoutNextUrlEvaluation() {
      timeoutNextUrlEvaluate = true;
    },
    setWaitFunctionResults(results) {
      waitFunctionResults = [...results];
    },
    failNextFetch(message) {
      fetchFailure = message;
    },
    setSession(targetId, sessionId) {
      sessionOverrides.set(targetId, sessionId);
    },
    selectedValues() {
      return [...selectedValues];
    },
    emitPageEvent(targetId, method, params = {}) {
      const sessionId = `session:${targetId}`;
      if (networkSessions.has(sessionId)) {
        const requests = networkRequests.get(sessionId) || new Set();
        if (method === "Network.requestWillBeSent" && params.requestId) {
          requests.add(params.requestId);
          networkLastActivityAt.set(sessionId, nowMs);
        } else if (
          (method === "Network.loadingFinished" ||
            method === "Network.loadingFailed") &&
          params.requestId
        ) {
          requests.delete(params.requestId);
          networkLastActivityAt.set(sessionId, nowMs);
        }
        networkRequests.set(sessionId, requests);
      }
      const events = pageEvents.get(sessionId) || [];
      events.push({ sessionId, method, params });
      pageEvents.set(sessionId, events);
    },
    emitBrowserEvent(method, params = {}) {
      for (const listener of [...browserEventListeners]) {
        listener({ method, params });
      }
    },
  };
}

/**
 * Shape a test snapshot like the browser's protocol 2 result: the text is
 * rendered on first read of `content`, with each ref whose `pageRefIds` slot
 * is non-zero printed under that public id.
 */
function nativeSnapshot(result) {
  if (!result || !Array.isArray(result.refs)) return result;
  if ("pageRefIds" in result || result.refs.length === 0) {
    return result.snapshotVersion === 2
      ? result
      : { snapshotVersion: 2, ...result };
  }
  const { content: text, ...rest } = result;
  const nativeIds = result.refs.map((ref) =>
    String(ref.refId ?? ref.backendNodeId),
  );
  let rendered;
  return {
    snapshotVersion: 2,
    ...rest,
    pageRefIds: null,
    get content() {
      if (rendered === undefined && typeof text === "string") {
        const publicIds = new Map();
        nativeIds.forEach((id, i) => {
          if (this.pageRefIds?.[i])
            publicIds.set(id, String(this.pageRefIds[i]));
        });
        // "[ref=1]" inside a quoted name is page text, not metadata.
        rendered = text.replace(
          /"(?:\\.|[^"\\])*"|\[ref=([^,\]]+)/g,
          (match, id) =>
            publicIds.has(id) ? `[ref=${publicIds.get(id)}` : match,
        );
      }
      return rendered ?? text;
    },
  };
}

function taskForRound(fixture, roundId, overrides = {}) {
  const services = {
    ledger: new PageLedgerStore({ rootDir: fixture.rootDir }),
    ...fixture.services,
    ...overrides,
  };
  const snapshot = services.snapshot;
  if (snapshot) {
    services.snapshot = async (...args) =>
      nativeSnapshot(await snapshot(...args));
  }
  return createTaskSpaceHandle(
    { id: 7, name: "research", ownership: "agent" },
    services,
  );
}

async function openTestPage(task, url, gotoOptions = {}) {
  const page = await task.newPage();
  await page.goto(url, gotoOptions);
  return page;
}

async function waitForLedgerTarget(ledger, spaceId, targetId) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const entry = Object.entries((await ledger.read(spaceId)).pages).find(
      ([, page]) => page.targetId === targetId,
    );
    if (entry) return { label: entry[0], ...entry[1] };
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ledger target ${targetId}`);
}

test("the pre-existing tab baseline becomes an unknown-origin Page without a popup notice", async () => {
  await withFixture(async (fixture) => {
    resetPageNotices();
    fixture.addExternalTab("target-existing", "https://example.test/existing");
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const task = taskForRound(fixture, "round-a", { ledger });

    await initializeTaskSpaceHandle(task);
    const page = await openTestPage(task, "https://example.test/managed");

    assert.equal(page.label, "p2");
    assert.deepEqual((await ledger.read(7)).pages.p1, {
      targetId: "target-existing",
      openedBy: "unknown",
    });
    assert.deepEqual(consumeUnhandledPageNotices(), []);
  });
});

test("a created TaskSpace manages its sole default tab as agent page p1", async () => {
  await withFixture(async (fixture) => {
    fixture.addExternalTab("target-initial", "chrome://newtab/", {
      active: true,
    });
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const task = taskForRound(fixture, "round-a", { ledger });

    await initializeTaskSpaceHandle(task, { created: true });

    const [initial] = await task.pages();
    assert.equal(initial.label, "p1");
    assert.equal(initial.targetId, "target-initial");
    assert.equal(initial.openedBy, "agent");

    const next = await task.newPage();
    assert.equal(next.label, "p2");
    assert.notEqual(next.targetId, initial.targetId);
  });
});

test("created-space initialization waits for a delayed default tab", async () => {
  await withFixture(async (fixture) => {
    fixture.addExternalTab("target-initial", "chrome://newtab/", {
      active: true,
    });
    let inventories = 0;
    const task = taskForRound(fixture, "round-a", {
      async listTabs() {
        inventories += 1;
        if (inventories === 1) return [];
        return fixture.services.listTabs();
      },
    });

    await initializeTaskSpaceHandle(task, { created: true });

    const [initial] = await task.pages();
    assert.equal(initial.label, "p1");
    assert.equal(initial.targetId, "target-initial");
    assert(inventories >= 2);
  });
});

test("created-space initialization refuses to guess between multiple tabs", async () => {
  await withFixture(async (fixture) => {
    fixture.addExternalTab("target-a", "chrome://newtab/", { active: true });
    fixture.addExternalTab("target-b", "about:blank");
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const task = taskForRound(fixture, "round-a", { ledger });

    await assert.rejects(
      () => initializeTaskSpaceHandle(task, { created: true }),
      /new task space expected one default tab, found 2/,
    );
    assert.deepEqual((await ledger.read(7)).pages, {});
  });
});

test("created-space initialization times out when no default tab appears", async () => {
  await withFixture(async (fixture) => {
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const task = taskForRound(fixture, "round-a", { ledger });

    await assert.rejects(
      () => initializeTaskSpaceHandle(task, { created: true }),
      /new task space did not expose its default tab within 2000ms/,
    );
    assert.deepEqual((await ledger.read(7)).pages, {});
  });
});

test("background target discovery adopts a delayed popup and reports its opener", async () => {
  await withFixture(async (fixture) => {
    resetPageNotices();
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const task = taskForRound(fixture, "round-a", { ledger });
    await initializeTaskSpaceHandle(task);
    const source = await openTestPage(task, "https://example.test/source");
    fixture.addExternalTab("target-delayed", "https://example.test/delayed", {
      openerId: source.targetId,
    });

    fixture.emitBrowserEvent("Target.targetCreated", {
      targetInfo: {
        targetId: "target-delayed",
        type: "page",
        url: "https://example.test/delayed",
        openerId: source.targetId,
      },
    });

    const adopted = await waitForLedgerTarget(ledger, 7, "target-delayed");
    // Wait for discovery to enter the gate before waiting for it to leave.
    // Its ledger write can become visible before it publishes the notice.
    await fixture.services.gate.withSpace(7, () => undefined);
    assert.equal(adopted.label, "p2");
    assert.deepEqual(consumeUnhandledPageNotices(), [
      {
        spaceId: 7,
        targetId: "target-delayed",
        label: "p2",
        openerLabel: "p1",
        url: "https://example.test/delayed",
      },
    ]);
  });
});

test("a popup opened in another task space does not take the space gate", async () => {
  await withFixture(async (fixture) => {
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const gated = [];
    const gate = fixture.services.gate;
    const task = taskForRound(fixture, "round-a", {
      ledger,
      gate: {
        withPage: gate.withPage.bind(gate),
        withSpace(spaceId, operation, mode) {
          gated.push(spaceId);
          return gate.withSpace(spaceId, operation, mode);
        },
      },
    });
    await initializeTaskSpaceHandle(task);
    const source = await openTestPage(task, "https://example.test/source");
    fixture.addExternalTab("target-own", "https://example.test/own", {
      openerId: source.targetId,
    });
    gated.length = 0;

    // Target.targetCreated reaches every TaskSpace. Entering the gate for a
    // popup of another space would select this space and drop that space's
    // CDP sessions (an armed file chooser, for one).
    fixture.emitBrowserEvent("Target.targetCreated", {
      targetInfo: {
        targetId: "target-other-popup",
        type: "page",
        url: "https://example.test/other-popup",
        openerId: "target-other-opener",
      },
    });
    // Discovery handles events in order: once this space's own popup is
    // adopted, the other space's event has been handled as well.
    fixture.emitBrowserEvent("Target.targetCreated", {
      targetInfo: {
        targetId: "target-own",
        type: "page",
        url: "https://example.test/own",
        openerId: source.targetId,
      },
    });
    await waitForLedgerTarget(ledger, 7, "target-own");

    assert.deepEqual(gated, [7]);
  });
});

test("using a delayed popup suppresses its notice before round output", async () => {
  await withFixture(async (fixture) => {
    resetPageNotices();
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const task = taskForRound(fixture, "round-a", { ledger });
    await initializeTaskSpaceHandle(task);
    const source = await openTestPage(task, "https://example.test/source");
    fixture.addExternalTab("target-delayed", "https://example.test/delayed", {
      openerId: source.targetId,
    });
    fixture.emitBrowserEvent("Target.targetCreated", {
      targetInfo: {
        targetId: "target-delayed",
        type: "page",
        url: "https://example.test/delayed",
        openerId: source.targetId,
      },
    });
    const adopted = await waitForLedgerTarget(ledger, 7, "target-delayed");

    assert.equal(
      await task.page(adopted.label).url(),
      "https://example.test/delayed",
    );
    assert.deepEqual(consumeUnhandledPageNotices(), []);
  });
});

test("tab reconciliation reports a late page without requiring an explicit wait", async () => {
  await withFixture(async (fixture) => {
    resetPageNotices();
    const task = taskForRound(fixture, "round-a");
    const source = await openTestPage(task, "https://example.test/source");
    fixture.addExternalTab("target-delayed", "https://example.test/delayed", {
      openerId: source.targetId,
    });

    const inventory = await task.tabs();
    const adopted = inventory.find(
      (item) => item.targetId === "target-delayed",
    );

    assert.equal(adopted.label, "p2");
    assert.deepEqual(consumeUnhandledPageNotices(), [
      {
        spaceId: 7,
        targetId: "target-delayed",
        label: "p2",
        openerLabel: "p1",
        url: "https://example.test/delayed",
      },
    ]);
  });
});

test("TaskSpace.waitForControl polls in milliseconds without taking control", async () => {
  await withFixture(async (fixture) => {
    let elapsedMs = 0;
    let probes = 0;
    const task = taskForRound(fixture, "round-a", {
      now: () => elapsedMs,
      async sleep(ms) {
        elapsedMs += ms;
      },
      async probeAgentControl() {
        probes += 1;
        return probes >= 3;
      },
    });

    await task.waitForControl({ interval: 25, timeout: 100 });

    assert.equal(probes, 3);
    assert.equal(elapsedMs, 50);
    assert.deepEqual(
      fixture.calls.filter(([name]) => name === "selectSpace"),
      [
        ["selectSpace", 7],
        ["selectSpace", 7],
        ["selectSpace", 7],
      ],
    );
  });
});

test("TaskSpace.waitForControl times out in milliseconds and validates options", async () => {
  await withFixture(async (fixture) => {
    let elapsedMs = 0;
    const task = taskForRound(fixture, "round-a", {
      now: () => elapsedMs,
      async sleep(ms) {
        elapsedMs += ms;
      },
      async probeAgentControl() {
        return false;
      },
    });

    await assert.rejects(
      () => task.waitForControl({ interval: 40, timeout: 90 }),
      /task\.waitForControl timed out after 90ms/,
    );
    assert.equal(elapsedMs, 90);
    await assert.rejects(
      () => task.waitForControl({ interval: 0 }),
      /interval must be a positive number of milliseconds/,
    );
    await assert.rejects(
      () => task.waitForControl({ timeout: 0 }),
      /timeout must be a positive number of milliseconds/,
    );
  });
});

test("Page.waitForTimeout validates and waits in milliseconds without activating the Page", async () => {
  await withFixture(async (fixture) => {
    const waits = [];
    const task = taskForRound(fixture, "round-a", {
      async sleep(ms) {
        waits.push(ms);
      },
    });
    const page = await openTestPage(task, "https://example.test/timer");
    waits.length = 0;
    fixture.calls.length = 0;

    await page.waitForTimeout(125);

    assert.deepEqual(waits, [125]);
    assert.deepEqual(fixture.calls, []);
    await assert.rejects(
      () => page.waitForTimeout(-1),
      /page\.waitForTimeout requires a non-negative number of milliseconds/,
    );
    await assert.rejects(
      () => page.waitForTimeout(Number.POSITIVE_INFINITY),
      /page\.waitForTimeout requires a non-negative number of milliseconds/,
    );
  });
});

test("Page.waitForFunction polls one Page with one JSON argument", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const first = await openTestPage(task, "https://example.test/first");
    const second = await openTestPage(task, "https://example.test/second");
    fixture.setWaitFunctionResults([false, false, true]);
    fixture.calls.length = 0;

    assert.equal(
      await first.waitForFunction(
        ({ selector }) => Boolean(document.querySelector(selector)),
        { selector: "#ready" },
        { timeout: 250, polling: 25 },
      ),
      true,
    );

    const probes = fixture.calls.filter(
      ([kind, method, params, sessionId]) =>
        kind === "cdp" &&
        method === "Runtime.evaluate" &&
        params.expression.includes("__egoWaitForFunction") &&
        sessionId === "session:target-1",
    );
    assert.equal(probes.length, 3);
    assert.match(probes[0][2].expression, /selector.*#ready/);
    assert(
      fixture.calls.some(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Target.activateTarget" &&
          params.targetId === first.targetId,
      ),
      "waitForFunction activates the addressed Page",
    );
    assert.equal(second.targetId, "target-2");
  });
});

test("Page.waitForFunction resolves to true, not the predicate's value", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    const task = taskForRound(fixture, "round-a", {
      // Run the real probe, because the shared fixture answers it with a
      // canned `matched` and would not exercise the coercion.
      async cdp(method, params, sessionId, timeoutMs) {
        if (
          method === "Runtime.evaluate" &&
          params.expression.includes("__egoWaitForFunction")
        ) {
          const value = await runInNewContext(params.expression, {
            location: { href: "https://example.test/wait" },
            document: { title: "wait" },
          });
          return { result: { type: "object", value } };
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/wait");

    for (const predicate of [
      () => "loaded",
      () => ({ status: "ok" }),
      () => 42,
      async () => "loaded",
      "'loaded'",
      "({ status: 'ok' })",
    ]) {
      assert.equal(await page.waitForFunction(predicate), true);
    }
    await assert.rejects(
      () => page.waitForFunction(() => 0, undefined, { timeout: 60 }),
      /page\.waitForFunction timed out after 60ms/,
    );
  });
});

test("Page.waitForFunction validates input and reports its timeout", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");

    await assert.rejects(
      () =>
        page.waitForFunction(() => false, undefined, {
          timeout: 60,
          polling: 25,
        }),
      (error) => {
        assert.match(
          error.message,
          /page\.waitForFunction timed out after 60ms/,
        );
        assert.match(error.message, /page p1/);
        assert.match(
          error.message,
          /last URL was "https:\/\/example\.test\/first"/,
        );
        return true;
      },
    );
    await assert.rejects(
      () => page.waitForFunction(42),
      /page\.waitForFunction expects a function or string expression/,
    );
    await assert.rejects(
      () => page.waitForFunction("document.readyState", { ignored: true }),
      /string expression does not accept an argument/,
    );
    await assert.rejects(
      () => page.waitForFunction(() => true, undefined, { timeout: 0 }),
      /timeout must be a positive number of milliseconds/,
    );
    await assert.rejects(
      () => page.waitForFunction(() => true, undefined, { polling: 0 }),
      /polling must be a positive number of milliseconds/,
    );
    await assert.rejects(
      () => page.waitForFunction(() => false, { timeout: 60 }),
      /options are the third argument.*pass undefined.*Expected: await page\.waitForFunction\(fnOrString, argument\?, \{ timeout\?, polling\? \}\)/,
    );
  });
});

test("Page.waitForFunction timeout points to an unhandled popup", async () => {
  await withFixture(async (fixture) => {
    resetPageNotices();
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/source");
    fixture.openPopupOnNextClick("https://example.test/popup");
    await page.click("#open-popup");

    await assert.rejects(
      () =>
        page.waitForFunction(() => false, undefined, {
          timeout: 60,
          polling: 25,
        }),
      (error) => {
        assert.match(error.message, /popup p2 opened from p1/i);
        assert.match(error.message, /task\.page\("p2"\)/);
        assert.match(error.message, /before retrying the preceding action/i);
        return true;
      },
    );
  });
});

test("Page.evaluate explains that its callback cannot capture Node variables", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");

    await assert.rejects(
      () => page.evaluate(() => missingClosureForE2E),
      (error) => {
        assert.match(
          error.message,
          /ReferenceError: missingClosureForE2E is not defined/,
        );
        assert.match(
          error.message,
          /page\.evaluate\(\) callbacks run inside the Page and cannot access variables from the Node\.js script/,
        );
        assert.match(error.message, /pass JSON data as the second argument/);
        return true;
      },
    );
  });
});

test("v2 methods reject option fields that are absent from the public schema", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    await assert.rejects(
      () => task.newPage({ reuse: true }),
      /task\.newPage does not accept arguments/,
    );
    assert.equal(fixture.tabs.size, 0, "validation runs before creating a tab");

    const page = await openTestPage(task, "https://example.test/options");
    await assert.rejects(
      () => page.click("button", { trial: true }),
      /page\.click received unknown option: trial/,
    );
    await assert.rejects(
      () => task.finish(),
      /task\.finish options must be an object/,
    );
    await assert.rejects(
      () => task.finish({}),
      /task\.finish requires the keep option/,
    );
    assert.equal(task.close, undefined, "TaskSpace has one terminal API");
  });
});

test("TaskSpace uses spaceId and finishes while keeping every managed Page", async () => {
  await withFixture(async (fixture) => {
    const lifecycleCalls = [];
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const services = {
      ledger,
      async handOffTaskSpace() {
        lifecycleCalls.push("handOff");
      },
      async completeTaskSpace() {
        lifecycleCalls.push("finish");
      },
    };
    const task = taskForRound(fixture, "round-a", services);

    assert.equal(task.spaceId, 7);
    assert.equal(task.id, 7, "id remains a compatibility alias");
    await task.handOff();

    const finishTask = taskForRound(fixture, "round-b", services);
    const page = await finishTask.newPage();
    const receipt = await finishTask.finish({ keep: "all" });
    assert.deepEqual(receipt, {
      spaceId: 7,
      closedSpace: false,
      keptManagedLabels: [page.label],
      closedManagedLabels: [],
      preservedUnmanagedCount: 0,
    });
    const retained = await ledger.read(7);
    assert.deepEqual(retained.pages, {
      [page.label]: { targetId: page.targetId, openedBy: "agent" },
    });
    assert.equal(retained.userControlPending, true);
    assert.equal(fixture.tabs.has(page.targetId), true);

    assert.deepEqual(lifecycleCalls, ["handOff", "finish"]);
    assert(
      fixture.calls
        .filter(([name]) => name === "selectSpace")
        .every(([, spaceId]) => spaceId === 7),
    );
  });
});

test("TaskSpace finish keeps named Pages and protects unknown-origin Pages", async () => {
  await withFixture(async (fixture) => {
    const lifecycleCalls = [];
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const task = taskForRound(fixture, "round-a", {
      ledger,
      async completeTaskSpace() {
        lifecycleCalls.push("finish");
      },
      async closeTaskSpace() {
        lifecycleCalls.push("close");
      },
    });
    const p1 = await openTestPage(task, "https://example.test/one");
    const p2 = await openTestPage(task, "https://example.test/two");
    const p3 = await openTestPage(task, "https://example.test/three");
    fixture.addExternalTab("target-user", "https://example.test/user");
    await ledger.addPage(7, "target-user", { openedBy: "unknown" });

    const receipt = await task.finish({ keep: ["p2"] });

    assert.deepEqual(receipt, {
      spaceId: 7,
      closedSpace: false,
      keptManagedLabels: ["p2", "p4"],
      closedManagedLabels: ["p1", "p3"],
      preservedUnmanagedCount: 0,
    });

    assert.deepEqual(lifecycleCalls, ["finish"]);
    assert.deepEqual([...fixture.tabs.keys()].sort(), [
      p2.targetId,
      "target-user",
    ]);
    assert.equal(fixture.tabs.has(p1.targetId), false);
    assert.equal(fixture.tabs.has(p3.targetId), false);
    assert.deepEqual((await ledger.read(7)).pages, {
      p2: { targetId: p2.targetId, openedBy: "agent" },
      p4: { targetId: "target-user", openedBy: "unknown" },
    });
  });
});

test("TaskSpace finish closes the whole space when no Pages are retained", async () => {
  await withFixture(async (fixture) => {
    const lifecycleCalls = [];
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const task = taskForRound(fixture, "round-a", {
      ledger,
      async completeTaskSpace() {
        lifecycleCalls.push("finish");
      },
      async closeTaskSpace() {
        lifecycleCalls.push("close");
      },
    });
    await openTestPage(task, "https://example.test/one");

    const receipt = await task.finish({ keep: [] });

    assert.deepEqual(receipt, {
      spaceId: 7,
      closedSpace: true,
      keptManagedLabels: [],
      closedManagedLabels: ["p1"],
      preservedUnmanagedCount: 0,
    });

    assert.deepEqual(lifecycleCalls, ["close"]);
    assert.equal(
      fixture.calls.some(
        ([name, method]) => name === "cdp" && method === "Target.closeTarget",
      ),
      false,
      "closing the whole space does not close its Pages one by one",
    );
    assert.deepEqual((await ledger.read(7)).pages, {});
  });
});

function finishFixtureTask(fixture, lifecycleCalls) {
  const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
  const task = taskForRound(fixture, "round-a", {
    ledger,
    async completeTaskSpace() {
      lifecycleCalls.push("finish");
    },
    async closeTaskSpace() {
      lifecycleCalls.push("close");
    },
  });
  return { ledger, task };
}

test("TaskSpace finish closes the space after the only Page was closed", async () => {
  await withFixture(async (fixture) => {
    const lifecycleCalls = [];
    const { ledger, task } = finishFixtureTask(fixture, lifecycleCalls);
    const p1 = await openTestPage(task, "https://example.test/one");
    await p1.close();

    const tabs = await task.tabs();
    assert.equal(tabs.length, 1, "page.close leaves a blank anchor tab");
    assert.equal(tabs[0].label, undefined, "the anchor stays unmanaged");
    assert.equal(tabs[0].openedBy, "agent", "the anchor is SDK-owned");

    const receipt = await task.finish({ keep: [] });

    assert.deepEqual(receipt, {
      spaceId: 7,
      closedSpace: true,
      keptManagedLabels: [],
      closedManagedLabels: [],
      preservedUnmanagedCount: 0,
    });
    assert.deepEqual(lifecycleCalls, ["close"]);
    assert.deepEqual((await ledger.read(7)).pages, {});
  });
});

test("TaskSpace finish closes the space when a new Page follows the last close", async () => {
  await withFixture(async (fixture) => {
    const lifecycleCalls = [];
    const { task } = finishFixtureTask(fixture, lifecycleCalls);
    const p1 = await openTestPage(task, "https://example.test/one");
    await p1.close();
    const p2 = await openTestPage(task, "https://example.test/two");
    assert.equal(p2.label, "p2");
    assert.equal((await task.tabs()).length, 2, "anchor and p2 are live");

    const receipt = await task.finish({ keep: [] });

    assert.deepEqual(receipt, {
      spaceId: 7,
      closedSpace: true,
      keptManagedLabels: [],
      closedManagedLabels: ["p2"],
      preservedUnmanagedCount: 0,
    });
    assert.deepEqual(lifecycleCalls, ["close"]);
  });
});

async function finishKeepingFirstPage(fixture, lifecycleCalls) {
  const { task } = finishFixtureTask(fixture, lifecycleCalls);
  const kept = await openTestPage(task, "https://example.test/kept");
  await task.finish({ keep: [kept.label] });
  lifecycleCalls.length = 0;
  return kept.targetId;
}

function capturedRoundOutput() {
  let output = "";
  flushSink(
    {
      write(chunk) {
        output += chunk;
      },
    },
    false,
  );
  resetSink();
  return output;
}

/** The round's final status line, after the round-end refresh. */
async function roundStatusLine() {
  await finalizeRoundStatus();
  const lines = capturedRoundOutput().trimEnd().split("\n");
  return lines.at(-1);
}

test("the round status lists open Pages and follows newPage and close", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const task = taskForRound(fixture, "round-a");
    const p1 = await openTestPage(task, "https://example.test/one");
    await openTestPage(task, "https://example.test/two");
    assert.equal(
      await roundStatusLine(),
      '[7 "research" ready: p1 "https://example.test/one", p2 "https://example.test/two"]',
    );

    await p1.close();
    assert.equal(
      await roundStatusLine(),
      '[7 "research" ready: p2 "https://example.test/two"]',
    );
  });
});

test("the round status shows a bare ready when only the blank anchor is left", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const task = taskForRound(fixture, "round-a");
    const p1 = await openTestPage(task, "https://example.test/one");
    await p1.close();
    assert.equal(await roundStatusLine(), '[7 "research" ready]');
  });
});

test("a TaskSpace handle that was never operated is not listed", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const task = taskForRound(fixture, "round-a");
    await initializeTaskSpaceHandle(task);
    await finalizeRoundStatus();
    assert.equal(capturedRoundOutput(), "");
  });
});

test("the round status does not set the control baseline of a fresh ledger", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const task = taskForRound(fixture, "round-a", { ledger });
    fixture.addExternalTab("target-existing", "https://example.test/existing");
    task.userPage();

    assert.equal(await roundStatusLine(), '[7 "research" ready]');
    assert.equal(
      (await ledger.read(7)).initialized,
      false,
      "tabs from before the first Page call keep their unknown origin",
    );
  });
});

test("the round status does not read a space handed off to the user", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const task = taskForRound(fixture, "round-a", {
      async handOffTaskSpace() {},
    });
    await openTestPage(task, "https://example.test/one");
    await task.handOff();
    fixture.calls.length = 0;

    assert.equal(await roundStatusLine(), '[7 "research" user_control]');
    assert.equal(
      fixture.calls.some(([name]) => name === "selectSpace"),
      false,
      "the user's tabs are not read",
    );
  });
});

test("regaining control after handOff in the same round reports ready again", async () => {
  await withFixture(async (fixture) => {
    for (const regain of [
      (task) => touchTaskSpaceForRound(task),
      (task) => captureTaskSpaceUserBoundary(task),
    ]) {
      resetSink();
      const task = taskForRound(fixture, "round-a", {
        async handOffTaskSpace() {},
      });
      const page = await openTestPage(task, "https://example.test/one");
      await task.handOff();

      const resumed = taskForRound(fixture, "round-a");
      await regain(resumed);
      // A Page operation alone, with no task.pages() call in between.
      await resumed.page(page.label).url();

      assert.match(await roundStatusLine(), /^\[7 "research" ready: /);
      await page.close();
    }
  });
});

test("waitForControl after handOff reports the space ready again", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const task = taskForRound(fixture, "round-a", {
      async handOffTaskSpace() {},
      async probeAgentControl() {
        return true;
      },
    });
    await openTestPage(task, "https://example.test/one");
    await task.handOff();
    await task.waitForControl();

    assert.match(await roundStatusLine(), /^\[7 "research" ready: /);
  });
});

/**
 * A ledger and task whose Nth ledger read (after arming) waits until released,
 * counting tab lists and reconciles so a test can see work after a timeout.
 */
function delayedReadTask(fixture) {
  const store = new PageLedgerStore({ rootDir: fixture.rootDir });
  const probe = { blockRead: 0, release: () => {}, reconciles: 0, tabLists: 0 };
  const ledger = new Proxy(store, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (name === "read") {
        return async (...args) => {
          if (probe.blockRead > 0 && --probe.blockRead === 0) {
            await new Promise((resolve) => {
              probe.release = resolve;
            });
          }
          return value.apply(target, args);
        };
      }
      if (name === "reconcile") {
        return (...args) => {
          probe.reconciles += 1;
          return value.apply(target, args);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const task = taskForRound(fixture, "round-a", {
    ledger,
    async listTabs() {
      probe.tabLists += 1;
      return fixture.services.listTabs();
    },
  });
  return { task, probe };
}

async function expireRefreshDuringRead(probe, nthRead) {
  probe.blockRead = nthRead;
  probe.reconciles = 0;
  probe.tabLists = 0;
  await refreshRoundStatus(20);
  probe.release();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(probe.tabLists, 0, "no tab list after the deadline");
  assert.equal(probe.reconciles, 0, "no ledger write after the deadline");
  assert.equal(
    await roundStatusLine(),
    '[7 "research" unknown (round status deadline reached, check listTaskSpaces())]',
  );
}

test("a timed-out round status refresh starts no browser call or ledger write", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const { task, probe } = delayedReadTask(fixture);
    await openTestPage(task, "https://example.test/one");
    // The second read is the one inside reconciliation.
    await expireRefreshDuringRead(probe, 2);
  });
});

test("a refresh queued behind a busy gate does not select the space after its deadline", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const task = taskForRound(fixture, "round-a");
    await openTestPage(task, "https://example.test/one");
    let releaseGate;
    const busy = fixture.services.gate.withSpace(
      7,
      () =>
        new Promise((resolve) => {
          releaseGate = resolve;
        }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    fixture.calls.length = 0;

    await refreshRoundStatus(20);
    releaseGate();
    await busy;
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(
      fixture.calls.some(([name]) => name === "selectSpace"),
      false,
      "the expired refresh never selects the space",
    );
    assert.equal(
      await roundStatusLine(),
      '[7 "research" unknown (round status deadline reached, check listTaskSpaces())]',
    );
  });
});

test("a timed-out refresh of a fresh ledger lists no tabs", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const { task, probe } = delayedReadTask(fixture);
    task.userPage();
    await expireRefreshDuringRead(probe, 1);
  });
});

test("the round status checks ownership before reading tabs", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    let ownership = "agent";
    const task = taskForRound(fixture, "round-a", {
      async taskSpaceOwnership(spaceId) {
        assert.equal(spaceId, 7);
        return ownership;
      },
    });
    await openTestPage(task, "https://example.test/one");
    ownership = "agentDelegatedToUser";
    assert.equal(await roundStatusLine(), '[7 "research" user_control]');

    await task.tabs();
    ownership = null;
    assert.equal(await roundStatusLine(), '[7 "research" closed]');
  });
});

test("the round status reports finish results without reading the space again", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const lifecycleCalls = [];
    const { task } = finishFixtureTask(fixture, lifecycleCalls);
    const p1 = await openTestPage(task, "https://example.test/one");
    await openTestPage(task, "https://example.test/two");
    await task.finish({ keep: [p1.label] });
    assert.equal(
      await roundStatusLine(),
      '[7 "research" finished: p1 "https://example.test/one" | kept p1 for the user; when the user is done with it (including implicit closure like deciding, buying offline, or cancelling), claim the space and call finish({ keep: [] })]',
    );

    const { task: claimed } = finishFixtureTask(fixture, lifecycleCalls);
    fixture.addExternalTab("target-user", "https://example.test/user");
    await claimed.pages();
    assert.equal(
      await roundStatusLine(),
      '[7 "research" ready: p1 "https://example.test/one", p3 "https://example.test/user" (user)]',
      "kept labels continue after a claim and the user's tab is marked",
    );

    await claimed.finish({ keep: [] });
    assert.equal(
      await roundStatusLine(),
      '[7 "research" finished: p3 "https://example.test/user" (user)]',
    );
  });
});

test("the round status suggests reusing a Page once the task has five open", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const lifecycleCalls = [];
    const { task } = finishFixtureTask(fixture, lifecycleCalls);
    const kept = await openTestPage(task, "https://example.test/kept");
    await task.finish({ keep: [kept.label] });

    const { task: claimed } = finishFixtureTask(fixture, lifecycleCalls);
    fixture.addExternalTab("target-user", "https://example.test/user");
    const opened = [];
    for (let index = 0; index < 4; index += 1) {
      opened.push(await claimed.newPage());
    }
    assert.doesNotMatch(await roundStatusLine(), /you opened/);

    opened.push(await claimed.newPage());
    const labels = opened.map((page) => page.label).join(", ");
    assert.match(
      await roundStatusLine(),
      new RegExp(
        `\\(user\\).* \\| you opened 5 Pages \\(${labels}\\); keep at most 5 open — close finished extra Pages with page\\.close\\(\\) or reuse them with goto\\(\\)\\]$`,
      ),
      "the Page kept by finish() and the user's Page are not offered",
    );

    await opened[0].close();
    assert.doesNotMatch(await roundStatusLine(), /you opened/);
  });
});

test("a Page kept in a space the user created is not reported for closing", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const task = createTaskSpaceHandle(
      { id: 7, name: "research", ownership: "agent", createdBy: "user" },
      {
        ledger: new PageLedgerStore({ rootDir: fixture.rootDir }),
        ...fixture.services,
        async completeTaskSpace() {},
      },
    );
    const kept = await openTestPage(task, "https://example.test/one");
    await task.finish({ keep: [kept.label] });
    assert.equal(
      await roundStatusLine(),
      '[7 "research" finished: p1 "https://example.test/one"]',
    );
  });
});

test("the round status reports a closed space", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const { task } = finishFixtureTask(fixture, []);
    await openTestPage(task, "https://example.test/one");
    await task.finish({ keep: [] });
    assert.equal(await roundStatusLine(), '[7 "research" closed]');
  });
});

test("an unhandled popup is reported in the status line instead of a separate block", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const task = taskForRound(fixture, "round-a");
    await initializeTaskSpaceHandle(task);
    const source = await openTestPage(task, "https://example.test/source");
    fixture.addExternalTab("target-popup", "https://example.test/popup", {
      openerId: source.targetId,
    });
    await task.tabs();

    await finalizeRoundStatus();
    const output = capturedRoundOutput();
    assert.doesNotMatch(output, /\[ego-browser:pages\]/);
    assert.match(
      output,
      /\[7 "research" ready: p1 "https:\/\/example\.test\/source", p2 "https:\/\/example\.test\/popup" \(new from p1\)\]\n$/,
    );
  });
});

test("a claimed space continues with the kept Page label and closes with keep: []", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const lifecycleCalls = [];
    const keptTarget = await finishKeepingFirstPage(fixture, lifecycleCalls);

    const { task: claimed } = finishFixtureTask(fixture, lifecycleCalls);
    const pages = await claimed.pages();
    assert.deepEqual(
      pages.map((page) => [page.label, page.targetId]),
      [["p1", keptTarget]],
      "the kept Page keeps its label after the claim",
    );
    assert.equal(
      await claimed.page("p1").url(),
      "https://example.test/kept",
      "the label works without adopt",
    );

    const receipt = await claimed.finish({ keep: [] });

    assert.deepEqual(receipt, {
      spaceId: 7,
      closedSpace: true,
      keptManagedLabels: [],
      closedManagedLabels: ["p1"],
      preservedUnmanagedCount: 0,
    });
    assert.deepEqual(lifecycleCalls, ["close"]);
    assert.doesNotMatch(capturedRoundOutput(), /left \d+ tab/);
  });
});

test("a claimed space closes when every adopted Page is closed before finish", async () => {
  await withFixture(async (fixture) => {
    const lifecycleCalls = [];
    await finishKeepingFirstPage(fixture, lifecycleCalls);

    const { task: claimed } = finishFixtureTask(fixture, lifecycleCalls);
    await claimed.adopt((await claimed.tabs())[0].page);
    for (const page of await claimed.pages()) await page.close();
    assert.equal((await claimed.pages()).length, 0);

    const receipt = await claimed.finish({ keep: [] });

    assert.equal(receipt.closedSpace, true);
    assert.deepEqual(lifecycleCalls, ["close"]);
  });
});

test("a three-reply conversation closes the space it kept and claimed twice", async () => {
  await withFixture(async (fixture) => {
    const lifecycleCalls = [];
    const keptTarget = await finishKeepingFirstPage(fixture, lifecycleCalls);

    const { task: followUp } = finishFixtureTask(fixture, lifecycleCalls);
    const page = followUp.page("p1");
    await page.goto("https://example.test/follow-up");
    assert.equal(page.targetId, keptTarget);
    const second = await openTestPage(followUp, "https://example.test/second");
    assert.equal(second.label, "p2", "label numbering continues after a claim");
    const kept = await followUp.finish({ keep: [page.label] });
    assert.equal(kept.closedSpace, false);
    assert.deepEqual(kept.closedManagedLabels, ["p2"]);
    assert.deepEqual(lifecycleCalls, ["finish"]);

    lifecycleCalls.length = 0;
    const { task: summary } = finishFixtureTask(fixture, lifecycleCalls);
    assert.deepEqual(
      (await summary.pages()).map((item) => item.label),
      ["p1"],
    );
    const receipt = await summary.finish({ keep: [] });

    assert.equal(receipt.closedSpace, true);
    assert.deepEqual(lifecycleCalls, ["close"]);
  });
});

test("a claimed space closes with every tab kept by keep all", async () => {
  await withFixture(async (fixture) => {
    const lifecycleCalls = [];
    const { task } = finishFixtureTask(fixture, lifecycleCalls);
    await openTestPage(task, "https://example.test/one");
    await openTestPage(task, "https://example.test/two");
    await task.finish({ keep: "all" });
    lifecycleCalls.length = 0;

    const { task: claimed } = finishFixtureTask(fixture, lifecycleCalls);
    const receipt = await claimed.finish({ keep: [] });

    assert.equal(receipt.closedSpace, true);
    assert.equal(receipt.preservedUnmanagedCount, 0);
    assert.deepEqual(lifecycleCalls, ["close"]);
  });
});

test("a claim forgets a kept tab the user closed in the meantime", async () => {
  await withFixture(async (fixture) => {
    const lifecycleCalls = [];
    const { ledger, task } = finishFixtureTask(fixture, lifecycleCalls);
    const closedByUser = await openTestPage(task, "https://example.test/one");
    const stillOpen = await openTestPage(task, "https://example.test/two");
    await task.finish({ keep: "all" });
    lifecycleCalls.length = 0;
    fixture.tabs.delete(closedByUser.targetId);

    const { task: claimed } = finishFixtureTask(fixture, lifecycleCalls);
    assert.equal((await claimed.tabs()).length, 1);
    assert.deepEqual((await ledger.read(7)).pages, {
      [stillOpen.label]: { targetId: stillOpen.targetId, openedBy: "agent" },
    });

    const receipt = await claimed.finish({ keep: [] });
    assert.equal(receipt.closedSpace, true);
    assert.deepEqual(lifecycleCalls, ["close"]);
  });
});

test("a kept tab of unknown origin stays protected after a claim", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const lifecycleCalls = [];
    const { ledger, task } = finishFixtureTask(fixture, lifecycleCalls);
    const agentPage = await openTestPage(task, "https://example.test/agent");
    fixture.addExternalTab("target-user", "https://example.test/user");
    await ledger.keepUnmanaged(7, "target-user", "unknown");
    const userTab = (await task.tabs()).find(
      (tab) => tab.targetId === "target-user",
    );
    const adopted = await task.adopt(userTab.page);
    assert.equal(adopted.openedBy, "unknown");
    await task.finish({ keep: "all" });
    lifecycleCalls.length = 0;
    resetSink();

    const { task: claimed } = finishFixtureTask(fixture, lifecycleCalls);
    const origins = Object.fromEntries(
      (await claimed.tabs()).map((tab) => [tab.targetId, tab.openedBy]),
    );
    assert.deepEqual(origins, {
      [agentPage.targetId]: "agent",
      "target-user": "unknown",
    });

    const receipt = await claimed.finish({ keep: [] });

    assert.equal(receipt.closedSpace, false);
    assert.deepEqual(lifecycleCalls, ["finish"]);
    assert.equal(fixture.tabs.has(agentPage.targetId), false);
    assert.equal(fixture.tabs.has("target-user"), true);
    // The status line replaces finish()'s own notice: the space stays open
    // for the user with their Page marked.
    assert.match(capturedRoundOutput(), / finished: p2 "[^"]*" \(user\)\]\n$/);
  });
});

test("finish keep all reports every kept Page in the status line", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const lifecycleCalls = [];
    await finishKeepingFirstPage(fixture, lifecycleCalls);
    fixture.addExternalTab("target-user", "https://example.test/user");

    const { task: claimed } = finishFixtureTask(fixture, lifecycleCalls);
    const receipt = await claimed.finish({ keep: "all" });

    assert.equal(receipt.closedSpace, false);
    assert.deepEqual(receipt.keptManagedLabels, ["p1", "p2"]);
    assert.equal(receipt.preservedUnmanagedCount, 0);
    assert.match(
      capturedRoundOutput(),
      / finished: p1 "[^"]*", p2 "[^"]*" \(user\) \| kept p1 for the user; when the user is done with it \(including implicit closure like deciding, buying offline, or cancelling\), .*\]\n$/,
    );
  });
});

test("TaskSpace finish protects a tab opened while the user owned the space", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const lifecycleCalls = [];
    const keptTarget = await finishKeepingFirstPage(fixture, lifecycleCalls);
    fixture.addExternalTab("target-user", "https://example.test/user");

    const { task: claimed } = finishFixtureTask(fixture, lifecycleCalls);
    const origins = Object.fromEntries(
      (await claimed.tabs()).map((tab) => [tab.targetId, tab.openedBy]),
    );
    assert.deepEqual(origins, {
      [keptTarget]: "agent",
      "target-user": "unknown",
    });
    const userPage = (await claimed.pages()).find(
      (page) => page.targetId === "target-user",
    );
    assert.equal(
      userPage.label,
      "p2",
      "the user's tab is a Page after the claim",
    );
    assert.equal(await userPage.url(), "https://example.test/user");
    const receipt = await claimed.finish({ keep: [] });

    assert.equal(receipt.closedSpace, false);
    assert.deepEqual(receipt.keptManagedLabels, ["p2"]);
    assert.deepEqual(receipt.closedManagedLabels, ["p1"]);
    assert.equal(receipt.preservedUnmanagedCount, 0);
    assert.deepEqual(lifecycleCalls, ["finish"]);
    assert.equal(fixture.tabs.has(keptTarget), false, "the kept tab is closed");
    assert.equal(fixture.tabs.has("target-user"), true, "the user tab remains");
    assert.match(capturedRoundOutput(), / finished: p2 "[^"]*" \(user\)\]\n$/);
    resetSink();
  });
});

test("TaskSpace finish closes an earlier kept agent Page that keep does not name", async () => {
  await withFixture(async (fixture) => {
    const lifecycleCalls = [];
    const keptTarget = await finishKeepingFirstPage(fixture, lifecycleCalls);

    const { task: second } = finishFixtureTask(fixture, lifecycleCalls);
    const secondPage = await openTestPage(second, "https://example.test/two");
    const receipt = await second.finish({ keep: [secondPage.label] });
    assert.equal(receipt.closedSpace, false);
    assert.deepEqual(receipt.closedManagedLabels, ["p1"]);
    assert.equal(fixture.tabs.has(keptTarget), false, "keep names what stays");

    const { task: third } = finishFixtureTask(fixture, lifecycleCalls);
    const keepAll = await third.finish({ keep: "all" });
    assert.equal(keepAll.closedSpace, false);
    assert.deepEqual(keepAll.keptManagedLabels, [secondPage.label]);

    lifecycleCalls.length = 0;
    const { task: last } = finishFixtureTask(fixture, lifecycleCalls);
    const closing = await last.finish({ keep: [] });
    assert.equal(closing.closedSpace, true, "origin survives repeated rounds");
    assert.deepEqual(lifecycleCalls, ["close"]);
  });
});

test("a claimed space closes when its kept tab is adopted but not closed before finish", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    const lifecycleCalls = [];
    const keptTarget = await finishKeepingFirstPage(fixture, lifecycleCalls);

    const { task: claimed } = finishFixtureTask(fixture, lifecycleCalls);
    const [tab] = await claimed.tabs();
    assert.equal(tab.targetId, keptTarget);
    const adopted = await claimed.adopt(tab.page);
    assert.equal(adopted.openedBy, "agent");

    const receipt = await claimed.finish({ keep: [] });
    assert.equal(receipt.closedSpace, true);
    assert.deepEqual(receipt.closedManagedLabels, [adopted.label]);
    assert.deepEqual(lifecycleCalls, ["close"]);
    assert.doesNotMatch(capturedRoundOutput(), /did not close/);
  });
});

test("TaskSpace finish closes the SDK anchor tab when a Page is kept", async () => {
  await withFixture(async (fixture) => {
    const lifecycleCalls = [];
    const { task } = finishFixtureTask(fixture, lifecycleCalls);
    const p1 = await openTestPage(task, "https://example.test/one");
    await p1.close();
    const anchorTargetId = (await task.tabs())[0].targetId;
    const p2 = await openTestPage(task, "https://example.test/two");

    const receipt = await task.finish({ keep: ["p2"] });

    assert.deepEqual(receipt, {
      spaceId: 7,
      closedSpace: false,
      keptManagedLabels: ["p2"],
      closedManagedLabels: [],
      preservedUnmanagedCount: 0,
    });
    assert.deepEqual(lifecycleCalls, ["finish"]);
    assert.equal(
      fixture.tabs.has(anchorTargetId),
      false,
      "the anchor is closed",
    );
    assert.equal(fixture.tabs.has(p2.targetId), true, "the kept Page remains");
  });
});

test("TaskSpace finish closes the SDK anchor tab but keeps user tabs", async () => {
  await withFixture(async (fixture) => {
    const lifecycleCalls = [];
    const { ledger, task } = finishFixtureTask(fixture, lifecycleCalls);
    const p1 = await openTestPage(task, "https://example.test/one");
    await p1.close();
    const anchorTargetId = (await task.tabs())[0].targetId;
    fixture.addExternalTab("target-user", "https://example.test/user");
    await ledger.keepUnmanaged(7, "target-user", "unknown");
    const p2 = await openTestPage(task, "https://example.test/two");

    const userLabel = (await task.tabs()).find(
      (tab) => tab.targetId === "target-user",
    ).label;

    const receipt = await task.finish({ keep: [] });

    assert.deepEqual(receipt, {
      spaceId: 7,
      closedSpace: false,
      keptManagedLabels: [userLabel],
      closedManagedLabels: [p2.label],
      preservedUnmanagedCount: 0,
    });
    assert.equal(
      fixture.tabs.has(p2.targetId),
      false,
      "the Agent Page is closed",
    );
    assert.deepEqual(lifecycleCalls, ["finish"]);
    assert.equal(
      fixture.tabs.has(anchorTargetId),
      false,
      "the anchor is closed",
    );
    assert.equal(fixture.tabs.has("target-user"), true, "the user tab remains");
  });
});

test("TaskSpace finish closes a space whose only tab is the SDK anchor, even with keep all", async () => {
  await withFixture(async (fixture) => {
    const lifecycleCalls = [];
    const { task } = finishFixtureTask(fixture, lifecycleCalls);
    const p1 = await openTestPage(task, "https://example.test/one");
    await p1.close();
    const anchorTargetId = (await task.tabs())[0].targetId;

    const receipt = await task.finish({ keep: "all" });

    assert.deepEqual(receipt, {
      spaceId: 7,
      closedSpace: true,
      keptManagedLabels: [],
      closedManagedLabels: [],
      preservedUnmanagedCount: 0,
    });
    assert.deepEqual(lifecycleCalls, ["close"]);
    assert.ok(anchorTargetId, "there was nothing to keep but the anchor");
  });
});

test("TaskSpace finish keeps unknown-origin Pages even with an empty keep list", async () => {
  await withFixture(async (fixture) => {
    const lifecycleCalls = [];
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const task = taskForRound(fixture, "round-a", {
      ledger,
      async completeTaskSpace() {
        lifecycleCalls.push("finish");
      },
      async closeTaskSpace() {
        lifecycleCalls.push("close");
      },
    });
    const agentPage = await openTestPage(task, "https://example.test/agent");
    fixture.addExternalTab("target-user", "https://example.test/user");
    await ledger.keepUnmanaged(7, "target-user", "unknown");

    const receipt = await task.finish({ keep: [] });

    assert.deepEqual(receipt, {
      spaceId: 7,
      closedSpace: false,
      keptManagedLabels: ["p2"],
      closedManagedLabels: ["p1"],
      preservedUnmanagedCount: 0,
    });

    assert.deepEqual(lifecycleCalls, ["finish"]);
    assert.equal(fixture.tabs.has(agentPage.targetId), false);
    assert.equal(fixture.tabs.has("target-user"), true);
  });
});

test("TaskSpace finish validates every retained label before closing Pages", async () => {
  await withFixture(async (fixture) => {
    const lifecycleCalls = [];
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const task = taskForRound(fixture, "round-a", {
      ledger,
      async completeTaskSpace() {
        lifecycleCalls.push("finish");
      },
      async closeTaskSpace() {
        lifecycleCalls.push("close");
      },
    });
    const p1 = await openTestPage(task, "https://example.test/one");
    const p2 = await openTestPage(task, "https://example.test/two");

    await assert.rejects(
      () => task.finish({ keep: ["p2", "missing"] }),
      /page label not found: missing/,
    );

    assert.deepEqual(lifecycleCalls, []);
    assert.equal(fixture.tabs.has(p1.targetId), true);
    assert.equal(fixture.tabs.has(p2.targetId), true);
    assert.deepEqual(Object.keys((await ledger.read(7)).pages), ["p1", "p2"]);
  });
});

test("Page reports existing labels when an Agent uses one it never created", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    await openTestPage(task, "https://example.test/one");

    const guessed = task.page("p2");
    assert.ok(guessed, "task.page returns a handle even for an unknown label");
    await assert.rejects(
      () => guessed.url(),
      (error) => {
        assert.match(error.message, /^page label not found: p2\. /);
        assert.match(
          error.message,
          /Managed Pages in task space "research": p1\./,
        );
        assert.match(error.message, /await task\.newPage\(\)/);
        return true;
      },
    );
  });
});

test("Page reports a finished task when used after finish in the same round", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", {
      async completeTaskSpace() {},
    });
    const page = await openTestPage(task, "https://example.test/one");
    await task.finish({ keep: ["p1"] });

    await assert.rejects(
      () => page.url(),
      /^Error: page p1: task space "research" already finished; do not use Pages after task\.finish\(\)/,
    );
  });
});

test("Page reports user ownership for an unknown label in a space the user owns", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", {
      async completeTaskSpace() {},
    });
    await openTestPage(task, "https://example.test/one");
    await task.finish({ keep: ["p1"] });

    const nextRound = createTaskSpaceHandle(
      { id: 7, name: "research", ownership: "user" },
      {
        ledger: new PageLedgerStore({ rootDir: fixture.rootDir }),
        ...fixture.services,
      },
    );
    await assert.rejects(
      () => nextRound.page("p9").url(),
      /^Error: page label not found: p9\. Task space "research" is owned by the user; claim it with claimTaskSpace\("research"\)/,
    );
  });
});

test("takeover turns user-created tabs into unknown-origin Pages and captures the active user page", async () => {
  await withFixture(async (fixture) => {
    const firstRound = taskForRound(fixture, "round-a", {
      async handOffTaskSpace() {},
    });
    const agentPage = await openTestPage(
      firstRound,
      "https://example.test/agent",
    );
    await firstRound.handOff();
    assert.equal(agentPage.label, "p1");
    fixture.addExternalTab("target-user", "https://example.test/user-created", {
      active: true,
    });

    const afterTakeover = taskForRound(fixture, "round-b");
    await captureTaskSpaceUserBoundary(afterTakeover);
    const userPage = afterTakeover.userPage();
    assert(userPage, "takeover captures the tab the user was viewing");
    assert.equal(userPage.targetId, "target-user");
    assert.equal(userPage.openedBy, "unknown");
    assert.equal(userPage.label, "p2", "the user page is a Page right away");
    assert.equal(await userPage.url(), "https://example.test/user-created");

    const inventory = await afterTakeover.tabs();
    const userItem = inventory.find((item) => item.targetId === "target-user");
    assert.equal(userItem.label, "p2");
    assert.equal(userItem.openedBy, "unknown");

    fixture.addExternalTab("target-popup", "https://example.test/agent-popup");
    const reconciled = await afterTakeover.tabs();
    assert.equal(
      reconciled.find((item) => item.targetId === "target-popup").openedBy,
      "agent",
    );
  });
});

test("an anchor the user navigated during handoff becomes a Page that finish keeps", async () => {
  await withFixture(async (fixture) => {
    const lifecycleCalls = [];
    const services = {
      async handOffTaskSpace() {},
      async completeTaskSpace() {
        lifecycleCalls.push("finish");
      },
      async closeTaskSpace() {
        lifecycleCalls.push("close");
      },
    };
    const firstRound = taskForRound(fixture, "round-a", services);
    const page = await openTestPage(firstRound, "https://example.test/agent");
    await page.close();
    const [anchor] = await firstRound.tabs();
    assert.equal(anchor.label, undefined, "the anchor starts as an SDK tab");
    await firstRound.handOff();
    fixture.tabs.get(anchor.targetId).url = "https://example.test/user-site";

    const afterTakeover = taskForRound(fixture, "round-b", services);
    await captureTaskSpaceUserBoundary(afterTakeover);
    const pages = await afterTakeover.pages();
    assert.equal(pages.length, 1);
    assert.equal(pages[0].targetId, anchor.targetId);
    assert.equal(pages[0].openedBy, "unknown");

    const receipt = await afterTakeover.finish({ keep: "all" });
    assert.equal(receipt.closedSpace, false);
    assert.deepEqual(receipt.keptManagedLabels, [pages[0].label]);
    assert.deepEqual(lifecycleCalls, ["finish"]);
    assert.equal(fixture.tabs.has(anchor.targetId), true);
  });
});

test("takeover on the blank SDK anchor returns it as an operable userPage", async () => {
  await withFixture(async (fixture) => {
    const firstRound = taskForRound(fixture, "round-a", {
      async handOffTaskSpace() {},
    });
    const page = await openTestPage(firstRound, "https://example.test/agent");
    await page.close();
    const [anchor] = await firstRound.tabs();
    fixture.tabs.get(anchor.targetId).active = true;
    await firstRound.handOff();

    const afterTakeover = taskForRound(fixture, "round-b");
    await captureTaskSpaceUserBoundary(afterTakeover);
    const userPage = afterTakeover.userPage();
    assert.equal(userPage.targetId, anchor.targetId);
    assert.equal(typeof userPage.label, "string");
    assert.equal(userPage.openedBy, "agent");
    await userPage.goto("https://example.test/after-takeover");
    assert.equal(await userPage.url(), "https://example.test/after-takeover");
  });
});

test("failed native handoff removes the pending user-control boundary", async () => {
  await withFixture(async (fixture) => {
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const task = taskForRound(fixture, "round-a", {
      ledger,
      async handOffTaskSpace() {
        throw new Error("native handoff failed");
      },
    });
    await openTestPage(task, "https://example.test/agent");

    await assert.rejects(() => task.handOff(), /native handoff failed/);
    assert.equal((await ledger.read(7)).userControlPending, false);
  });
});

test("TaskSpace keeps Page state when native finish fails", async () => {
  await withFixture(async (fixture) => {
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const task = taskForRound(fixture, "round-a", {
      ledger,
      async completeTaskSpace() {
        throw new Error("native finish failed");
      },
    });
    await openTestPage(task, "https://example.test/managed");

    await assert.rejects(
      () => task.finish({ keep: "all" }),
      /native finish failed/,
    );

    assert.deepEqual((await ledger.read(7)).pages, {
      p1: { targetId: "target-1", openedBy: "agent", createdInTask: true },
    });
  });
});

test("a page label restores in a new round and goto reuses its target", async () => {
  await withFixture(async (fixture) => {
    const firstRound = taskForRound(fixture, "round-a");
    const created = await openTestPage(
      firstRound,
      "https://example.test/first",
    );

    assert.equal(created.label, "p1");
    assert.equal(created.spaceId, 7);
    assert.equal(created.targetId, "target-1");
    assert.equal(created.openedBy, "agent");
    assert.equal(fixture.tabs.size, 1);

    const secondRound = taskForRound(fixture, "round-b");
    const restored = secondRound.page("p1");
    const receipt = await restored.goto("https://example.test/second");

    assert.equal(restored.targetId, "target-1");
    assert.equal(fixture.tabs.size, 1, "goto must not create a second tab");
    assert.equal(
      fixture.tabs.get("target-1").url,
      "https://example.test/second",
    );
    assert.deepEqual(receipt, {});
    assert.match(
      await restored.snapshot(),
      /^\[p1 "https:\/\/example\.test\/second"\]\nsnapshot:https:\/\/example\.test\/second/,
    );
  });
});

test("Page.goto accepts Playwright-style navigation options", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");
    fixture.setDocumentLifecycle({
      readyState: "interactive",
      domContentLoaded: true,
    });
    fixture.calls.length = 0;

    await page.goto("https://example.test/second", {
      referer: "https://example.test/source",
      timeout: 250,
      waitUntil: "domcontentloaded",
    });

    const navigation = fixture.calls.find(
      ([kind, method]) => kind === "cdp" && method === "Page.navigate",
    );
    assert.deepEqual(navigation.slice(2, 4), [
      {
        url: "https://example.test/second",
        referrer: "https://example.test/source",
      },
      "session:target-1",
    ]);
  });
});

test("Page.goto commit waits for this navigation without waiting for the DOM", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let nowMs = 5_000;
    let committed = false;
    let commitChecks = 0;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Page.navigate") {
          await baseCdp(method, params, sessionId, timeoutMs);
          return {
            result: { frameId: "frame-1", loaderId: "loader-new" },
          };
        }
        if (method === "Page.getFrameTree") {
          commitChecks += 1;
          return {
            result: {
              frameTree: {
                frame: {
                  id: "frame-1",
                  loaderId: committed ? "loader-new" : "loader-old",
                },
              },
            },
          };
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
      now: () => nowMs,
      async sleep(ms) {
        nowMs += ms;
        committed = true;
      },
    });
    const page = await openTestPage(task, "https://example.test/first");
    commitChecks = 0;
    committed = false;
    fixture.setDocumentLifecycle({
      readyState: "loading",
      domContentLoaded: false,
    });
    const callsBeforeGoto = fixture.calls.length;

    await page.goto("https://example.test/second", {
      timeout: 250,
      waitUntil: "commit",
    });

    assert.equal(
      commitChecks,
      3,
      "one frame check records the previous document, two wait for the commit",
    );
    assert.equal(
      fixture.calls
        .slice(callsBeforeGoto)
        .some(
          ([kind, method]) => kind === "cdp" && method === "Runtime.evaluate",
        ),
      false,
      "commit must not wait for DOM readiness",
    );
  });
});

test("Page.goto starts network tracking before a network-idle navigation", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");
    const callsBeforeGoto = fixture.calls.length;

    await page.goto("https://example.test/second", {
      timeout: 1_000,
      waitUntil: "networkidle",
    });

    const methods = fixture.calls
      .slice(callsBeforeGoto)
      .filter(([kind]) => kind === "cdp")
      .map(([, method]) => method);
    assert(
      methods.indexOf("Network.enable") < methods.indexOf("Page.navigate"),
    );
    assert(
      !methods.includes("Network.disable"),
      "continuous tracking must remain enabled for requests that start before a later wait",
    );
  });
});

test("Page.goto timeout distinguishes a committed usable document", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");
    fixture.setDocumentLifecycle({
      readyState: "loading",
      domContentLoaded: false,
    });

    await assert.rejects(
      () =>
        page.goto("https://example.test/streaming", {
          timeout: 100,
          waitUntil: "load",
        }),
      (error) => {
        assert.equal(error.code, "EGO_NAVIGATION_TIMEOUT");
        assert.equal(error.committed, true);
        assert.equal(error.url, "https://example.test/streaming");
        assert.equal(error.readyState, "loading");
        assert.match(error.message, /navigation committed/);
        assert.match(error.message, /waitForLoadState\("load"\)/);
        return true;
      },
    );
  });
});

test("Page.goto timeout reports when no new document committed", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let nowMs = 0;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (
          method === "Page.navigate" &&
          params.url === "https://example.test/never-committed"
        ) {
          nowMs = 100;
          throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
      now: () => nowMs,
    });
    const page = await openTestPage(task, "https://example.test/first");
    nowMs = 0;

    await assert.rejects(
      () =>
        page.goto("https://example.test/never-committed", {
          timeout: 100,
          waitUntil: "load",
        }),
      (error) => {
        assert.equal(error.code, "EGO_NAVIGATION_TIMEOUT");
        assert.equal(error.committed, false);
        assert.equal(error.url, undefined);
        assert.equal(error.readyState, undefined);
        assert.doesNotMatch(error.message, /Continue on this Page/);
        return true;
      },
    );
  });
});

test("Page.goto stops a navigation that has not committed by its timeout", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let nowMs = 0;
    let held = false;
    const stops = [];
    let frameChecksAfterStop = 0;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Page.navigate") {
          const response = await baseCdp(method, params, sessionId, timeoutMs);
          if (params.url !== "https://example.test/held") return response;
          // Chromium answers Page.navigate only once the response arrives.
          held = true;
          nowMs += timeoutMs;
          throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
        }
        if (method === "Page.stopLoading") {
          stops.push({ sessionId, timeoutMs });
          held = false;
          return {};
        }
        if (method === "Page.getFrameTree") {
          if (held)
            throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
          if (stops.length > 0) frameChecksAfterStop += 1;
          return {
            result: {
              frameTree: { frame: { id: "frame-1", loaderId: "loader-old" } },
            },
          };
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
      now: () => nowMs,
      async sleep(ms) {
        nowMs += ms;
      },
    });
    const page = await openTestPage(task, "https://example.test/first");
    nowMs = 0;

    await assert.rejects(
      () =>
        page.goto("https://example.test/held", {
          timeout: 100,
          waitUntil: "load",
        }),
      (error) => {
        assert.equal(error.code, "EGO_NAVIGATION_TIMEOUT");
        assert.equal(error.committed, false);
        assert.equal(error.stopped, true);
        assert.equal(error.url, undefined);
        assert.match(
          error.message,
          /^page\.goto timed out after 100ms waiting for load; the navigation to "https:\/\/example\.test\/held" had not committed and was stopped, so the Page still shows its previous document\./,
        );
        assert.match(error.message, /Retry page\.goto\(url, \{ timeout \}\)/);
        // The Page works again, so the message must not send the Agent to a new one.
        assert.doesNotMatch(error.message, /task\.newPage\(\)/);
        return true;
      },
    );
    assert.equal(stops.length, 1, "the pending navigation is stopped once");
    assert.equal(typeof stops[0].sessionId, "string");
    assert.equal(
      stops[0].timeoutMs,
      1_000,
      "stopping never waits a transport timeout",
    );
    assert.equal(
      frameChecksAfterStop,
      1,
      "the Page is confirmed responsive after the navigation stops",
    );
  });
});

test("Page.goto names a pending navigation it could not stop", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let nowMs = 0;
    let held = false;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Page.navigate") {
          const response = await baseCdp(method, params, sessionId, timeoutMs);
          if (params.url !== "https://example.test/held") return response;
          held = true;
          nowMs += timeoutMs;
          throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
        }
        if (method === "Page.stopLoading") {
          throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
        }
        if (method === "Page.getFrameTree") {
          if (held)
            throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
          return {
            result: {
              frameTree: { frame: { id: "frame-1", loaderId: "loader-old" } },
            },
          };
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
      now: () => nowMs,
      async sleep(ms) {
        nowMs += ms;
      },
    });
    const page = await openTestPage(task, "https://example.test/first");
    nowMs = 0;

    await assert.rejects(
      () =>
        page.goto("https://example.test/held", {
          timeout: 100,
          waitUntil: "load",
        }),
      (error) => {
        assert.equal(error.code, "EGO_NAVIGATION_TIMEOUT");
        assert.equal(error.committed, false);
        assert.equal(error.stopped, false);
        assert.match(
          error.message,
          /the navigation to "https:\/\/example\.test\/held" has not committed and the Page did not answer even after Page\.stopLoading, so its renderer is probably hung/,
        );
        assert.match(error.message, /task\.newPage\(\)/);
        assert.doesNotMatch(error.message, /was stopped/);
        return true;
      },
    );
  });
});

test("Page.goto reports a navigation that commits while it is being stopped", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let nowMs = 0;
    let held = false;
    let loaderId = "loader-old";
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Page.navigate") {
          const response = await baseCdp(method, params, sessionId, timeoutMs);
          if (params.url !== "https://example.test/held") return response;
          held = true;
          nowMs += timeoutMs;
          throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
        }
        if (method === "Page.stopLoading") {
          // The response arrived just before the stop: the new document is
          // in place by the time the Page answers again.
          held = false;
          loaderId = "loader-new";
          return {};
        }
        if (method === "Page.getFrameTree") {
          if (held)
            throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
          return {
            result: { frameTree: { frame: { id: "frame-1", loaderId } } },
          };
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
      now: () => nowMs,
      async sleep(ms) {
        nowMs += ms;
      },
    });
    const page = await openTestPage(task, "https://example.test/first");
    nowMs = 0;

    await assert.rejects(
      () =>
        page.goto("https://example.test/held", {
          timeout: 100,
          waitUntil: "load",
        }),
      (error) => {
        assert.equal(error.code, "EGO_NAVIGATION_TIMEOUT");
        assert.equal(error.committed, true);
        assert.equal(error.stopped, true);
        assert.match(
          error.message,
          /navigation committed at "https:\/\/example\.test\/held".*but its loading was stopped at the deadline\. Call page\.reload\(\{ timeout \}\)/,
        );
        assert.doesNotMatch(error.message, /previous document/);
        return true;
      },
    );
  });
});

test("Page.goto does not stop anything when its budget ends before Page.navigate", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let nowMs = 0;
    let stops = 0;
    let navigates = 0;
    let armed = false;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Page.getFrameTree" && armed) {
          // The pre-navigation probe is the last thing the budget covers.
          nowMs += timeoutMs;
          throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
        }
        if (method === "Page.navigate" && armed) navigates += 1;
        if (method === "Page.stopLoading") stops += 1;
        return baseCdp(method, params, sessionId, timeoutMs);
      },
      now: () => nowMs,
      async sleep(ms) {
        nowMs += ms;
      },
    });
    const page = await openTestPage(task, "https://example.test/first");
    nowMs = 0;
    armed = true;

    await assert.rejects(
      () =>
        page.goto("https://example.test/never-sent", {
          timeout: 100,
          waitUntil: "load",
        }),
      (error) => {
        assert.equal(error.code, "EGO_NAVIGATION_TIMEOUT");
        assert.equal(error.committed, false);
        assert.equal(error.stopped, false);
        assert.doesNotMatch(error.message, /pending|stopped|hung/);
        return true;
      },
    );
    assert.equal(navigates, 0, "Page.navigate was never dispatched");
    assert.equal(stops, 0, "nothing in flight belongs to this call");
  });
});

test("Page.goto timeout on a responsive Page does not stop anything", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let nowMs = 0;
    let stops = 0;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Page.navigate") {
          const response = await baseCdp(method, params, sessionId, timeoutMs);
          if (params.url !== "https://example.test/answering") return response;
          return {
            result: { frameId: "frame-1", loaderId: "loader-new" },
          };
        }
        if (method === "Page.stopLoading") {
          stops += 1;
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            result: {
              frameTree: { frame: { id: "frame-1", loaderId: "loader-old" } },
            },
          };
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
      now: () => nowMs,
      async sleep(ms) {
        nowMs += ms;
      },
    });
    const page = await openTestPage(task, "https://example.test/first");
    nowMs = 0;

    await assert.rejects(
      () =>
        page.goto("https://example.test/answering", {
          timeout: 100,
          waitUntil: "load",
        }),
      (error) => {
        assert.equal(error.code, "EGO_NAVIGATION_TIMEOUT");
        assert.equal(error.committed, false);
        assert.equal(error.stopped, false);
        assert.doesNotMatch(error.message, /pending|stopped/);
        return true;
      },
    );
    assert.equal(stops, 0, "a Page that answers has nothing to stop");
  });
});

test("Page.goto performs one final loader check at the timeout boundary", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let nowMs = 0;
    let frameChecks = 0;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Page.navigate") {
          await baseCdp(method, params, sessionId, timeoutMs);
          return {
            result: { frameId: "frame-1", loaderId: "loader-new" },
          };
        }
        if (method === "Page.getFrameTree") {
          frameChecks += 1;
          return {
            result: {
              frameTree: {
                frame: {
                  id: "frame-1",
                  loaderId: frameChecks >= 3 ? "loader-new" : "loader-old",
                },
              },
            },
          };
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
      now: () => nowMs,
      async sleep(ms) {
        nowMs += ms;
      },
    });
    const page = await openTestPage(task, "https://example.test/first");
    nowMs = 0;
    frameChecks = 0;
    fixture.setDocumentLifecycle({
      readyState: "loading",
      domContentLoaded: false,
    });

    await assert.rejects(
      () =>
        page.goto("https://example.test/boundary", {
          timeout: 100,
          waitUntil: "load",
        }),
      (error) => {
        assert.equal(error.committed, true);
        assert.equal(error.url, "https://example.test/boundary");
        return true;
      },
    );
    assert.equal(frameChecks, 3);
  });
});

test("Page.reload reloads the current document and waits for the requested state", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let loaderId = "loader-old";
    let reloading = false;
    let postReloadChecks = 0;
    let reloadParams;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Page.getFrameTree") {
          if (reloading) {
            postReloadChecks += 1;
            if (postReloadChecks >= 2) loaderId = "loader-new";
          }
          return {
            result: {
              frameTree: { frame: { id: "frame-1", loaderId } },
            },
          };
        }
        if (method === "Page.reload") {
          reloadParams = params;
          reloading = true;
          return {};
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/first");
    fixture.setDocumentLifecycle({
      readyState: "interactive",
      domContentLoaded: true,
    });
    assert.deepEqual(
      await page.reload({ timeout: 250, waitUntil: "domcontentloaded" }),
      {},
    );
    assert.deepEqual(reloadParams, { loaderId: "loader-old" });
    assert.equal(
      postReloadChecks,
      2,
      "reload waits for a new main-frame loader",
    );
  });
});

test("Page.reload stops a reload that has not committed by its timeout", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let nowMs = 0;
    let held = false;
    let stops = 0;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Page.getFrameTree") {
          if (held)
            throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
          return {
            result: {
              frameTree: {
                frame: { id: "frame-1", loaderId: "loader-old" },
              },
            },
          };
        }
        if (method === "Page.reload") {
          held = true;
          return {};
        }
        if (method === "Page.stopLoading") {
          stops += 1;
          held = false;
          return {};
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
      now: () => nowMs,
      async sleep(ms) {
        nowMs += ms;
      },
    });
    const page = await openTestPage(task, "https://example.test/first");

    await assert.rejects(
      () => page.reload({ timeout: 100, waitUntil: "commit" }),
      /page\.reload timed out after 100ms waiting for commit; the reload had not committed and was stopped, so the Page still shows its previous document\. Retry page\.reload\(\{ timeout \}\)/,
    );
    assert.equal(stops, 1, "the pending reload is stopped");
  });
});

test("newPage creates a managed blank Page and leaves navigation to goto", async () => {
  await withFixture(async (fixture) => {
    const requestedUrl = "https://example.test/created-document";
    const task = taskForRound(fixture, "round-a");

    const page = await task.newPage();

    assert.equal(fixture.tabs.get(page.targetId).url, "about:blank");
    assert.equal(page.label, "p1");

    await page.goto(requestedUrl);
    assert.equal(fixture.tabs.get(page.targetId).url, requestedUrl);
  });
});

test("Page subtree native ids do not rebind global v1 snapshot refs", async () => {
  await withFixture(async (fixture) => {
    const original = globalThis.ego;
    delete fixture.services.snapshot;
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/buttons");
    const seen = [];
    globalThis.ego = {
      async snapshot({ root }) {
        seen.push(root);
        const refs = (root === undefined ? [11, 22] : [root]).map(
          (backendNodeId, i) => ({
            refId: i + 1,
            backendNodeId,
            role: "button",
            name: backendNodeId === 11 ? "First" : "Second",
            frameProvenance: "page",
          }),
        );
        return nativeSnapshot({
          refs,
          content: refs
            .map((r) => "button [ref=" + r.refId + '] "' + r.name + '"')
            .join("\n"),
        });
      },
    };
    try {
      await snapshotRaw({ scope: "full_page" });
      assert.equal(browserRefMap.get("1").backendNodeId, 11);
      await page.snapshot({ scope: "full_page" });
      assert.match(
        await page.snapshot({ scope: "subtree", root: "@2" }),
        /button \[ref=2\] "Second"$/,
      );
      assert.deepEqual(seen, [undefined, undefined, 22]);
      assert.equal(browserRefMap.get("1").backendNodeId, 11);
      assert.equal(browserRefMap.get("2").backendNodeId, 22);
      await snapshotRaw({ scope: "subtree", root: 22 });
      assert.equal(browserRefMap.get("1").backendNodeId, 22);
      assert.equal(browserRefMap.get("2"), undefined);
    } finally {
      browserRefMap.clear();
      if (original === undefined) delete globalThis.ego;
      else globalThis.ego = original;
    }
  });
});

test("snapshot activates the addressed page, not whichever tab was current", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const first = await openTestPage(task, "https://example.test/first");
    await openTestPage(task, "https://example.test/second");

    assert.equal(fixture.activeTarget(), "target-2");
    assert.match(
      await first.snapshot(),
      /^\[p1 "https:\/\/example\.test\/first"\]\nsnapshot:https:\/\/example\.test\/first/,
    );
    assert.equal(fixture.activeTarget(), "target-1");
  });
});

test("snapshot defaults to the viewport, reports its source, and validates options", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/before");

    assert.match(
      await page.snapshot(),
      /snapshot:https:\/\/example\.test\/before/,
    );
    assert.deepEqual(fixture.snapshotOptions.at(-1), {
      scope: "only_within_viewport",
      includeActionMarks: true,
      includeStableLocator: true,
    });

    await page.snapshot({ scope: "full_page" });
    assert.deepEqual(fixture.snapshotOptions.at(-1), {
      scope: "full_page",
      includeActionMarks: true,
      includeStableLocator: true,
    });

    assert.match(
      await page.snapshot({ scope: "subtree", root: "@21" }),
      /snapshot:https:\/\/example\.test\/before/,
    );
    assert.deepEqual(fixture.snapshotOptions.at(-1), {
      scope: "subtree",
      root: 21,
      includeActionMarks: true,
      includeStableLocator: true,
    });

    await assert.rejects(
      () => page.snapshot({ scope: "subtree" }),
      /page\.snapshot subtree scope requires root to be a snapshot ref such as @21/,
    );
    await assert.rejects(
      () => page.snapshot({ scope: "full_page", root: "@21" }),
      /page\.snapshot root is only supported when scope is subtree/,
    );
    await assert.rejects(
      () => page.snapshot({ scope: "subtree", root: "   " }),
      /page\.snapshot root must be a non-empty snapshot ref or locator/,
    );
    await assert.rejects(
      () => page.snapshot({ scope: "subtree", root: "@999" }),
      /Unknown ref: 999/,
    );

    await assert.rejects(
      () => page.snapshot({ diff: true }),
      /page\.snapshot received unknown option: diff/,
    );
  });
});

test("Page returns the browser's viewport footer without reading the layout itself", async () => {
  await withFixture(async (fixture) => {
    const original = globalThis.ego;
    delete fixture.services.snapshot;
    const page = await openTestPage(
      taskForRound(fixture, "native-viewport"),
      "https://example.test/viewport",
    );
    const hints = [];
    const footer =
      '[more content above the viewport: scrollY=500, viewport 500 / page 1000 px; scroll or use snapshot({ scope: "full_page" })]';
    let body = 'root\n  "Last line"\n' + footer;
    globalThis.ego = {
      async snapshot(options) {
        hints.push(options.includeViewportHint);
        return {
          snapshotVersion: 2,
          refs: [],
          content: body,
          viewportHandled: true,
        };
      },
    };
    try {
      const evaluations = fixture.calls.length;
      assert.ok((await page.snapshot()).endsWith(body));
      body = "root\n";
      assert.ok(
        (await page.snapshot({ includeActionMarks: false })).endsWith(body),
      );
      assert.ok((await page.snapshot({ scope: "full_page" })).endsWith(body));
      assert.deepEqual(hints, [true, true, undefined]);
      assert(
        !fixture.calls
          .slice(evaluations)
          .some(
            ([kind, method]) => kind === "cdp" && method === "Runtime.evaluate",
          ),
        "the footer comes from the capture, not from a second layout read",
      );
    } finally {
      if (original === undefined) delete globalThis.ego;
      else globalThis.ego = original;
    }
  });
});

test("page.snapshot names the cause when the browser predates snapshot protocol 2", async () => {
  await withFixture(async (fixture) => {
    const page = await openTestPage(
      createTaskSpaceHandle(
        { id: 7, name: "research", ownership: "agent" },
        {
          ledger: new PageLedgerStore({ rootDir: fixture.rootDir }),
          ...fixture.services,
          // An older browser returns finished text under its own native ids.
          async snapshot() {
            return {
              content: 'button [ref=1] "Run"',
              refs: [{ refId: 1, backendNodeId: 21, role: "button" }],
            };
          },
        },
      ),
      "https://example.test/old-browser",
    );
    await assert.rejects(
      page.snapshot(),
      /does not return snapshot protocol 2; update ego lite/,
    );
  });
});

test("viewport snapshots preserve native iframe contents and refs", async () => {
  for (const options of [{}, { scope: "only_within_viewport" }]) {
    await withFixture(async (fixture) => {
      const content = [
        "root",
        '  button "Host action" [ref=1]',
        "  iframe [ref=11]",
        "    root",
        '      button "Frame action" [ref=21]',
        "      iframe [ref=31]",
        "        root",
        '          button "Nested OOPIF action" [ref=41]',
        '  text "Host sibling"',
      ].join("\n");
      const task = taskForRound(fixture, "round-a", {
        async cdp(method, params, sessionId, timeoutMs) {
          if (method === "DOM.getFrameOwner") return { backendNodeId: 99 };
          if (method === "DOM.getBoxModel") {
            return { model: { content: [0, 0, 400, 0, 400, 300, 0, 300] } };
          }
          return fixture.services.cdp(method, params, sessionId, timeoutMs);
        },
        async ensureFrameSessions() {
          return new Map([
            ["frame-same", "session:target-1"],
            ["frame-oopif", "session:oopif"],
          ]);
        },
        async snapshot() {
          return {
            content,
            refs: [
              { refId: 1, backendNodeId: 1, role: "button" },
              { refId: 11, backendNodeId: 11, role: "iframe" },
              {
                refId: 21,
                backendNodeId: 21,
                role: "button",
                frameId: "frame-same",
              },
              {
                refId: 31,
                backendNodeId: 31,
                role: "iframe",
                frameId: "frame-same",
              },
              {
                refId: 41,
                backendNodeId: 21,
                role: "button",
                frameId: "frame-oopif",
              },
            ],
          };
        },
      });
      const page = await openTestPage(task, "https://example.test/iframe-host");

      assert.equal(
        (await page.snapshot(options)).split("\n").slice(1).join("\n"),
        content,
      );
      const refs = fixture.services.pageRefs.forTarget(page.targetId);
      assert.deepEqual([...refs.map.keys()], ["1", "11", "21", "31", "41"]);
      assert.equal(refs.get("21").frameId, "frame-same");
      assert.equal(refs.get("41").frameId, "frame-oopif");
      assert.equal(refs.get("41").backendNodeId, 21);

      for (const [ref, expectedSession] of [
        ["@21", "session:target-1"],
        ["@41", "session:oopif"],
      ]) {
        await page.snapshot(options);
        const beforeAction = fixture.calls.length;
        await page.click(ref);
        const actionCalls = fixture.calls.slice(beforeAction);
        const resolutions = actionCalls.filter(
          ([kind, method, params]) =>
            kind === "cdp" &&
            method === "DOM.resolveNode" &&
            params.backendNodeId === 21,
        );
        assert(resolutions.length > 0, `${ref} resolves its native node`);
        assert(
          resolutions.every(([, , , session]) => session === expectedSession),
          `${ref} resolves the colliding backendNodeId only in its own frame`,
        );
        assert(
          actionCalls.some(
            ([kind, method, params, session]) =>
              kind === "cdp" &&
              method === "Input.dispatchMouseEvent" &&
              params.type === "mouseReleased" &&
              session === expectedSession,
          ),
          `${ref} dispatches its click in the expected session`,
        );
      }
    });
  }
});

test("snapshot reuses a stable ledger but observes other writers during capture", async () => {
  await withFixture(async (fixture) => {
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const writer = new PageLedgerStore({ rootDir: fixture.rootDir });
    const read = ledger.read.bind(ledger);
    const views = new Set();
    ledger.read = async (...args) => {
      const data = await read(...args);
      views.add(data);
      return data;
    };
    let publish = false;
    const page = await openTestPage(
      taskForRound(fixture, "first", {
        ledger,
        async snapshot() {
          if (publish) {
            const state = (await writer.getPage(7, page.label)).refs;
            state.refs.push({
              ...state.refs[0],
              refId: String(state.nextRef++),
              backendNodeId: 42,
            });
            await writer.setPageRefs(7, page.label, state);
          }
          return {
            snapshotVersion: 2,
            refs: [{ refId: 1, backendNodeId: 25, frameProvenance: "page" }],
            content: "button [ref=1]",
          };
        },
      }),
      "https://example.test/snapshot",
    );
    const scoped = { scope: "subtree", root: "@1" };
    await page.snapshot({ scope: "full_page" });
    views.clear();
    await page.snapshot(scoped);
    await page.snapshot(scoped);
    assert.equal(views.size, 1);
    publish = true;
    await page.snapshot(scoped);
    assert.equal(views.size, 2);
    assert.equal(
      fixture.services.pageRefs
        .forTarget(fixture.tabs.keys().next().value)
        .get("2")?.backendNodeId,
      42,
    );
  });
});

test("snapshot checks the latest root when another writer retires it during capture", async () => {
  await withFixture(async (fixture) => {
    const writer = new PageLedgerStore({ rootDir: fixture.rootDir });
    let retire = false;
    const page = await openTestPage(
      taskForRound(fixture, "first", {
        async snapshot() {
          if (retire) {
            const { refs } = await writer.getPage(7, page.label);
            refs.refs[0].active = false;
            await writer.setPageRefs(7, page.label, refs);
          }
          return {
            snapshotVersion: 2,
            refs: [{ refId: 1, backendNodeId: 25, frameProvenance: "page" }],
            content: "button [ref=1]",
          };
        },
      }),
      "https://example.test/snapshot",
    );
    await page.snapshot({ scope: "full_page" });
    retire = true;
    await assert.rejects(
      page.snapshot({ scope: "subtree", root: "@1" }),
      /Stale ref/,
    );
    assert.equal(
      (await writer.getPage(7, page.label)).refs.refs[0].active,
      false,
    );
  });
});

test("snapshot cannot overwrite a ref published between registration and save", async () => {
  await withFixture(async (fixture) => {
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const writer = new PageLedgerStore({ rootDir: fixture.rootDir });
    const save = ledger.setPageRefs.bind(ledger);
    let node = 25;
    const page = await openTestPage(
      taskForRound(fixture, "first", {
        ledger,
        async snapshot() {
          return {
            snapshotVersion: 2,
            content: "button [ref=1]",
            refs: [{ refId: 1, backendNodeId: node, frameProvenance: "page" }],
          };
        },
      }),
      "https://example.test/snapshot",
    );
    await page.snapshot();
    node = 42;
    ledger.setPageRefs = async (...args) => {
      const { refs } = await writer.getPage(7, page.label);
      refs.refs.push({
        ...refs.refs[0],
        refId: String(refs.nextRef++),
        backendNodeId: 99,
      });
      await writer.setPageRefs(7, page.label, refs);
      return save(...args);
    };
    const result = await page.snapshot().catch((error) => error);
    const state = (await writer.getPage(7, page.label)).refs;
    assert.equal(state.refs.find((r) => r.refId === "2")?.backendNodeId, 99);
    assert.match(result.message, /refs changed|stale ref/i);
    ledger.setPageRefs = save;
    assert.match(await page.snapshot(), /button \[ref=3\]/);
    assert.deepEqual(
      (await writer.getPage(7, page.label)).refs.refs.map(
        (r) => r.backendNodeId,
      ),
      [25, 99, 42],
    );
  });
});

test("snapshot continues the Page sequence across documents and rounds without predicting ids", async () => {
  await withFixture(async (fixture) => {
    const original = globalThis.ego;
    delete fixture.services.snapshot;
    let loaderId = "doc-a";
    const cdp = fixture.services.cdp;
    const services = {
      async cdp(method, params, sessionId) {
        if (method === "Page.getFrameTree")
          return { frameTree: { frame: { id: "main", loaderId } } };
        return cdp(method, params, sessionId);
      },
    };
    const page = await openTestPage(
      taskForRound(fixture, "first", services),
      "https://example.test/first",
    );
    const full = { scope: "full_page" };
    let nodes = [11, 22];
    let last;
    globalThis.ego = {
      async snapshot({ refIdStart, targetId, root }) {
        assert.equal(refIdStart, undefined);
        const refs = (root ? [root] : nodes).map((backendNodeId, i) => ({
          refId: i + 1,
          backendNodeId,
          role: "button",
          frameProvenance: "page",
        }));
        const content = refs
          .map((r) => "button [ref=" + r.refId + '] "Keep [ref=1]"')
          .join("\n");
        last = { content, targetId };
        return nativeSnapshot({ refs, content });
      },
    };
    try {
      await page.snapshot(full);
      loaderId = "doc-b";
      const fresh = await page.snapshot(full);
      assert.equal(last.targetId, page.targetId);
      const expected =
        'button [ref=3] "Keep [ref=1]"\nbutton [ref=4] "Keep [ref=1]"';
      assert.ok(fresh.endsWith(expected));
      assert.notEqual(last.content, expected);
      await assert.rejects(
        page.snapshot({ scope: "subtree", root: "@1" }),
        /Stale ref/,
      );
      const resumed = taskForRound(fixture, "second", {
        ...services,
        ledger: new PageLedgerStore({ rootDir: fixture.rootDir }),
        pageRefs: new PageRefRegistry(),
      }).page(page.label);
      assert.ok((await resumed.snapshot(full)).endsWith(expected));
      assert.ok(
        (await resumed.snapshot({ scope: "subtree", root: "@4" })).endsWith(
          'button [ref=4] "Keep [ref=1]"',
        ),
      );
      nodes = [22, 11, 33];
      const reordered = await resumed.snapshot(full);
      assert.match(
        reordered,
        /button \[ref=4\] "Keep \[ref=1\]"\nbutton \[ref=3\] "Keep \[ref=1\]"\nbutton \[ref=5\]/,
      );
      assert.equal(await resumed.snapshot(full), reordered);
      assert.match(
        await resumed.snapshot({ scope: "subtree", root: "@5" }),
        /button \[ref=5\] "Keep \[ref=1\]"/,
      );
    } finally {
      if (original === undefined) delete globalThis.ego;
      else globalThis.ego = original;
    }
  });
});

test("Page supplies only changed positions before reading native snapshot text", async () => {
  await withFixture(async (fixture) => {
    const original = globalThis.ego;
    delete fixture.services.snapshot;
    const page = await openTestPage(
      taskForRound(fixture, "slots"),
      "https://example.test",
    );
    let nodes = [22, 11];
    const seen = [];
    globalThis.ego = {
      async snapshot({ deferRefText }) {
        assert.equal(deferRefText, true);
        const refs = nodes.map((backendNodeId, i) => ({
          backendNodeId,
          refId: i + 1,
          frameProvenance: "page",
          role: "button",
        }));
        const originalIds = refs.map((r) => r.refId);
        return {
          snapshotVersion: 2,
          refs,
          pageRefIds: null,
          get content() {
            seen.push(this.pageRefIds && Array.from(this.pageRefIds));
            return originalIds
              .map(
                (n, i) =>
                  "button [ref=" +
                  (this.pageRefIds?.[i] || n) +
                  '] "literal [ref=1]"',
              )
              .join("\n");
          },
        };
      },
    };
    try {
      await page.snapshot();
      nodes = [11, 22, 33];
      const full = await page.snapshot({ scope: "full_page" });
      assert.deepEqual(seen, [null, [2, 1, 0]]);
      assert.ok(
        full.endsWith(
          'button [ref=2] "literal [ref=1]"\nbutton [ref=1] "literal [ref=1]"\nbutton [ref=3] "literal [ref=1]"',
        ),
      );
      nodes = [22, 11, 33];
      await page.snapshot({ scope: "full_page" });
      assert.deepEqual(seen, [null, [2, 1, 0], null]);
    } finally {
      if (original === undefined) delete globalThis.ego;
      else globalThis.ego = original;
    }
  });
});

test("snapshot saves only changed public refs even when native ids restart", async () => {
  await withFixture(async (fixture) => {
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const save = ledger.setPageRefs.bind(ledger);
    let writes = 0;
    ledger.setPageRefs = async (...args) => {
      writes++;
      return save(...args);
    };
    let loaderId = "original";
    const baseCdp = fixture.services.cdp;
    const first = { backendNodeId: 11, role: "button", name: "First" };
    const second = { backendNodeId: 22, role: "button", name: "Second" };
    let nodes = [first, second];
    const services = {
      ledger,
      async cdp(method, params, sessionId) {
        if (method === "Page.getFrameTree")
          return { frameTree: { frame: { id: "main", loaderId } } };
        return baseCdp(method, params, sessionId);
      },
      async snapshot() {
        const refs = nodes.map((node, i) => ({
          ...node,
          refId: i + 1,
          frameProvenance: "page",
        }));
        return {
          snapshotVersion: 2,
          refs,
          content: refs
            .map((r) => r.role + ' "' + r.name + '" [ref=' + r.refId + "]")
            .join("\n"),
        };
      },
    };
    const page = await openTestPage(
      taskForRound(fixture, "first", services),
      "https://example.test/buttons",
    );
    writes = 0;
    const full = { scope: "full_page" };
    await page.snapshot(full);
    assert.equal(writes, 1);
    nodes = [second, first];
    assert.match(await page.snapshot(full), /"Second" \[ref=2\]/);
    nodes = [second];
    assert.match(await page.snapshot(), /"Second" \[ref=2\]/);
    assert.match(
      await page.snapshot({ scope: "subtree", root: "@2" }),
      /"Second" \[ref=2\]/,
    );
    assert.equal(writes, 1, "same public mapping despite native renumbering");

    const resumed = taskForRound(fixture, "next", {
      ...services,
      pageRefs: new PageRefRegistry(),
    }).page(page.label);
    await resumed.snapshot();
    assert.equal(writes, 1, "resume from persisted state");
    second.name = "Renamed";
    await resumed.snapshot();
    assert.equal(writes, 2);
    assert.equal(
      (await ledger.getPage(7, page.label)).refs.refs[1].name,
      "Renamed",
    );
    await resumed.snapshot(full);
    await resumed.snapshot(full);
    assert.equal(writes, 3, "expire omitted ref exactly once");
    await assert.rejects(() => resumed.click("@1"), /Stale ref/);
    nodes = [first];
    await resumed.snapshot();
    assert.equal(writes, 4, "reactivate a previously omitted node");
    nodes = [];
    loaderId = "next";
    await resumed.snapshot();
    await resumed.snapshot();
    assert.equal(
      writes,
      5,
      "save document invalidation even for empty partial results",
    );
    const state = (await ledger.getPage(7, page.label)).refs;
    assert.equal(state.nextRef, 3);
    assert.ok(state.refs.every((r) => !r.active));
  });
});

test("a viewport snapshot preserves previously registered offscreen iframe refs", async () => {
  await withFixture(async (fixture) => {
    const snapshotFixture = async ({ scope }) => {
      if (scope === "only_within_viewport") {
        return { content: 'root\n  heading "Host"', refs: [] };
      }
      return {
        content: [
          "root",
          '  heading "Host"',
          "  iframe [ref=11]",
          "    root",
          '      button "Hidden frame action" [ref=21]',
        ].join("\n"),
        refs: [
          { refId: 11, backendNodeId: 11, role: "iframe" },
          { refId: 21, backendNodeId: 21, role: "button" },
        ],
      };
    };
    const task = taskForRound(fixture, "round-a", {
      snapshot: snapshotFixture,
    });
    const page = await openTestPage(task, "https://example.test/iframe-host");
    await page.snapshot({ scope: "full_page" });
    assert.equal(
      fixture.services.pageRefs.forTarget(page.targetId).get("21")
        .backendNodeId,
      21,
      "the full snapshot initially advertises the iframe descendant",
    );

    const snapshot = await page.snapshot();

    assert.doesNotMatch(snapshot, /iframe \[ref=/);
    assert.doesNotMatch(snapshot, /Hidden frame action/);
    assert.equal(
      fixture.services.pageRefs.forTarget(page.targetId).get("11")
        .backendNodeId,
      11,
    );
    assert.equal(
      fixture.services.pageRefs.forTarget(page.targetId).get("21")
        .backendNodeId,
      21,
      "a partial viewport snapshot must not invalidate an omitted ref",
    );
    assert.equal(
      fixture.services.pageRefs.isInvalidated(page.targetId, "21"),
      false,
    );
  });
});

test("a subtree snapshot preserves refs outside the observed subtree", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", {
      async snapshot(options) {
        if (options.scope === "full_page") {
          return {
            content: [
              "root",
              '  button "First" [ref=21]',
              '  button "Second" [ref=22]',
            ].join("\n"),
            refs: [
              { refId: 21, backendNodeId: 21, role: "button", name: "First" },
              { refId: 22, backendNodeId: 22, role: "button", name: "Second" },
            ],
          };
        }
        return {
          content: ['button "First" [ref=21]'].join("\n"),
          refs: [
            { refId: 21, backendNodeId: 21, role: "button", name: "First" },
          ],
        };
      },
    });
    const page = await openTestPage(task, "https://example.test/two-actions");
    await page.snapshot({ scope: "full_page" });

    await page.snapshot({ scope: "subtree", root: "@21" });

    assert.equal(
      fixture.services.pageRefs.forTarget(page.targetId).get("22")
        .backendNodeId,
      22,
    );
    assert.equal(
      fixture.services.pageRefs.isInvalidated(page.targetId, "22"),
      false,
    );
  });
});

test("date fill leaves a replacement row untouched after scrolling", async () => {
  await withFixture(async (fixture) => {
    const events = [];
    const field = {
      nodeName: "INPUT",
      tagName: "INPUT",
      type: "date",
      isConnected: true,
      value: "2026-01-01",
      ownerDocument: { defaultView: { getComputedStyle: () => ({}) } },
      getBoundingClientRect: () => ({ width: 120, height: 24 }),
      focus() {},
      dispatchEvent(event) {
        events.push(event.type);
      },
    };
    let recycled = false;
    const task = taskForRound(fixture, "round-a", {
      async snapshot(options) {
        if (options.expectedRowContext) return { rowMatches: !recycled };
        return {
          snapshotVersion: 2,
          content: 'textbox [ref=1] "Date"',
          refs: [
            {
              refId: 1,
              role: "textbox",
              backendNodeId: 21,
              frameProvenance: "page",
              rowContext: "123",
            },
          ],
        };
      },
      async cdp(method, params, ...rest) {
        if (
          method === "Input.dispatchMouseEvent" &&
          params.type === "mouseWheel" &&
          !recycled
        ) {
          recycled = true;
          field.value = "2026-03-01";
        }
        if (
          method === "Runtime.callFunctionOn" &&
          params.functionDeclaration.includes("fillPreparation")
        ) {
          // Run the actual direct-value branch instead of the fixture's text input stub.
          const prepare = Function(`return (${params.functionDeclaration})`)();
          const value = prepare.apply(
            field,
            params.arguments.map((arg) => arg.value),
          );
          return { result: { type: "object", value } };
        }
        return fixture.services.cdp(method, params, ...rest);
      },
    });
    const page = await openTestPage(task, "https://example.test/orders");
    await page.snapshot();
    await page.fill("@1", "2026-02-01");
    assert.equal(field.value, "2026-02-01");
    assert.deepEqual(events, ["input", "change"]);
    events.length = 0;
    fixture.scrollNextClickPoint();
    await assert.rejects(page.fill("@1", "2026-04-01"), /Stale ref: @1/);
    assert.ok(recycled);
    assert.equal(field.value, "2026-03-01");
    assert.deepEqual(events, []);
  });
});

test("click refuses a row recycled by mouseMoved before the press", async () => {
  await withFixture(async (fixture) => {
    const moved = () =>
      fixture.calls.some(
        ([, method, params]) =>
          method === "Input.dispatchMouseEvent" && params.type === "mouseMoved",
      );
    const page = await openTestPage(
      taskForRound(fixture, "round-a", {
        async snapshot(options) {
          if (options.expectedRowContext) return { rowMatches: !moved() };
          return {
            snapshotVersion: 2,
            content: 'button [ref=1] "Open"',
            refs: [
              {
                refId: 1,
                role: "button",
                backendNodeId: 21,
                frameProvenance: "page",
                rowContext: "123",
              },
            ],
          };
        },
      }),
      "https://example.test/orders",
    );
    await page.snapshot();
    await assert.rejects(page.click("@1"), /Stale ref: @1/);
    assert.ok(moved());
    assert.ok(
      !fixture.calls.some(
        ([, method, params]) =>
          method === "Input.dispatchMouseEvent" &&
          params.type === "mousePressed",
      ),
    );
  });
});

test("row actions check the saved record before input even without a new observation", async () => {
  await withFixture(async (fixture) => {
    let matches = true;
    const checks = [];
    const overrides = {
      async snapshot(options) {
        if (options.scope === "subtree") {
          checks.push(options);
          return { rowMatches: matches };
        }
        return {
          snapshotVersion: 2,
          content:
            'button [ref=1] "Open"\nbutton [ref=2] "Choose"\nbutton [ref=3] "Help"',
          refs: [1, 2, 3].map((refId) => ({
            refId,
            role: "button",
            backendNodeId: 20 + refId,
            frameProvenance: "page",
            ...(refId !== 3 ? { rowContext: "18446744073709551614" } : {}),
          })),
        };
      },
    };
    const page = await openTestPage(
      taskForRound(fixture, "round-a", overrides),
      "https://example.test/orders",
    );
    await page.snapshot();
    const next = taskForRound(fixture, "round-b", {
      ...overrides,
      pageRefs: new PageRefRegistry(),
    }).page(page.label);
    await next.click("@3");
    await next.click("@1");
    matches = false;
    await assert.rejects(next.click("@1"), /Stale ref: @1/);
    matches = true;
    await assert.rejects(next.click("@2"), /Stale ref: @2/);
    await assert.rejects(next.click("@1"), /Stale ref: @1/);
    await next.click("@3");
    assert.deepEqual(
      checks.map((q) => [
        q.root,
        q.targetId,
        q.frameId,
        q.expectedRowContext,
        q.includeStableLocator,
      ]),
      Array(3).fill([21, page.targetId, "", "18446744073709551614", false]),
    );
    assert.deepEqual(
      fixture.calls
        .filter(([, method]) => method === "DOM.resolveNode")
        .map(([, , params]) => params.backendNodeId),
      [23, 21, 23],
    );
    assert.match(await next.snapshot(), /ref=4\]/);
  });
});

test("a row action requires a positive check from the owning frame", async () => {
  await withFixture(async (fixture) => {
    const checks = [];
    const task = taskForRound(fixture, "round-a", {
      async ensureFrameSessions() {
        return new Map([["frame-child", "session:target-1"]]);
      },
      async snapshot(options) {
        if (options.expectedRowContext) {
          checks.push(options.frameId);
          if (checks.length === 1) throw new Error("Native read failed");
          return { snapshotVersion: 2, refs: [] };
        }
        return {
          snapshotVersion: 2,
          content: 'iframe\n  button [ref=1] "Open"',
          refs: [
            {
              refId: 1,
              role: "button",
              backendNodeId: 21,
              rowContext: "42",
              frameId: "frame-child",
              frameProvenance: "frame",
            },
          ],
        };
      },
    });
    const page = await openTestPage(task, "https://example.test/orders");
    await page.snapshot();
    await assert.rejects(page.click("@1"), /Native read failed/);
    await assert.rejects(page.click("@1"), /Stale ref: @1/);
    assert.deepEqual(checks, ["frame-child", "frame-child"]);
    assert(!fixture.calls.some(([, method]) => method === "DOM.resolveNode"));
  });
});

test("a recycled row cannot return a new order for an old subtree root", async () => {
  await withFixture(async (fixture) => {
    let rowContext = "A";
    const requests = [];
    const task = taskForRound(fixture, "round-a", {
      async snapshot({ root }) {
        requests.push(root);
        return {
          content: 'button "Choose" [ref=1]',
          refs: [{ refId: 1, backendNodeId: 21, role: "button", rowContext }],
        };
      },
    });
    const page = await openTestPage(task, "https://example.test/orders");
    const read = () => page.snapshot({ scope: "subtree", root: "@1" });
    await page.snapshot();
    assert.match(await read(), /\[ref=1\]/);
    rowContext = "B";
    await assert.rejects(read, /Stale ref: @1/);
    await assert.rejects(read, /Stale ref: @1/);
    assert.deepEqual(requests, [undefined, 21, 21]);
    assert.match(await page.snapshot(), /\[ref=2\]/);
    assert.match(
      await page.snapshot({ scope: "subtree", root: "@2" }),
      /\[ref=2\]/,
    );
  });
});

test("subtree snapshots preserve saved sibling roots when native refs are reused", async () => {
  await withFixture(async (fixture) => {
    const requestedRoots = [];
    const task = taskForRound(fixture, "round-a", {
      async snapshot(options) {
        if (options.scope !== "subtree") {
          return {
            content: "root\n  iframe [ref=1]\n  iframe [ref=2]",
            refs: [
              { refId: 1, backendNodeId: 35, role: "iframe" },
              { refId: 2, backendNodeId: 36, role: "iframe" },
            ],
          };
        }
        requestedRoots.push(options.root);
        return {
          content: 'iframe [ref=1]\n  button "First frame action" [ref=2]',
          refs: [
            { refId: 1, backendNodeId: options.root, role: "iframe" },
            {
              refId: 2,
              backendNodeId: 43,
              role: "button",
              frameId: "frame-child",
            },
          ],
        };
      },
    });
    const page = await openTestPage(task, "https://example.test/siblings");
    await page.snapshot();
    const first = await page.snapshot({ scope: "subtree", root: "@1" });
    assert.doesNotMatch(first, /button.*\[ref=2\]/);
    await page.snapshot({ scope: "subtree", root: "@2" });
    assert.deepEqual(requestedRoots, [35, 36]);
  });
});

test("a subtree preserves native frame provenance without inferring it from indentation", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", {
      async ensureFrameSessions() {
        return new Map([["frame-child", "session:target-1"]]);
      },
      async snapshot(options) {
        if (options.scope === "full_page") {
          return {
            snapshotVersion: 2,
            content: [
              "root",
              "  iframe [ref=11]",
              "    root",
              '      button "Frame root" [ref=21]',
            ].join("\n"),
            refs: [
              {
                refId: 11,
                backendNodeId: 11,
                role: "iframe",
                frameProvenance: "page",
              },
              {
                refId: 21,
                backendNodeId: 21,
                frameId: "frame-child",
                frameProvenance: "frame",
                role: "button",
                name: "Frame root",
              },
            ],
          };
        }
        return {
          snapshotVersion: 2,
          content: [
            'button "Frame root" [ref=21]',
            '  link "Frame child" [ref=22]',
            "  iframe",
            '    button "Unresolved [ref=22]" [ref=23]',
          ].join("\n"),
          refs: [
            {
              refId: 21,
              backendNodeId: 21,
              frameId: "frame-child",
              frameProvenance: "frame",
              role: "button",
              name: "Frame root",
            },
            {
              refId: 22,
              backendNodeId: 22,
              frameId: "frame-child",
              frameProvenance: "frame",
              role: "link",
              name: "Frame child",
            },
            {
              refId: 23,
              backendNodeId: 23,
              role: "button",
              frameProvenance: "unknown",
            },
          ],
        };
      },
    });
    const page = await openTestPage(task, "https://example.test/frame");
    await page.snapshot({ scope: "full_page" });

    await page.snapshot({ scope: "subtree", root: "@21" });

    const unresolved = fixture.services.pageRefs
      .forTarget(page.targetId)
      .get("23");
    assert.equal(unresolved.frameProvenance, "unknown");
    assert.equal(unresolved.frameId, undefined);
    assert.deepEqual(
      fixture.services.pageRefs.forTarget(page.targetId).get("22"),
      {
        backendNodeId: 22,
        role: "link",
        name: "Frame child",
        nth: undefined,
        frameId: "frame-child",
        frameProvenance: "frame",
      },
    );
  });
});

test("a subtree snapshot rooted in an iframe passes the root frameId to native snapshot", async () => {
  await withFixture(async (fixture) => {
    const nativeOptions = [];
    const task = taskForRound(fixture, "round-a", {
      async ensureFrameSessions() {
        return new Map([["frame-child", "session:target-1"]]);
      },
      async snapshot(options) {
        nativeOptions.push({ ...options });
        if (options.scope === "full_page") {
          return {
            snapshotVersion: 2,
            content: [
              "root",
              '  text "browsing context" [ref=8]',
              '  iframe "Example" [ref=11]',
              "    root",
              '      button "Frame root" [ref=21]',
            ].join("\n"),
            refs: [
              // backendNodeId is only unique per renderer, so the main
              // document and the cross-origin frame can share one.
              {
                refId: 8,
                backendNodeId: 8,
                role: "text",
                frameProvenance: "page",
              },
              {
                refId: 11,
                backendNodeId: 11,
                role: "iframe",
                frameProvenance: "page",
              },
              {
                refId: 21,
                backendNodeId: 8,
                frameId: "frame-child",
                frameProvenance: "frame",
                role: "button",
                name: "Frame root",
              },
            ],
          };
        }
        return { content: "subtree", refs: [] };
      },
    });
    const page = await openTestPage(task, "https://example.test/frame");
    await page.snapshot({ scope: "full_page" });

    await page.snapshot({ scope: "subtree", root: "@21" });
    assert.deepEqual(nativeOptions.at(-1), {
      scope: "subtree",
      root: 8,
      frameId: "frame-child",
      includeActionMarks: true,
      includeStableLocator: true,
    });

    await page.snapshot({ scope: "subtree", root: "@8" });
    assert.deepEqual(nativeOptions.at(-1), {
      scope: "subtree",
      root: 8,
      includeActionMarks: true,
      includeStableLocator: true,
    });
  });
});

test("a subtree snapshot accepts unique locator and CSS roots without a prior snapshot", async () => {
  await withFixture(async (fixture) => {
    const nativeOptions = [];
    const baseCdp = fixture.services.cdp;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId) {
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              {
                role: { value: "dialog" },
                name: { value: "Filters" },
                backendDOMNodeId: 61,
              },
              {
                role: { value: "button" },
                name: { value: "One" },
                backendDOMNodeId: 71,
              },
              {
                role: { value: "button" },
                name: { value: "Two" },
                backendDOMNodeId: 72,
              },
            ],
          };
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes(".results")) {
            return params.returnByValue
              ? { result: { value: 1 } }
              : { result: { objectId: "obj:results" } };
          }
          if (expr.includes("[role=")) {
            return params.returnByValue
              ? { result: { value: 1 } }
              : { result: { objectId: "obj:raw-dialog" } };
          }
          if (expr.includes(".missing")) {
            return { result: { value: 0 } };
          }
        }
        if (method === "DOM.describeNode") {
          const map = { "obj:results": 62, "obj:raw-dialog": 63 };
          return { node: { backendNodeId: map[params.objectId] } };
        }
        if (method === "Runtime.releaseObject") return {};
        return baseCdp(method, params, sessionId);
      },
      async snapshot(options) {
        nativeOptions.push({ ...options });
        return {
          content: `subtree:${options.root}\n  button "Apply" [ref=1]`,
          refs: [
            { refId: 1, backendNodeId: 91, role: "button", name: "Apply" },
          ],
        };
      },
    });
    const page = await openTestPage(task, "https://example.test/locator-root");

    const roleSnap = await page.snapshot({
      scope: "subtree",
      root: "loc=role:dialog",
    });
    assert.match(roleSnap, /subtree:61/);
    assert.deepEqual(nativeOptions.at(-1), {
      scope: "subtree",
      root: 61,
      includeActionMarks: true,
      includeStableLocator: true,
    });

    const cssSnap = await page.snapshot({
      scope: "subtree",
      root: "loc=css:.results",
    });
    assert.match(cssSnap, /subtree:62/);
    assert.deepEqual(nativeOptions.at(-1), {
      scope: "subtree",
      root: 62,
      includeActionMarks: true,
      includeStableLocator: true,
    });

    const rawSnap = await page.snapshot({
      scope: "subtree",
      root: '[role="dialog"]',
    });
    assert.match(rawSnap, /subtree:63/);
    assert.deepEqual(nativeOptions.at(-1), {
      scope: "subtree",
      root: 63,
      includeActionMarks: true,
      includeStableLocator: true,
    });

    const callsBeforeErrors = nativeOptions.length;
    await assert.rejects(
      () => page.snapshot({ scope: "subtree", root: "loc=role:button" }),
      (error) => {
        assert.equal(error.kind, "permanent");
        assert.match(error.message, /matched 2 elements/);
        return true;
      },
    );
    await assert.rejects(
      () => page.snapshot({ scope: "subtree", root: "loc=css:.missing" }),
      (error) => {
        assert.equal(error.kind, "transient");
        assert.match(error.message, /matched 0 elements/);
        return true;
      },
    );
    await assert.rejects(
      () => page.snapshot({ scope: "subtree", root: "role=dialog" }),
      (error) => {
        assert.equal(error.kind, "permanent");
        assert.match(error.message, /Invalid locator:/);
        return true;
      },
    );
    assert.equal(
      nativeOptions.length,
      callsBeforeErrors,
      "rejected locator roots must not invoke native snapshot",
    );
  });
});

test("a subtree snapshot with a locator root inside an iframe passes frameId and frame provenance", async () => {
  await withFixture(async (fixture) => {
    const nativeOptions = [];
    const baseCdp = fixture.services.cdp;
    const task = taskForRound(fixture, "round-a", {
      async ensureFrameSessions() {
        return new Map([["frame-child", "session:target-1"]]);
      },
      async cdp(method, params, sessionId) {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "main", loaderId: "loader-main" },
              childFrames: [
                { frame: { id: "frame-child", loaderId: "loader-child" } },
              ],
            },
          };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes:
              params.frameId === "frame-child"
                ? [
                    {
                      role: { value: "dialog" },
                      name: { value: "Embedded" },
                      backendDOMNodeId: 8,
                    },
                  ]
                : [],
          };
        }
        return baseCdp(method, params, sessionId);
      },
      async snapshot(options) {
        nativeOptions.push({ ...options });
        return {
          snapshotVersion: 2,
          content: 'dialog "Embedded"\n  button "Confirm" [ref=1]',
          refs: [
            {
              refId: 1,
              backendNodeId: 33,
              frameId: "frame-child",
              frameProvenance: "frame",
              role: "button",
              name: "Confirm",
            },
          ],
        };
      },
    });
    const page = await openTestPage(task, "https://example.test/frame-locator");

    await page.snapshot({ scope: "subtree", root: "loc=role:dialog" });
    assert.deepEqual(nativeOptions.at(-1), {
      scope: "subtree",
      root: 8,
      frameId: "frame-child",
      includeActionMarks: true,
      includeStableLocator: true,
    });

    const stored = fixture.services.pageRefs.forTarget(page.targetId).get("1");
    assert.equal(stored.frameId, "frame-child");
    assert.equal(stored.frameProvenance, "frame");
  });
});

for (const scenario of [
  "stable",
  "swap",
  "duplicate",
  "unchanged",
  "unrelated",
  "timeout",
  "churn",
]) {
  test(`locator snapshot during child frame transition: ${scenario}`, async () => {
    await withFixture(async (fixture) => {
      const main = "session:target-1";
      let discoveries = 0;
      let probes = 0;
      const roots = [];
      const baseCdp = fixture.services.cdp;
      const task = taskForRound(fixture, "round-a", {
        async ensureFrameSessions() {
          discoveries++;
          const remote =
            probes > 0 && ["swap", "duplicate", "timeout"].includes(scenario);
          const id = scenario === "churn" ? `child-${probes}` : "child";
          const frames = new Map([[id, remote ? "remote" : main]]);
          if (scenario === "unrelated")
            frames.set("other", probes ? "remote" : main);
          return frames;
        },
        async cdp(method, params, sessionId) {
          if (method === "Page.getFrameTree") {
            const id = sessionId === main ? "main" : "child";
            return { frameTree: { frame: { id, loaderId: id } } };
          }
          if (method === "Accessibility.getFullAXTree") {
            if (params.frameId) {
              probes++;
              if (scenario === "timeout") throw new Error("AX read timeout");
              if (scenario !== "stable")
                throw new Error("Frame with the given frameId is not found.");
              return { nodes: [] };
            }
            if (sessionId !== main && scenario !== "duplicate")
              return { nodes: [] };
            return {
              nodes: [
                {
                  role: { value: "link" },
                  name: { value: "Example" },
                  backendDOMNodeId: probes ? 2 : 1,
                },
              ],
            };
          }
          return baseCdp(method, params, sessionId);
        },
        async snapshot(options) {
          roots.push(options.root);
          return { snapshotVersion: 2, content: "example", refs: [] };
        },
      });
      const page = await openTestPage(task, "https://example.test/swap");
      const reading = page.snapshot({
        scope: "subtree",
        root: 'loc=role:link[name="Example"]',
      });
      if (scenario === "stable" || scenario === "swap") {
        await reading;
        assert.deepEqual(roots, [scenario === "swap" ? 2 : 1]);
        assert.equal(discoveries, scenario === "swap" ? 3 : 2);
      } else {
        await assert.rejects(
          reading,
          scenario === "duplicate"
            ? /matched 2 elements/
            : scenario === "timeout"
              ? /AX read timeout/
              : /Frame with the given frameId/,
        );
        assert.deepEqual(roots, []);
        if (scenario === "timeout") assert.equal(discoveries, 1);
      }
      assert.equal(probes, scenario === "churn" ? 3 : 1);
    });
  });
}

test("a subtree snapshot with a locator root re-resolves when the document commits mid-capture", async () => {
  await withFixture(async (fixture) => {
    let loaderId = "before";
    const requestedRoots = [];
    const baseCdp = fixture.services.cdp;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId) {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "main", loaderId } } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              {
                role: { value: "dialog" },
                name: { value: loaderId },
                backendDOMNodeId: loaderId === "before" ? 10 : 20,
              },
            ],
          };
        }
        return baseCdp(method, params, sessionId);
      },
      async snapshot(options) {
        requestedRoots.push(options.root);
        if (requestedRoots.length === 1) loaderId = "after";
        return { content: `subtree:${options.root}`, refs: [] };
      },
    });
    const page = await openTestPage(task, "https://example.test/commit-retry");

    const text = await page.snapshot({
      scope: "subtree",
      root: "loc=role:dialog",
    });
    assert.match(text, /subtree:20/);
    assert.deepEqual(requestedRoots, [10, 20]);
  });
});

for (const expression of ["document.title", () => document.title]) {
  test(`Page evaluate preserves snapshot refs for a read-only ${typeof expression}`, async () => {
    await withFixture(async (fixture) => {
      const task = taskForRound(fixture, "round-a");
      const page = await openTestPage(task, "https://example.test/select");
      await page.snapshot({ scope: "full_page" });
      await page.evaluate(expression);

      assert.deepEqual(await page.selectOption("@21", "nl"), ["nl"]);
      assert.equal(
        fixture.calls.filter(([kind]) => kind === "snapshot").length,
        1,
        "reading the Page must not require a new snapshot",
      );
      assert.equal(
        fixture.calls.find(([, method]) => method === "DOM.resolveNode")[2]
          .backendNodeId,
        21,
      );
    });
  });
}

test("read-only evaluate preserves a published ref across Agent rounds", async () => {
  await withFixture(async (fixture) => {
    const page = await openTestPage(
      taskForRound(fixture, "round-a"),
      "https://example.test/select",
    );
    await page.snapshot();
    const inspected = taskForRound(fixture, "round-b", {
      pageRefs: new PageRefRegistry(),
    }).page(page.label);
    await inspected.evaluate("document.title");
    const restored = taskForRound(fixture, "round-c", {
      pageRefs: new PageRefRegistry(),
    }).page(page.label);

    assert.deepEqual(await restored.selectOption("@21", "nl"), ["nl"]);
    assert.equal(
      fixture.calls.filter(([kind]) => kind === "snapshot").length,
      1,
      "each round must reuse the original published mapping",
    );
    assert.equal(
      fixture.calls.find(([, method]) => method === "DOM.resolveNode")[2]
        .backendNodeId,
      21,
    );
  });
});

test("subtree snapshot resolves its root in the addressed Page", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const first = await openTestPage(task, "https://example.test/first");
    const second = await openTestPage(task, "https://example.test/second");

    await first.snapshot();
    await second.snapshot();
    assert.equal(fixture.activeTarget(), "target-2");

    assert.match(
      await first.snapshot({ scope: "subtree", root: "ref=21" }),
      /^\[p1 "https:\/\/example\.test\/first"\]\nsnapshot:https:\/\/example\.test\/first/,
    );
    assert.equal(fixture.activeTarget(), "target-1");
    assert.deepEqual(fixture.snapshotOptions.at(-1), {
      scope: "subtree",
      root: 21,
      includeActionMarks: true,
      includeStableLocator: true,
    });
  });
});

test("metadata reads stay target-scoped while evaluate and screenshot activate their Page", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const first = await openTestPage(task, "https://example.test/first");
    await openTestPage(task, "https://example.test/second");

    assert.equal(fixture.activeTarget(), "target-2");
    assert.equal(await first.url(), "https://example.test/first");
    assert.equal(await first.title(), "https://example.test/first");
    assert.deepEqual(await first.info(), {
      url: "https://example.test/first",
      title: "https://example.test/first",
      w: 801,
      h: 600,
      sx: 0,
      sy: 0,
      pw: 1200,
      ph: 900,
    });
    assert.equal(
      fixture.activeTarget(),
      "target-2",
      "metadata reads must not activate the addressed page",
    );
    assert.deepEqual(
      await first.evaluate((value) => value, { source: "first" }),
      { source: "first" },
    );
    assert.equal(
      fixture.activeTarget(),
      "target-1",
      "page.evaluate must activate the page whose JavaScript it runs",
    );
    assert.equal(
      await first.screenshot({ path: "/tmp/first.png", fullPage: true }),
      "/tmp/first.png",
    );
    assert(
      fixture.calls.some(
        ([kind, path, options, sessionId]) =>
          kind === "screenshot" &&
          path === "/tmp/first.png" &&
          options.full === true &&
          !Object.hasOwn(options, "fullPage") &&
          sessionId === "session:target-1",
      ),
      "page.screenshot must map Playwright-style options to the v1 capture driver",
    );
    await assert.rejects(
      () => first.screenshot({ path: "/tmp/device.png", scale: "device" }),
      /scale must be one of css/,
    );
    assert.equal(
      await first.screenshot({ path: "/tmp/css.png", scale: "css" }),
      "/tmp/css.png",
    );
    assert(
      fixture.calls.some(
        ([kind, path, options, sessionId]) =>
          kind === "screenshot" &&
          path === "/tmp/css.png" &&
          options.scale === "css" &&
          sessionId === "session:target-1",
      ),
      "page.screenshot must forward the explicit scale mode",
    );
    await assert.rejects(
      () => first.screenshot("/tmp/legacy.png"),
      /options must be an object/,
    );
    for (const path of ["./step1-initial.png", "shots/before.png", ""]) {
      await assert.rejects(
        () => first.screenshot({ path }),
        /page\.screenshot path must be an absolute file path/,
        `page.screenshot must reject the relative path ${JSON.stringify(path)}`,
      );
    }
    assert(
      !fixture.calls.some(
        ([kind, path]) => kind === "screenshot" && !path.startsWith("/"),
      ),
      "relative screenshot paths must be rejected before capture",
    );
    assert.equal(
      fixture.activeTarget(),
      "target-1",
      "screenshot must activate the page before visual capture",
    );

    const pageCalls = fixture.calls.filter(
      ([kind, , , sessionId]) =>
        (kind === "cdp" || kind === "screenshot") &&
        sessionId === "session:target-1",
    );
    assert(pageCalls.length >= 5);
    assert(
      pageCalls.every(([, , , sessionId]) => sessionId === "session:target-1"),
    );
    const pageEvaluation = pageCalls.find(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Runtime.evaluate" &&
        params.expression.includes("__egoPageEvaluate"),
    );
    assert.match(pageEvaluation[2].expression, /value.*=> value/);
    assert.match(pageEvaluation[2].expression, /source/);
    assert.equal(
      pageCalls.some(
        ([kind, method]) =>
          kind === "cdp" && method === "Runtime.callFunctionOn",
      ),
      false,
    );
  });
});

test("Page evaluate rejects ambiguous or non-serializable arguments", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/evaluate");
    const cyclic = {};
    cyclic.self = cyclic;

    await assert.rejects(
      () => page.evaluate("document.title", { ignored: true }),
      /string expression does not accept an argument/,
    );
    await assert.rejects(
      () => page.evaluate((value) => value, cyclic),
      /argument must be JSON-serializable/,
    );
    await assert.rejects(
      () => page.evaluate(42),
      /expects a function or string expression/,
    );
  });
});

test("Page evaluate follows JSON omission rules in one CDP request", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/evaluate");
    fixture.calls.length = 0;

    const result = await page.evaluate((value) => value, {
      kept: 1,
      omitted: undefined,
      list: [undefined, "ready"],
    });

    assert.deepEqual(result, { kept: 1, list: [null, "ready"] });
    const evaluationCalls = fixture.calls.filter(
      ([kind, method]) =>
        kind === "cdp" &&
        (method === "Runtime.evaluate" ||
          method === "Runtime.callFunctionOn" ||
          method === "Runtime.releaseObject"),
    );
    assert.equal(evaluationCalls.length, 1);
    assert.equal(evaluationCalls[0][1], "Runtime.evaluate");
    assert.match(evaluationCalls[0][2].expression, /__egoPageEvaluate/);
  });
});

test("Page evaluate preserves a large nested JSON argument", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(
      task,
      "https://example.test/evaluate-complex",
    );
    const argument = {
      marker: "复杂 input 😀 quotes: \" ' ` and a newline\n",
      config: {
        enabled: true,
        nullable: null,
        flags: [true, false, null],
        nested: { level: { value: "深层值" } },
      },
      rows: Array.from({ length: 128 }, (_, index) => ({
        id: index,
        label: `row-${index}-数据`,
        tags: [`tag-${index % 7}`, "共享", `quoted-\"${index}\"`],
        metrics: { value: index * 3, valid: index % 2 === 0 },
      })),
    };

    const result = await page.evaluate(async (input) => input, argument);

    assert.deepEqual(result, argument);
    assert.equal(fixture.activeTarget(), page.targetId);
  });
});

test("Page evaluate preserves user exceptions that resemble protocol timeouts", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (
          method === "Runtime.evaluate" &&
          params.expression.includes("userTimeoutLikeError")
        ) {
          return {
            result: {
              type: "object",
              subtype: "error",
              description: "Error: Execution was terminated",
            },
            exceptionDetails: { text: "Uncaught" },
          };
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/evaluate");

    await assert.rejects(
      () =>
        page.evaluate(function userTimeoutLikeError() {
          throw new Error("Execution was terminated");
        }),
      (error) => {
        assert.equal(error.code, undefined);
        assert.match(error.message, /Execution was terminated/);
        return true;
      },
    );
  });
});

test("Page.waitForFunction gives one predicate the remaining overall timeout", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let timedCall;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (
          method === "Runtime.evaluate" &&
          params.expression.includes("__egoWaitForFunction")
        ) {
          timedCall = { params, timeoutMs };
          return {
            result: {
              type: "object",
              value: {
                matched: true,
                url: "https://example.test/wait",
                title: "wait",
              },
            },
          };
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/wait");

    assert.equal(
      await page.waitForFunction(
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 1_500));
          return true;
        },
        undefined,
        { timeout: 2_500 },
      ),
      true,
    );
    assert.equal(timedCall.params.timeout, 2_500);
    assert.equal(timedCall.timeoutMs, 2_750);
  });
});

test("Page evaluate gives synchronous code an execution deadline", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let first = true;
    let timedCall;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (
          first &&
          method === "Runtime.evaluate" &&
          params.expression.includes("__egoPageEvaluate")
        ) {
          first = false;
          timedCall = { params, timeoutMs };
          throw new Error("Execution was terminated");
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/evaluate");

    await assert.rejects(
      () =>
        page.evaluate(() => {
          while (true) {}
        }),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_EVALUATION_TIMED_OUT");
        assert.equal(error.executionStopped, true);
        assert.equal(error.mayHaveLateEffects, true);
        assert.equal(error.pageResponsive, true);
        assert.match(error.message, /execution was stopped/i);
        assert.match(error.message, /Reload or close the Page when/);
        return true;
      },
    );
    assert.equal(timedCall.params.timeout, 14_000);
    assert.equal(timedCall.timeoutMs, 15_000);
    assert.deepEqual(await page.evaluate((value) => value, "ready"), "ready");
  });
});

test("Page evaluate distinguishes a responsive pending promise from a stuck renderer", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let first = true;
    let probes = 0;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (
          first &&
          method === "Runtime.evaluate" &&
          params.expression.includes("__egoPageEvaluate")
        ) {
          first = false;
          throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
        }
        if (method === "Runtime.evaluate" && params.expression === "1") {
          probes += 1;
          return { result: { type: "number", value: 1 } };
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/evaluate");

    await assert.rejects(
      () => page.evaluate(async () => new Promise(() => {})),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_EVALUATION_TIMED_OUT");
        assert.equal(error.executionStopped, false);
        assert.equal(error.mayHaveLateEffects, true);
        assert.equal(error.pageResponsive, true);
        assert.match(error.message, /still pending/i);
        return true;
      },
    );
    assert.equal(probes, 1);
    assert.equal(
      fixture.calls.some(
        ([kind, method]) =>
          kind === "cdp" && method === "Runtime.terminateExecution",
      ),
      false,
    );
  });
});

test("Page evaluate terminates execution only after its health probe also times out", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let initial = true;
    let healthChecks = 0;
    let terminateCalls = 0;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (
          initial &&
          method === "Runtime.evaluate" &&
          params.expression.includes("__egoPageEvaluate")
        ) {
          initial = false;
          throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
        }
        if (method === "Runtime.evaluate" && params.expression === "1") {
          healthChecks += 1;
          if (healthChecks === 1) {
            throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
          }
          return { result: { type: "number", value: 1 } };
        }
        if (method === "Runtime.terminateExecution") {
          terminateCalls += 1;
          return {};
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/evaluate");

    await assert.rejects(
      () =>
        page.evaluate(() => {
          while (true) {}
        }),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_EVALUATION_TIMED_OUT");
        assert.equal(error.executionStopped, true);
        assert.equal(error.mayHaveLateEffects, true);
        assert.equal(error.pageResponsive, true);
        assert.match(error.message, /renderer stopped responding/i);
        assert.match(error.message, /Reload or close the Page when/);
        return true;
      },
    );
    assert.equal(terminateCalls, 1);
    assert.equal(healthChecks, 2);
  });
});

test("Page evaluate retries when termination is consumed by the first recovery probe", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let initial = true;
    let healthChecks = 0;
    let terminateCalls = 0;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (
          initial &&
          method === "Runtime.evaluate" &&
          params.expression.includes("__egoPageEvaluate")
        ) {
          initial = false;
          throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
        }
        if (method === "Runtime.evaluate" && params.expression === "1") {
          healthChecks += 1;
          if (healthChecks === 1) {
            throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
          }
          if (healthChecks === 2) {
            throw new Error("Execution was terminated");
          }
          return { result: { type: "number", value: 1 } };
        }
        if (method === "Runtime.terminateExecution") {
          terminateCalls += 1;
          return {};
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/evaluate");

    await assert.rejects(
      () =>
        page.evaluate(() => {
          while (true) {}
        }),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_EVALUATION_TIMED_OUT");
        assert.equal(error.executionStopped, true);
        assert.equal(error.pageResponsive, true);
        return true;
      },
    );
    assert.equal(terminateCalls, 1);
    assert.equal(healthChecks, 3);
  });
});

test("Page fetch activates its target and returns a structured non-2xx response", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const first = await openTestPage(task, "https://example.test/first");
    await openTestPage(task, "https://example.test/second");

    const response = await first.fetch("/api/teapot", {
      method: "POST",
      headers: { "x-request": "page-fetch" },
      body: "payload",
      timeout: 250,
    });

    assert.deepEqual(response, {
      ok: false,
      status: 418,
      statusText: "I'm a Teapot",
      url: "https://example.test/api/teapot",
      headers: {
        "content-type": "text/plain",
        "x-fixture": "page-fetch",
      },
      body: "short and stout",
    });
    assert.equal(fixture.activeTarget(), first.targetId);
    const fetchCall = fixture.calls.find(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Runtime.evaluate" &&
        params.expression.includes("__egoPageEvaluate") &&
        params.expression.includes("window.fetch"),
    );
    const argumentMatch = /JSON\.parse\(("(?:\\.|[^"\\])*")\)/.exec(
      fetchCall[2].expression,
    );
    assert.deepEqual(JSON.parse(JSON.parse(argumentMatch[1])), {
      url: "/api/teapot",
      options: {
        method: "POST",
        headers: { "x-request": "page-fetch" },
        body: "payload",
      },
      timeoutMs: 250,
      responseType: "text",
    });
    assert.equal(fetchCall[3], "session:target-1");
    assert.equal(fetchCall[4], 1_250);
  });
});

test("Page fetch validates its JSON options and millisecond timeout", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/fetch");
    const cyclic = {};
    cyclic.self = cyclic;

    await assert.rejects(
      () => page.fetch("/api/text", { timeout: 0 }),
      /positive number of milliseconds/,
    );
    await assert.rejects(
      () => page.fetch("/api/text", { signal: {} }),
      /page\.fetch received unknown option: signal/,
    );
    await assert.rejects(
      () => page.fetch("/api/text", { headers: cyclic }),
      /headers must be an object with string values/,
    );
  });
});

test("Page fetch reports browser CORS failures without an evaluation wrapper", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/fetch");
    fixture.failNextFetch(
      'page.fetch uses window.fetch and obeys browser CORS. Request "https://cdn.example.test/image.png" from "https://example.test" failed: TypeError: Failed to fetch',
    );

    await assert.rejects(
      () => page.fetch("https://cdn.example.test/image.png"),
      (error) => {
        assert.match(error.message, /page\.fetch uses window\.fetch/);
        assert.match(error.message, /obeys browser CORS/);
        assert.doesNotMatch(error.message, /JavaScript evaluation failed/);
        return true;
      },
    );
  });
});

test("Page fetch saves a binary response without converting it to text", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/fetch");
    const path = join(fixture.rootDir, "downloads", "image.png");

    const response = await page.fetch("/image.png", { saveAs: path });

    assert.equal(response.savedPath, path);
    assert.equal(response.body, undefined);
    assert.deepEqual(await readFile(path), Buffer.from("\x89PNG\r\n\x1a\n"));
  });
});

test("Page fetch rejects a relative saveAs path before requesting", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/fetch");

    await assert.rejects(
      () => page.fetch("/image.png", { saveAs: "./image.png" }),
      /page\.fetch saveAs must be an absolute file path/,
    );
  });
});

test("Page click fails closed when native mouse dispatch times out", async () => {
  await withFixture(async (fixture) => {
    fixture.tabs.set("target-user", {
      targetId: "target-user",
      url: "https://example.test/user",
      title: "Existing user page",
      active: false,
    });
    const task = taskForRound(fixture, "round-a", { pageBudget: 2 });
    const first = await openTestPage(task, "https://example.test/first");
    await openTestPage(task, "https://example.test/second");
    fixture.openPopupOnNextClick("https://example.test/popup");
    fixture.timeoutNextMouseDispatch();

    await assert.rejects(
      () => first.click("#open-popup"),
      /CDP request timed out: Input\.dispatchMouseEvent/,
    );
    const inventory = await task.tabs();
    assert.equal(
      inventory.find((item) => item.targetId === "target-user").openedBy,
      "unknown",
      "a tab that existed before the action keeps its unknown origin",
    );
    assert.equal(
      inventory.some((item) => item.targetId === "target-3"),
      false,
    );
    assert(
      fixture.calls.some(
        ([kind, method, , sessionId]) =>
          kind === "cdp" &&
          method === "Input.dispatchMouseEvent" &&
          sessionId === "session:target-1",
      ),
    );
    assert.equal(
      fixture.activeTarget(),
      "target-1",
      "click must leave its Page active",
    );
  });
});

test("Page click returns a pending JavaScript dialog without waiting for input completion", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/dialog");
    fixture.openDialogOnNextClick();

    assert.deepEqual(await page.click("#open-dialog"), {
      dialog: {
        type: "alert",
        message: "Confirm action",
        url: "https://example.test/dialog",
      },
    });
    assert.deepEqual(await page.info(), {
      dialog: {
        type: "alert",
        message: "Confirm action",
        url: "https://example.test/dialog",
      },
    });

    const activationsBeforeHandle = fixture.calls.filter(
      ([kind, method]) => kind === "cdp" && method === "Target.activateTarget",
    ).length;
    assert.equal(await page.acceptDialog(), true);
    assert.equal(await page.acceptDialog(), false);
    assert.equal(
      fixture.calls.filter(
        ([kind, method]) =>
          kind === "cdp" && method === "Target.activateTarget",
      ).length,
      activationsBeforeHandle,
      "handling a modal dialog must not re-activate its already active Page",
    );
    assert(
      fixture.calls.some(
        ([kind, method, , sessionId]) =>
          kind === "cdp" &&
          method === "Page.handleJavaScriptDialog" &&
          sessionId === "session:target-1",
      ),
    );
    assert.equal((await page.info()).url, "https://example.test/dialog");
  });
});

test("a no-dialog response keeps current snapshot refs", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/dialog");
    await page.snapshot({ scope: "full_page" });

    assert.equal(
      fixture.services.pageRefs.forTarget(page.targetId).get("21")
        .backendNodeId,
      21,
    );
    assert.equal(await page.dismissDialog(), false);
    assert.equal(
      fixture.services.pageRefs.forTarget(page.targetId).get("21")
        .backendNodeId,
      21,
      "an idempotent no-dialog call must not invalidate an unchanged DOM",
    );
  });
});

test("Page accepts prompt text and dismisses dialogs on its own session", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const first = await openTestPage(task, "https://example.test/first");
    const second = await openTestPage(task, "https://example.test/second");

    fixture.openDialogOnNextClick({
      type: "prompt",
      message: "Choose a name",
      defaultPrompt: "guest",
    });
    const promptReceipt = await first.click("#prompt");
    assert.equal(promptReceipt.dialog.defaultPrompt, "guest");
    assert.equal(await second.dismissDialog(), false);
    assert.equal(await first.acceptDialog("agent"), true);

    fixture.openDialogOnNextClick({ type: "confirm", message: "Continue?" });
    await first.click("#confirm");
    assert.equal(await first.dismissDialog(), true);

    const dialogCalls = fixture.calls.filter(
      ([kind, method]) =>
        kind === "cdp" && method === "Page.handleJavaScriptDialog",
    );
    assert.deepEqual(
      dialogCalls.map(([, , params, sessionId]) => [params, sessionId]),
      [
        [{ accept: false }, "session:target-2"],
        [{ accept: true, promptText: "agent" }, "session:target-1"],
        [{ accept: false }, "session:target-1"],
      ],
    );
  });
});

test("Page fill uses its target session and reports no popup when none opened", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const first = await openTestPage(task, "https://example.test/first");
    await openTestPage(task, "https://example.test/second");

    assert.deepEqual(await first.fill("#text-input", "filled"), {});
    const insertText = fixture.calls.find(
      ([kind, method]) => kind === "cdp" && method === "Input.insertText",
    );
    assert.deepEqual(insertText, [
      "cdp",
      "Input.insertText",
      { text: "filled" },
      "session:target-1",
    ]);
    const fillPreparation = fixture.calls.find(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Runtime.callFunctionOn" &&
        params.functionDeclaration.includes("fillPreparation"),
    );
    assert(fillPreparation, "fill must validate and select the target element");
    assert.deepEqual(
      fixture.calls.find(([kind]) => kind === "showAgentMousePosition"),
      ["showAgentMousePosition", 40, 60],
      "fill must move the visible agent cursor to its focused element",
    );
    assert.equal(
      fixture.calls.some(
        ([kind, method]) =>
          kind === "cdp" && method === "Input.dispatchMouseEvent",
      ),
      false,
      "the fill cursor hint must not synthesize a website mouse event",
    );
    assert.equal(
      fixture.calls.some(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Runtime.callFunctionOn" &&
          params.functionDeclaration.includes(
            "dispatchEvent(new Event('change'",
          ),
      ),
      false,
      "ordinary text fill must rely on native input instead of duplicate synthetic events",
    );
    assert.equal(
      fixture.activeTarget(),
      "target-1",
      "fill must leave its Page active",
    );
  });
});

test("Page fill retries an unchanged contenteditable once with a real click", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/editor");
    fixture.configureFill({
      kind: "contenteditable",
      initialText: "old text",
      ignoreInsertions: 1,
    });
    fixture.calls.length = 0;

    assert.deepEqual(await page.fill("[contenteditable]", "new text"), {});
    assert.equal(fixture.fillText(), "new text");
    assert.equal(
      fixture.calls.filter(
        ([kind, method]) => kind === "cdp" && method === "Input.insertText",
      ).length,
      2,
      "the standard input attempt should run once before the pointer fallback",
    );
    assert.deepEqual(
      fixture.calls
        .filter(
          ([kind, method]) =>
            kind === "cdp" && method === "Input.dispatchMouseEvent",
        )
        .map(([, , params]) => params.type),
      ["mouseMoved", "mousePressed", "mouseReleased"],
      "the fallback should perform exactly one real click",
    );
  });
});

test("Page fill refuses a pointer fallback that would activate an interactive descendant", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/editor");
    fixture.configureFill({
      kind: "contenteditable",
      initialText: "linked text",
      ignoreInsertions: 1,
    });
    fixture.configureUnsafeFillActivation(
      '<a href="https://example.test/link">',
    );
    fixture.calls.length = 0;

    await assert.rejects(
      () => page.fill("[contenteditable]", "replacement"),
      (error) => {
        assert.equal(error.kind, "permanent");
        assert.match(error.message, /cannot safely activate.*<a href=/i);
        return true;
      },
    );
    assert.equal(
      fixture.calls.some(
        ([kind, method]) =>
          kind === "cdp" && method === "Input.dispatchMouseEvent",
      ),
      false,
      "a fill fallback must not click an interactive descendant",
    );
  });
});

test("Page fill rejects when a contenteditable still ignores the pointer fallback", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/editor");
    fixture.configureFill({
      kind: "contenteditable",
      initialText: "old text",
      ignoreInsertions: 2,
    });

    await assert.rejects(
      () => page.fill("[contenteditable]", "new text"),
      /did not accept the text.*click the editor and use page\.keyboard/i,
    );
    assert.equal(fixture.fillText(), "old text");
  });
});

test("Page fill retries an unchanged regular input once with a real click", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/form");
    fixture.configureFill({ kind: "input", ignoreInsertions: 1 });
    fixture.calls.length = 0;

    assert.deepEqual(
      await page.fill("input[name=email]", "user@example.test"),
      {},
    );
    assert.equal(fixture.fillText(), "user@example.test");
    assert.deepEqual(
      fixture.calls
        .filter(
          ([kind, method]) =>
            kind === "cdp" && method === "Input.dispatchMouseEvent",
        )
        .map(([, , params]) => params.type),
      ["mouseMoved", "mousePressed", "mouseReleased"],
    );
  });
});

test("Page fill accepts application formatting without a pointer retry", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/formatted");
    fixture.configureFill({
      kind: "input",
      initialText: "$600,000",
      transform: (text) => `$${Number(text).toLocaleString("en-US")}`,
    });
    fixture.calls.length = 0;

    assert.deepEqual(await page.fill("#price", "610000"), {});
    assert.equal(fixture.fillText(), "$610,000");
    assert.equal(
      fixture.calls.filter(
        ([kind, method]) => kind === "cdp" && method === "Input.insertText",
      ).length,
      1,
      "a semantically equivalent formatted value must not be typed twice",
    );
  });
});

test("Page fill retries an appended value and accepts the transformed retry", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/formatted");
    fixture.configureFill({
      kind: "input",
      initialText: "$600,000",
      transform: (text, current, attempt) =>
        attempt === 1
          ? current + text
          : `$${Number(text).toLocaleString("en-US")}`,
    });
    fixture.calls.length = 0;

    assert.deepEqual(await page.fill("#price", "610000"), {});
    assert.equal(fixture.fillText(), "$610,000");
    assert.equal(
      fixture.calls.filter(
        ([kind, method]) => kind === "cdp" && method === "Input.insertText",
      ).length,
      2,
    );
  });
});

test("Page fill retries a contenteditable that prepended instead of replacing", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/editor");
    // A code editor that ignores the DOM Range selection until a real
    // pointer activation inserts at offset 0 on the first attempt.
    fixture.configureFill({
      kind: "contenteditable",
      initialText: "const old = 1;",
      transform: (text, current, attempt) =>
        attempt === 1 ? text + current : text,
    });
    fixture.calls.length = 0;

    assert.deepEqual(
      await page.fill("[contenteditable]", "const next = 2;"),
      {},
    );
    assert.equal(fixture.fillText(), "const next = 2;");
    const cdpMethods = fixture.calls
      .filter(([kind]) => kind === "cdp")
      .map(([, method]) => method);
    assert.equal(
      cdpMethods.filter((method) => method === "Input.insertText").length,
      2,
    );
    assert.ok(
      cdpMethods.includes("Input.dispatchMouseEvent"),
      "a prepended fill must retry after a real pointer activation",
    );
  });
});

test("Page fill rejects a contenteditable that keeps inserting into the old text", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/editor");
    fixture.configureFill({
      kind: "contenteditable",
      initialText: "old text",
      transform: (text, current, attempt) =>
        attempt === 1
          ? text + current
          : current.slice(0, 3) + text + current.slice(3),
    });

    await assert.rejects(
      () => page.fill("[contenteditable]", "new"),
      /did not accept the text.*click the editor and use page\.keyboard/i,
    );
  });
});

test("Page fill accepts a controlled component transformation", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/controlled");
    fixture.configureFill({
      kind: "input",
      initialText: "old",
      transform: (text) => text.toUpperCase(),
    });

    assert.deepEqual(await page.fill("#controlled", "hello"), {});
    assert.equal(fixture.fillText(), "HELLO");
  });
});

test("Page selectOption selects values through the addressed Page", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/form");

    assert.deepEqual(await page.selectOption("#country", "nl"), ["nl"]);
    assert.deepEqual(await page.selectOption("#tags", ["one", "two"]), [
      "one",
      "two",
    ]);
    assert.deepEqual(fixture.selectedValues(), ["one", "two"]);
  });
});

test("Page selectOption accepts Playwright-style labels, values, and indexes", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/form");

    fixture.configureSelectOptions([
      { value: "09", label: "September" },
      { value: "10", label: "October" },
    ]);
    assert.deepEqual(await page.selectOption("#month", { label: "October" }), [
      "10",
    ]);
    fixture.configureSelectOptions([
      { value: "AZ", label: "Arizona" },
      { value: "CA", label: "California" },
    ]);
    assert.deepEqual(await page.selectOption("#state", "Arizona"), ["AZ"]);
    fixture.configureSelectOptions([
      { value: "one", label: "One" },
      { value: "two", label: "Two" },
    ]);
    assert.deepEqual(
      await page.selectOption("#tags", [{ value: "one" }, { index: 1 }]),
      ["one", "two"],
    );
  });
});

test("Page selectOption validates option descriptors", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/form");

    assert.deepEqual(await page.selectOption("#month", null), []);
    assert.deepEqual(await page.selectOption("#month", []), []);
    await assert.rejects(
      () => page.selectOption("#month", {}),
      /must specify value, label, or index/,
    );
    await assert.rejects(
      () => page.selectOption("#month", { index: -1 }),
      /index must be a non-negative integer/,
    );
    await assert.rejects(
      () => page.selectOption("#month", { text: "October" }),
      /unknown field "text"/,
    );
  });
});

test("Page selectOption clears existing values before applying new choices", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/form");
    await page.selectOption("#tags", ["one", "two"]);

    const actionCall = fixture.calls.find(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Runtime.callFunctionOn" &&
        params.functionDeclaration.includes("selectOptionsForAction"),
    );
    assert(actionCall, "selectOption sends its browser-side action function");
    const selectOptionsForAction = Function(
      `return (${actionCall[2].functionDeclaration})`,
    )();
    const options = [
      { value: "one", label: "One", selected: false },
      { value: "two", label: "Two", selected: false },
      { value: "undefined", label: "Undefined", selected: true },
      { value: "", label: "None", selected: false },
    ];
    const select = {
      tagName: "SELECT",
      isConnected: true,
      disabled: false,
      multiple: true,
      options,
      ownerDocument: {
        defaultView: {
          getComputedStyle: () => ({ display: "block", visibility: "visible" }),
        },
      },
      getBoundingClientRect: () => ({ width: 100, height: 30 }),
      get selectedOptions() {
        return options.filter((option) => option.selected);
      },
      dispatchEvent() {},
    };

    assert.deepEqual(selectOptionsForAction.call(select, ["one", "two"]), {
      selected: ["one", "two"],
    });
    assert.deepEqual(selectOptionsForAction.call(select, []), { selected: [] });
    assert.deepEqual(selectOptionsForAction.call(select, [""]), {
      selected: [""],
    });
    assert.deepEqual(
      options.filter((option) => option.selected).map((option) => option.value),
      [""],
      "an empty string is a valid option value",
    );
    assert.deepEqual(selectOptionsForAction.call(select, []), { selected: [] });

    options[1].disabled = true;
    assert.deepEqual(selectOptionsForAction.call(select, [{ value: "two" }]), {
      selected: ["two"],
    });
    assert.deepEqual(
      options.filter((option) => option.selected).map((option) => option.value),
      ["two"],
      "a disabled option remains programmatically selectable",
    );

    options[1].disabled = false;
    select.disabled = true;
    assert.deepEqual(selectOptionsForAction.call(select, ["one"]), {
      error: "element is disabled",
    });
    select.disabled = false;
    assert.deepEqual(selectOptionsForAction.call(select, ["one"]), {
      selected: ["one"],
    });

    select.getAttribute = (name) => (name === "aria-disabled" ? "true" : null);
    assert.deepEqual(selectOptionsForAction.call(select, ["one"]), {
      error: "element is disabled",
    });

    select.getAttribute = () => null;
    options[1].getAttribute = (name) =>
      name === "aria-disabled" ? "true" : null;
    assert.deepEqual(selectOptionsForAction.call(select, ["two"]), {
      selected: ["two"],
    });
  });
});

test("Page action receipts do not inject observation probes", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/before");
    fixture.navigateOnNextClick("https://example.test/after");
    fixture.calls.length = 0;

    assert.deepEqual(await page.click("#navigate"), {});
    assert.equal(await page.url(), "https://example.test/after");
    assert.equal(
      fixture.calls.some(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Runtime.evaluate" &&
          params.expression.includes("__egoBrowserActionProbes"),
      ),
      false,
    );
  });
});

test("Page pointer methods dispatch through the addressed target session", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const first = await openTestPage(task, "https://example.test/first");
    await openTestPage(task, "https://example.test/second");

    await first.dblclick("button.primary");
    await first.hover("button.primary");
    await first.dragAndDrop("#source", "#destination");

    const pointerCalls = fixture.calls.filter(
      ([kind, method]) =>
        kind === "cdp" && method === "Input.dispatchMouseEvent",
    );
    assert(pointerCalls.length >= 7);
    assert(
      pointerCalls.every((call) => call[3] === `session:${first.targetId}`),
      "all pointer events must use the addressed Page session",
    );
    assert(
      pointerCalls.every((call) => call.length === 4),
      "Page pointer input must use the runtime CDP timeout instead of a 1s action timeout",
    );
    assert.equal(
      fixture.calls.some(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Runtime.callFunctionOn" &&
          params.functionDeclaration.includes("__egoBrowserInputProbes"),
      ),
      false,
      "Page pointer input must not inject timeout probes into the site",
    );
    assert(
      pointerCalls.filter(
        ([, , params]) =>
          params.type === "mousePressed" && params.clickCount === 2,
      ).length === 1,
      "dblclick must finish with the second native press",
    );
    assert(
      pointerCalls.filter(([, , params]) => params.type === "mousePressed")
        .length >= 3,
      "dblclick must dispatch two press/release cycles before drag starts",
    );
    assert.equal(fixture.activeTarget(), first.targetId);
  });
});

test("Page mouse movement updates the ego lite agent cursor", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");

    await page.click("button.primary");
    await page.hover("button.primary");
    await page.dragAndDrop("#source", "#destination");
    await page.mouse.move(80, 100, { steps: 2 });

    const pageMoves = fixture.calls
      .filter(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Input.dispatchMouseEvent" &&
          params.type === "mouseMoved",
      )
      .map(([, , params]) => [params.x, params.y]);
    const visibleMoves = fixture.calls
      .filter(([kind]) => kind === "showAgentMousePosition")
      .map(([, x, y]) => [x, y]);

    assert.deepEqual(
      visibleMoves,
      pageMoves,
      "every successful page mouse move must update the visible agent cursor",
    );
  });
});

test("agent cursor rendering failures do not make successful page input retryable", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", {
      async showAgentMousePosition() {
        throw new Error("agent cursor overlay unavailable");
      },
    });
    const page = await openTestPage(task, "https://example.test/first");

    await page.click("button.primary");

    assert(
      fixture.calls.some(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Input.dispatchMouseEvent" &&
          params.type === "mouseReleased",
      ),
      "the website action still completes when only the visual cursor fails",
    );
  });
});

test("agent cursor animation does not delay page input completion", async () => {
  await withFixture(async (fixture) => {
    let finishAnimation;
    const animation = new Promise((resolve) => {
      finishAnimation = resolve;
    });
    const task = taskForRound(fixture, "round-a", {
      showAgentMousePosition() {
        return animation;
      },
    });
    const page = await openTestPage(task, "https://example.test/first");

    const outcome = await Promise.race([
      page.mouse.move(20, 30).then(() => "action-complete"),
      new Promise((resolve) =>
        setTimeout(() => resolve("animation-blocked"), 100),
      ),
    ]);
    finishAnimation();

    assert.equal(outcome, "action-complete");
  });
});

test("Page mouse primitives preserve button state on one target", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const first = await openTestPage(task, "https://example.test/first");
    await openTestPage(task, "https://example.test/second");

    await first.mouse.move(20, 30);
    await first.mouse.down();
    await first.mouse.move(40, 50);
    await first.mouse.up();
    await first.mouse.click(60, 70);
    await first.mouse.wheel(5, 120);

    const pointerCalls = fixture.calls.filter(
      ([kind, method]) =>
        kind === "cdp" && method === "Input.dispatchMouseEvent",
    );
    assert(pointerCalls.length >= 8);
    assert(
      pointerCalls.every((call) => call[3] === `session:${first.targetId}`),
    );
    assert(
      pointerCalls.some(
        ([, , params]) => params.type === "mouseMoved" && params.buttons === 1,
      ),
      "mouse.move must retain the pressed left button",
    );
    assert(
      pointerCalls.some(
        ([, , params]) =>
          params.type === "mouseWheel" &&
          params.deltaX === 5 &&
          params.deltaY === 120,
      ),
    );
    assert.equal(fixture.activeTarget(), first.targetId);
  });
});

test("Page mouse mirrors Playwright state, steps, and keyboard modifiers", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", { platform: "darwin" });
    const page = await openTestPage(task, "https://example.test/first");

    await page.keyboard.down("Shift");
    await page.mouse.move(30, 20, { steps: 3 });
    await page.mouse.down({ button: "right" });
    await page.mouse.move(60, 50, { steps: 2 });
    await page.mouse.wheel(5, 10);
    await page.mouse.up({ button: "right" });
    await page.mouse.click(80, 70, { clickCount: 2 });
    await page.keyboard.up("Shift");

    const pointerCalls = fixture.calls.filter(
      ([kind, method]) =>
        kind === "cdp" && method === "Input.dispatchMouseEvent",
    );
    const moves = pointerCalls.filter(
      ([, , params]) => params.type === "mouseMoved",
    );
    assert.deepEqual(
      moves.slice(0, 3).map(([, , params]) => params.x),
      [10, 20, 30],
    );
    assert(
      moves
        .slice(0, 3)
        .every(
          ([, , params], index) =>
            Math.abs(params.y - (20 * (index + 1)) / 3) < 1e-9,
        ),
    );
    assert(
      pointerCalls.every(([, , params]) => params.modifiers === 8),
      "mouse input must carry the keyboard modifier state",
    );
    assert(
      moves
        .slice(3, 5)
        .every(
          ([, , params]) => params.button === "right" && params.buttons === 2,
        ),
      "mouse moves must retain the last pressed button",
    );
    assert.deepEqual(
      pointerCalls
        .filter(
          ([, , params]) => params.type === "mousePressed" && params.x === 80,
        )
        .map(([, , params]) => params.clickCount),
      [1, 2],
      "a double click must be two native click cycles",
    );
  });
});

test("Page mouse.wheel scrolls the addressed page", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const first = await openTestPage(task, "https://example.test/first");
    await openTestPage(task, "https://example.test/second");

    const sleepCountBeforeWheel = fixture.sleepDurations.length;
    await first.mouse.wheel(0, 450);

    const scrollCalls = fixture.calls.filter(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Input.dispatchMouseEvent" &&
        params.type === "mouseWheel",
    );
    assert(
      scrollCalls.length > 1,
      "a large wheel delta should be rendered as a short motion",
    );
    assert.equal(
      scrollCalls.reduce((total, [, , params]) => total + params.deltaY, 0),
      450,
    );
    assert(
      scrollCalls.every((call) => call[3] === `session:${first.targetId}`),
    );
    assert(
      fixture.sleepDurations
        .slice(sleepCountBeforeWheel)
        .reduce((total, duration) => total + duration, 0) <= 100,
      "the visual transition must stay short",
    );
    assert.equal(fixture.activeTarget(), first.targetId);
  });
});

test("Page keyboard press and type use the addressed target session", async () => {
  await withFixture(async (fixture) => {
    // Meta+A's native selectAll editing command is only synthesized on
    // darwin (see driver/keyboard.ts); pin the platform so this assertion
    // doesn't depend on the host OS actually running the test.
    const task = taskForRound(fixture, "round-a", { platform: "darwin" });
    const first = await openTestPage(task, "https://example.test/first");
    await openTestPage(task, "https://example.test/second");

    await first.keyboard.press("Meta+A");
    await first.keyboard.type("hello 世界");

    const keyCalls = fixture.calls.filter(
      ([kind, method]) =>
        kind === "cdp" &&
        (method === "Input.dispatchKeyEvent" || method === "Input.insertText"),
    );
    assert(keyCalls.length >= 3);
    assert(keyCalls.every((call) => call[3] === `session:${first.targetId}`));
    assert(
      keyCalls.every((call) => call.length === 4),
      "Page keyboard input must use the runtime CDP timeout instead of a 1s action timeout",
    );
    assert(
      keyCalls.some(
        ([, method, params]) =>
          method === "Input.dispatchKeyEvent" &&
          params.type === "rawKeyDown" &&
          params.code === "KeyA" &&
          params.modifiers === 4 &&
          params.commands?.includes("selectAll"),
      ),
      "Meta+A must retain the native selectAll editing command",
    );
    assert.deepEqual(
      keyCalls
        .filter(([, method]) => method === "Input.insertText")
        .map(([, , params]) => params.text),
      ["世", "界"],
      "characters outside the physical US layout use insertText",
    );
    assert.equal(fixture.activeTarget(), first.targetId);
  });
});

test("Page focus and selector-scoped press resolve and focus one element", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", { platform: "darwin" });
    const page = await openTestPage(task, "https://example.test/editor");

    assert.deepEqual(await page.focus("[contenteditable]"), {});
    assert.deepEqual(
      await page.press("[contenteditable]", "ControlOrMeta+A", {
        delay: 5,
        timeout: 200,
      }),
      {},
    );

    const focusCalls = fixture.calls.filter(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Runtime.callFunctionOn" &&
        params.functionDeclaration.includes("focusElementForAction"),
    );
    assert.equal(focusCalls.length, 2);
    assert(focusCalls.every((call) => call[3] === `session:${page.targetId}`));
    const keyDown = fixture.calls.find(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Input.dispatchKeyEvent" &&
        params.type === "rawKeyDown" &&
        params.code === "KeyA",
    );
    assert.equal(keyDown[2].modifiers, 4);
  });
});

test("actions that show no label accept one and pass it nowhere", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", { platform: "darwin" });
    const label = "describe this action";

    const form = await openTestPage(task, "https://example.test/form");
    assert.deepEqual(await form.selectOption("#country", "nl", { label }), [
      "nl",
    ]);

    const input = await openTestPage(task, "https://example.test/first");
    assert.deepEqual(await input.fill("#text-input", "filled", { label }), {});

    const editor = await openTestPage(task, "https://example.test/editor");
    await editor.goto("https://example.test/editor", { label });
    assert.deepEqual(await editor.focus("[contenteditable]", { label }), {});
    // page.press hands its options on to keyboard.press, which checks them
    // a second time.
    assert.deepEqual(
      await editor.press("[contenteditable]", "ControlOrMeta+A", { label }),
      {},
    );
    await editor.keyboard.press("Enter", { label });
    await editor.keyboard.type("hi", { label });
    await editor.mouse.down({ label });
    await editor.mouse.up({ label });

    assert.equal(
      JSON.stringify(fixture.calls).includes(label),
      false,
      "an ignored label reaches neither CDP nor the native bindings",
    );
    await assert.rejects(
      editor.snapshot({ label }),
      /page\.snapshot received unknown option: label/,
      "methods that are not actions still reject it",
    );
  });
});

test("Page focus accepts a uniquely retargeted descendant", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/editor");
    fixture.configureFocusResult({ focused: true, retargeted: "descendant" });

    assert.deepEqual(await page.focus("#editor-wrapper"), {});
  });
});

test("Page focus reports ambiguous candidates once as a permanent failure", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/editor");
    fixture.configureFocusResult({
      error: "element contains multiple editable targets",
      details: {
        tagName: "TD",
        contentEditable: false,
        tabIndex: -1,
        activeTagName: "BODY",
        candidateCount: 2,
      },
    });
    fixture.calls.length = 0;

    await assert.rejects(
      () => page.focus("td"),
      (error) => {
        assert.equal(error.kind, "permanent");
        assert.match(
          error.message,
          /multiple editable targets.*td.*contenteditable=false.*tabIndex=-1.*active=body.*candidates=2/i,
        );
        return true;
      },
    );
    assert.equal(
      fixture.calls.filter(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Runtime.callFunctionOn" &&
          params.functionDeclaration.includes("focusElementForAction"),
      ).length,
      1,
      "a permanent focus failure must not consume the action timeout",
    );
  });
});

test("Page keyboard paste restores the clipboard after the native shortcut", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", { platform: "darwin" });
    const page = await openTestPage(task, "https://example.test/table");

    assert.deepEqual(await page.keyboard.paste("a\tb\nc\td"), {});

    const writeIndex = fixture.calls.findIndex(
      (call) => call[0] === "clipboard" && call[1] === "write",
    );
    const pasteIndex = fixture.calls.findIndex(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Input.dispatchKeyEvent" &&
        params.type === "rawKeyDown" &&
        params.code === "KeyV",
    );
    const restoreIndex = fixture.calls.findIndex(
      (call) => call[0] === "clipboard" && call[1] === "restore",
    );
    assert(writeIndex >= 0 && writeIndex < pasteIndex);
    assert(pasteIndex < restoreIndex);
    assert.deepEqual(fixture.calls[writeIndex], [
      "clipboard",
      "write",
      "a\tb\nc\td",
    ]);
  });
});

test("Page keyboard paste forwards plain-text and HTML clipboard representations", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", { platform: "darwin" });
    const page = await openTestPage(task, "https://example.test/table");
    const content = {
      text: "A\tB",
      html: "<table><tr><td>A</td><td>B</td></tr></table>",
    };

    assert.deepEqual(await page.keyboard.paste(content), {});
    assert.deepEqual(
      fixture.calls.find(
        (call) => call[0] === "clipboard" && call[1] === "write",
      ),
      ["clipboard", "write", content],
    );
  });
});

test("Page keyboard paste names the invalid argument type", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", { platform: "win32" });
    const page = await openTestPage(task, "https://example.test/table");

    for (const [value, received] of [
      [undefined, "undefined"],
      [null, "null"],
      [["A", "B"], "an array"],
      [42, "number"],
    ]) {
      await assert.rejects(
        () => page.keyboard.paste(value),
        new RegExp(
          `requires a string or \\{ text, html\\? \\}, received ${received}$`,
        ),
      );
    }
    assert.equal(
      fixture.calls.some((call) => call[0] === "clipboard"),
      false,
    );
  });
});

test("Page keyboard paste still restores the clipboard when input fails", async () => {
  await withFixture(async (fixture) => {
    let restored = false;
    let failNextKey = true;
    const task = taskForRound(fixture, "round-a", {
      platform: "darwin",
      async withTemporaryClipboardText(_text, action) {
        try {
          return await action();
        } finally {
          restored = true;
        }
      },
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Input.dispatchKeyEvent" && failNextKey) {
          failNextKey = false;
          throw new Error("keyboard transport failed");
        }
        return fixture.services.cdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/table");

    await assert.rejects(
      () => page.keyboard.paste("one\ttwo"),
      /keyboard transport failed/,
    );
    assert.equal(restored, true);
  });
});

test("Page keyboard type uses the main keyboard for digits and period", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");

    await page.keyboard.type("0123456789.");

    const keyDowns = fixture.calls
      .filter(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Input.dispatchKeyEvent" &&
          params.type === "keyDown",
      )
      .map(([, , params]) => params);
    assert.deepEqual(
      keyDowns.map(({ key, code, location }) => ({ key, code, location })),
      [
        ...Array.from({ length: 10 }, (_, digit) => ({
          key: String(digit),
          code: `Digit${digit}`,
          location: 0,
        })),
        { key: ".", code: "Period", location: 0 },
      ],
    );
  });
});

test("Page keyboard mirrors Playwright key state and the US layout", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", { platform: "darwin" });
    const page = await openTestPage(task, "https://example.test/first");

    await page.keyboard.down("Shift");
    await page.keyboard.down("a");
    await page.keyboard.down("a");
    await page.keyboard.up("a");
    await page.keyboard.up("Shift");
    await page.keyboard.press("Meta+V");
    await page.keyboard.press("Control++");
    await page.keyboard.insertText("世界");

    const keyEvents = fixture.calls
      .filter(
        ([kind, method]) =>
          kind === "cdp" && method === "Input.dispatchKeyEvent",
      )
      .map(([, , params]) => params);
    const aDowns = keyEvents.filter(
      (params) => params.type === "keyDown" && params.code === "KeyA",
    );
    assert.equal(aDowns[0].key, "A");
    assert.equal(aDowns[0].text, "A");
    assert.equal(aDowns[0].modifiers, 8);
    assert.equal(aDowns[0].autoRepeat, false);
    assert.equal(aDowns[1].autoRepeat, true);

    const paste = keyEvents.find(
      (params) => params.code === "KeyV" && params.type === "rawKeyDown",
    );
    assert.deepEqual(paste.commands, ["paste"]);
    const plus = keyEvents.find(
      (params) => params.key === "+" && params.type === "rawKeyDown",
    );
    assert.equal(plus.code, "Equal");
    assert.equal(plus.modifiers, 2);
    assert(
      fixture.calls.some(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Input.insertText" &&
          params.text === "世界",
      ),
    );
  });
});

test("Page keyboard maps portable editing shortcuts on macOS", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", { platform: "darwin" });
    const page = await openTestPage(task, "https://example.test/first");

    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.press("ControlOrMeta+C");
    await page.keyboard.press("ControlOrMeta+V");
    await page.keyboard.press("ControlOrMeta+Z");
    await page.keyboard.press("Meta+ArrowUp");
    await page.keyboard.press("Meta+ArrowDown");

    const keyDowns = fixture.calls
      .filter(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Input.dispatchKeyEvent" &&
          params.type === "rawKeyDown",
      )
      .map(([, , params]) => params);
    const commandFor = (code) =>
      keyDowns.find((params) => params.code === code)?.commands;

    assert.deepEqual(commandFor("KeyA"), ["selectAll"]);
    assert.deepEqual(commandFor("KeyC"), ["copy"]);
    assert.deepEqual(commandFor("KeyV"), ["paste"]);
    assert.deepEqual(commandFor("KeyZ"), ["undo"]);
    assert.deepEqual(commandFor("ArrowUp"), ["moveToBeginningOfDocument"]);
    assert.deepEqual(commandFor("ArrowDown"), ["moveToEndOfDocument"]);
    assert(
      keyDowns
        .filter((params) => params.code?.startsWith("Key"))
        .every((params) => params.modifiers === 4),
      "ControlOrMeta must resolve to Meta on macOS",
    );
  });
});

test("Page keyboard accepts case-insensitive modifier names", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", { platform: "darwin" });
    const page = await openTestPage(task, "https://example.test/first");

    await page.keyboard.press("ALT+CONTROL+META+SHIFT+A");
    await page.keyboard.press("CONTROLORMETA+A");

    const aDowns = fixture.calls
      .filter(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Input.dispatchKeyEvent" &&
          params.type === "rawKeyDown" &&
          params.code === "KeyA",
      )
      .map(([, , params]) => params);
    assert.equal(aDowns[0].modifiers, 15);
    assert.equal(aDowns[1].modifiers, 4);
    assert.deepEqual(aDowns[1].commands, ["selectAll"]);
  });
});

test("Page keyboard accepts case-insensitive named key names", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");

    await page.keyboard.press("ENTER");
    await page.keyboard.press("escape");
    await page.press("[contenteditable]", "ARROWDOWN");

    const keyDowns = fixture.calls
      .filter(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Input.dispatchKeyEvent" &&
          (params.type === "keyDown" || params.type === "rawKeyDown"),
      )
      .map(([, , params]) => params);
    assert.deepEqual(
      keyDowns.map(({ code }) => code),
      ["Enter", "Escape", "ArrowDown"],
    );
  });
});

test("Page keyboard keeps single-character key case significant", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");

    await page.keyboard.press("a");
    await page.keyboard.press("A");

    const keyDowns = fixture.calls
      .filter(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Input.dispatchKeyEvent" &&
          params.type === "keyDown" &&
          params.code === "KeyA",
      )
      .map(([, , params]) => params);
    assert.deepEqual(
      keyDowns.map(({ key, text }) => ({ key, text })),
      [
        { key: "a", text: "a" },
        { key: "A", text: "A" },
      ],
    );
  });
});

test("Page keyboard maps portable editing shortcuts on Windows", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", { platform: "win32" });
    const page = await openTestPage(task, "https://example.test/first");

    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.press("ControlOrMeta+C");
    await page.keyboard.press("ControlOrMeta+V");
    await page.keyboard.press("ControlOrMeta+Z");
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("Control+End");

    const keyDowns = fixture.calls
      .filter(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Input.dispatchKeyEvent" &&
          params.type === "rawKeyDown",
      )
      .map(([, , params]) => params);
    for (const code of ["KeyA", "KeyC", "KeyV", "KeyZ", "Home", "End"]) {
      const keyDown = keyDowns.find((params) => params.code === code);
      assert(keyDown, `${code} must be dispatched on Windows`);
      assert.equal(keyDown.modifiers, 2, `${code} must carry Control`);
      assert.deepEqual(
        keyDown.commands,
        [],
        "Windows relies on Chromium's native shortcut handling",
      );
    }
  });
});

test("Page keyboard type emits physical keys when possible and inserts unsupported text", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", { platform: "darwin" });
    const page = await openTestPage(task, "https://example.test/first");

    await page.keyboard.type("Aé", { delay: 12 });

    const inputCalls = fixture.calls.filter(
      ([kind, method]) =>
        kind === "cdp" &&
        (method === "Input.dispatchKeyEvent" || method === "Input.insertText"),
    );
    assert(
      inputCalls.some(
        ([, method, params]) =>
          method === "Input.dispatchKeyEvent" &&
          params.type === "keyDown" &&
          params.code === "KeyA" &&
          params.text === "A",
      ),
    );
    assert(
      inputCalls.some(
        ([, method, params]) =>
          method === "Input.insertText" && params.text === "é",
      ),
    );
  });
});

test("Page keyboard releases pressed modifiers when a chord fails", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", { platform: "darwin" });
    const page = await openTestPage(task, "https://example.test/first");

    await assert.rejects(
      () => page.keyboard.press("Shift+DefinitelyUnknown"),
      /Unknown key/,
    );
    await page.keyboard.type("a");

    const aDown = fixture.calls.find(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Input.dispatchKeyEvent" &&
        params.type === "keyDown" &&
        params.code === "KeyA",
    );
    assert.equal(aDown[2].key, "a");
    assert.equal(aDown[2].text, "a");
    assert.equal(aDown[2].modifiers, 0);
  });
});

test("Page keyboard suggests Playwright arrow-key names", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");

    for (const [legacy, supported] of [
      ["Left", "ArrowLeft"],
      ["Right", "ArrowRight"],
      ["Up", "ArrowUp"],
      ["Down", "ArrowDown"],
    ]) {
      await assert.rejects(
        () => page.keyboard.press(legacy),
        new RegExp(`Unknown key: "${legacy}"\\. Use "${supported}"`),
      );
    }
  });
});

test("low-level Page input skips action observers and returns no receipt", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", { platform: "darwin" });
    const page = await openTestPage(task, "https://example.test/first");
    fixture.calls.length = 0;

    assert.equal(await page.mouse.move(10, 20), undefined);
    assert.equal(await page.mouse.down(), undefined);
    assert.equal(await page.mouse.up(), undefined);
    assert.equal(await page.mouse.wheel(0, 30), undefined);
    assert.equal(await page.keyboard.down("Shift"), undefined);
    assert.equal(await page.keyboard.up("Shift"), undefined);
    assert.equal(await page.keyboard.type("a"), undefined);
    assert.equal(await page.keyboard.insertText("é"), undefined);
    assert.equal(
      fixture.calls.some(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Runtime.evaluate" &&
          params.expression.includes("__egoBrowserActionProbes"),
      ),
      false,
      "low-level input must not inject action-observation state into the page",
    );
  });
});

test("Page keyboard omits synthetic dispatch while file input stays target-scoped", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const first = await openTestPage(task, "https://example.test/first");
    await openTestPage(task, "https://example.test/second");

    assert.equal(first.keyboard.dispatch, undefined);
    await first.setInputFiles("#upload", ["/tmp/one.txt", "/tmp/two.txt"]);

    const uploadCall = fixture.calls.find(
      ([kind, method]) => kind === "cdp" && method === "DOM.setFileInputFiles",
    );
    assert.deepEqual(uploadCall[2].files, ["/tmp/one.txt", "/tmp/two.txt"]);
    assert.equal(uploadCall[3], `session:${first.targetId}`);
    assert.equal(fixture.activeTarget(), first.targetId);
  });
});

test("Page.setInputFiles resolves labels without opening a system chooser", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/upload");

    await page.setInputFiles("label[for=upload]", [
      "/tmp/one.txt",
      "/tmp/two.txt",
    ]);

    const resolveCall = fixture.calls.find(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Runtime.callFunctionOn" &&
        params.functionDeclaration.includes("resolveFileInputForUpload"),
    );
    assert(resolveCall, "the resolved element is normalized to its file input");
    const uploadCall = fixture.calls.find(
      ([kind, method]) => kind === "cdp" && method === "DOM.setFileInputFiles",
    );
    assert.deepEqual(uploadCall[2], {
      files: ["/tmp/one.txt", "/tmp/two.txt"],
      objectId: `file-input:${page.targetId}`,
    });
    assert.equal(fixture.systemFileChooserOpened(), false);

    await page.setInputFiles("#upload", []);
    const uploadCalls = fixture.calls.filter(
      ([kind, method]) => kind === "cdp" && method === "DOM.setFileInputFiles",
    );
    assert.deepEqual(uploadCalls.at(-1)[2].files, []);
  });
});

test("Page.waitForFileChooser handles a dynamically created file input", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(
      task,
      "https://example.test/dynamic-upload",
    );
    fixture.openFileChooserOnNextClick({
      backendNodeId: 91,
      mode: "selectMultiple",
    });

    const chooserPromise = page.waitForFileChooser({ timeout: 1_234 });
    await page.click("#open-upload");
    const chooser = await chooserPromise;
    assert.equal(chooser.isMultiple(), true);
    await chooser.setFiles(["/tmp/one.txt", "/tmp/two.txt"]);

    const prepared = fixture.calls.find(
      ([kind]) => kind === "prepareFileChooser",
    );
    assert.deepEqual(prepared, [
      "prepareFileChooser",
      `session:${page.targetId}`,
      { timeoutMs: 1_234, cancel: false },
    ]);
    const uploadCall = fixture.calls.find(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "DOM.setFileInputFiles" &&
        params.backendNodeId === 91,
    );
    assert.deepEqual(uploadCall[2].files, ["/tmp/one.txt", "/tmp/two.txt"]);
    assert.equal(fixture.systemFileChooserOpened(), false);
  });
});

test("separate handles of one Page share its file chooser wait", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(
      task,
      "https://example.test/dynamic-upload",
    );
    fixture.openFileChooserOnNextClick({ backendNodeId: 94 });

    const chooserPromise = task.page(page.label).waitForFileChooser();
    assert.throws(
      () => task.page(page.label).waitForFileChooser(),
      /already waiting for a file chooser/,
    );
    // A second TaskSpace handle of the same space sees the wait too.
    await taskForRound(fixture, "round-a")
      .page(page.label)
      .click("#open-upload");
    const chooser = await chooserPromise;
    await chooser.setFiles("/tmp/shared.txt");

    const prepared = fixture.calls.filter(
      ([kind]) => kind === "prepareFileChooser",
    );
    assert.equal(prepared.length, 1);
    assert.equal(prepared[0][2].cancel, false);
  });
});

test("separate handles of one Page share its download wait", async () => {
  await withFixture(async (fixture) => {
    const calls = [];
    let resolveDownload;
    const event = new Promise((resolve) => {
      resolveDownload = resolve;
    });
    let releaseReady;
    const readyGate = new Promise((resolve) => {
      releaseReady = resolve;
    });
    const artifact = {
      url: "https://example.test/report",
      suggestedFilename: "report.txt",
      finished: Promise.resolve(),
    };
    const task = taskForRound(fixture, "round-a", {
      prepareDownload() {
        return {
          async ready() {
            await readyGate;
            calls.push("ready");
          },
          event,
          async dispose() {},
        };
      },
      async cdp(method, params, sessionId, timeoutMs) {
        if (
          method === "Input.dispatchMouseEvent" &&
          params.type === "mousePressed"
        ) {
          calls.push("click");
        }
        const result = await fixture.services.cdp(
          method,
          params,
          sessionId,
          timeoutMs,
        );
        if (
          method === "Input.dispatchMouseEvent" &&
          params.type === "mouseReleased"
        ) {
          resolveDownload(artifact);
        }
        return result;
      },
    });
    const source = await openTestPage(task, "https://example.test/source");

    const downloadPromise = task
      .page(source.label)
      .waitForEvent("download", { timeout: 1_000 });
    await assert.rejects(
      async () => task.page(source.label).waitForEvent("download"),
      /already has an active download wait/,
    );
    const clicked = task.page(source.label).click("#download");
    setTimeout(releaseReady, 20);
    await clicked;
    const download = await downloadPromise;

    assert.equal(download.url(), "https://example.test/report");
    // The click waits until the download wait is armed.
    assert.equal(calls[0], "ready");
    assert(calls.includes("click"));
  });
});

test("FileChooser.setFiles returns a dialog opened by the upload", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(
      task,
      "https://example.test/dynamic-upload",
    );
    fixture.openFileChooserOnNextClick({ backendNodeId: 93 });
    fixture.openDialogOnNextFileSet();

    const chooserPromise = page.waitForFileChooser();
    await page.click("#open-upload");
    const chooser = await chooserPromise;

    assert.deepEqual(await chooser.setFiles("/tmp/project.sb3"), {
      dialog: {
        type: "confirm",
        message: "Replace the current project?",
        url: "https://example.test/upload",
      },
    });
    assert.equal(await page.acceptDialog(), true);
  });
});

test("FileChooser.setFiles uses the current Page session after reconnect", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(
      task,
      "https://example.test/dynamic-upload",
    );
    fixture.openFileChooserOnNextClick({ backendNodeId: 92 });

    const chooserPromise = page.waitForFileChooser();
    await page.click("#open-upload");
    const chooser = await chooserPromise;
    fixture.setSession(page.targetId, "fresh-upload-session");

    await chooser.setFiles("/tmp/fresh.txt");

    const uploadCall = fixture.calls.find(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "DOM.setFileInputFiles" &&
        params.backendNodeId === 92,
    );
    assert.equal(uploadCall[3], "fresh-upload-session");
  });
});

test("unhandled file choosers are cancelled before a system dialog appears", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/upload-guard");
    fixture.openFileChooserOnNextClick();

    await assert.rejects(
      () => page.click("#open-upload"),
      (error) => {
        assert.equal(error.code, "EGO_FILE_CHOOSER_OPENED");
        assert.match(error.message, /page\.setInputFiles/);
        assert.match(error.message, /page\.waitForFileChooser/);
        return true;
      },
    );

    const prepared = fixture.calls.find(
      ([kind]) => kind === "prepareFileChooser",
    );
    assert.equal(prepared[2].cancel, true);
    assert.equal(fixture.systemFileChooserOpened(), false);
  });
});

test("Page and TaskSpace CDP commands preserve their intended scope", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const first = await openTestPage(task, "https://example.test/first");
    await openTestPage(task, "https://example.test/second");

    const pageResult = await first.cdp(
      "Runtime.evaluate",
      { expression: "document.title" },
      { timeout: 1_234 },
    );
    const taskResult = await task.cdp(
      "Browser.getVersion",
      {},
      { timeout: 987 },
    );

    assert.equal(pageResult.result.value, "https://example.test/first");
    assert.equal(taskResult.product, "Ego Lite/Test");
    assert(
      fixture.calls.some(
        ([kind, method, , sessionId, timeout]) =>
          kind === "cdp" &&
          method === "Runtime.evaluate" &&
          sessionId === "session:target-1" &&
          timeout === 1_234,
      ),
      "page.cdp must use the Page session and millisecond timeout",
    );
    assert(
      fixture.calls.some(
        ([kind, method, , sessionId, timeout]) =>
          kind === "cdp" &&
          method === "Browser.getVersion" &&
          sessionId === undefined &&
          timeout === 987,
      ),
      "task.cdp must use the selected space without a Page session",
    );
  });
});

test("Page and TaskSpace CDP errors name the command and keep the browser's code and data", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");
    const data =
      "Failed to deserialize params.clip.x - BINDINGS: double value expected";
    fixture.replyWithCdpError("Page.captureScreenshot", {
      code: -32602,
      message: "Invalid parameters",
      data,
    });
    fixture.replyWithCdpError("Page.notAMethod", {
      code: -32601,
      message: "'Page.notAMethod' wasn't found",
    });
    fixture.replyWithCdpError("Browser.setWindowBounds", {
      code: -32602,
      message: "Invalid parameters",
      data: "Failed to deserialize params.windowId",
    });

    await assert.rejects(
      page.cdp("Page.captureScreenshot", { clip: { x: "a" } }),
      (error) => {
        assert.equal(
          error.message,
          `Page.captureScreenshot: Invalid parameters (${data})`,
        );
        assert.equal(error.method, "Page.captureScreenshot");
        assert.equal(error.code, -32602);
        assert.equal(error.data, data);
        assert.equal(error.sessionId, "session:target-1");
        assert.equal(error.cause.message, "Invalid parameters");
        return true;
      },
    );
    await assert.rejects(page.cdp("Page.notAMethod"), (error) => {
      assert.equal(error.message, "'Page.notAMethod' wasn't found");
      assert.equal(error.code, -32601);
      assert.equal(error.data, undefined);
      return true;
    });
    await assert.rejects(task.cdp("Browser.setWindowBounds"), {
      message:
        "Browser.setWindowBounds: Invalid parameters (Failed to deserialize params.windowId)",
      code: -32602,
    });
  });
});

test("Page and TaskSpace CDP reject a sessionId they would not honour", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");
    fixture.calls.length = 0;

    await assert.rejects(
      () =>
        page.cdp("Runtime.evaluate", { expression: "1", sessionId: "other" }),
      (error) => {
        assert(error instanceof TypeError);
        assert.match(error.message, /Page\.cdp/);
        assert.match(error.message, /Runtime\.evaluate/);
        return true;
      },
    );
    await assert.rejects(
      () => task.cdp("Browser.getVersion", { sessionId: "other" }),
      /TaskSpace\.cdp.*Browser\.getVersion/,
    );
    await assert.rejects(
      () => task.cdp("Target.getTargets", { sessionId: "other" }),
      /TaskSpace\.cdp.*Target\.getTargets/,
    );
    assert.deepEqual(
      fixture.calls.filter(([kind]) => kind === "cdp"),
      [],
      "a rejected command must never reach the browser",
    );

    await task.cdp("Target.detachFromTarget", { sessionId: "other" });
    assert(
      fixture.calls.some(
        ([kind, method, params, sessionId]) =>
          kind === "cdp" &&
          method === "Target.detachFromTarget" &&
          params.sessionId === "other" &&
          sessionId === undefined,
      ),
      "Target commands that define params.sessionId must still pass through",
    );

    await page.cdp("Page.screencastFrameAck", { sessionId: 7 });
    assert(
      fixture.calls.some(
        ([kind, method, params, sessionId]) =>
          kind === "cdp" &&
          method === "Page.screencastFrameAck" &&
          params.sessionId === 7 &&
          sessionId === "session:target-1",
      ),
      "a screencast ack must reach the Page session with its frame number",
    );
  });
});

test("Page waits and events remain isolated to the addressed target", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const first = await openTestPage(task, "https://example.test/first");
    const second = await openTestPage(task, "https://example.test/second");

    assert.equal(
      await first.waitForSelector("#ready", {
        timeout: 250,
        state: "visible",
      }),
      true,
    );
    fixture.setDocumentLifecycle({
      readyState: "interactive",
      domContentLoaded: true,
    });
    await first.waitForLoadState("domcontentloaded", { timeout: 250 });
    fixture.setDocumentLifecycle({
      readyState: "complete",
      domContentLoaded: true,
    });
    await first.waitForLoadState();
    fixture.emitPageEvent(first.targetId, "Network.requestWillBeSent", {
      requestId: "request-first",
    });
    fixture.emitPageEvent(first.targetId, "Network.loadingFinished", {
      requestId: "request-first",
    });
    await first.waitForLoadState("networkidle", {
      timeout: 500,
      idleMs: 100,
    });

    fixture.emitPageEvent(first.targetId, "Runtime.consoleAPICalled", {
      value: "first",
    });
    fixture.emitPageEvent(second.targetId, "Runtime.consoleAPICalled", {
      value: "second",
    });
    assert.deepEqual(
      (await second.events()).map((event) => event.params.value),
      ["second"],
    );
    assert.deepEqual(
      (await first.events()).map((event) => event.method),
      [
        "Network.requestWillBeSent",
        "Network.loadingFinished",
        "Runtime.consoleAPICalled",
      ],
      "network-idle must preserve the addressed Page event stream",
    );

    assert(
      fixture.calls.some(
        ([kind, method, , sessionId]) =>
          kind === "cdp" &&
          method === "Network.enable" &&
          sessionId === "session:target-1",
      ),
      "network idle must enable events on the addressed Page session",
    );
  });
});

test("Page network-idle sees an earlier request without consuming events", async () => {
  await withFixture(async (fixture) => {
    let now = 0;
    let childBusy = true;
    let childFinishedAt = 0;
    const task = taskForRound(fixture, "round-a", {
      now: () => now,
      async sleep(ms) {
        now += ms;
        if (childBusy && now >= 150) {
          childBusy = false;
          childFinishedAt = now;
        }
      },
      async ensureNetworkTracking() {},
      async pageNetworkSessions(sessionId) {
        return [sessionId, "session:oopif-child"];
      },
      networkActivity(sessionIds) {
        assert.deepEqual(sessionIds, [
          "session:target-1",
          "session:oopif-child",
        ]);
        return {
          tracking: true,
          inflight: childBusy ? 1 : 0,
          lastActivityAt: childBusy ? 0 : childFinishedAt,
        };
      },
    });
    const page = await openTestPage(task, "https://example.test/network-idle");
    fixture.emitPageEvent(page.targetId, "Runtime.consoleAPICalled", {
      value: "preserve this event",
    });

    await page.waitForLoadState("networkidle", {
      timeout: 500,
      idleMs: 100,
    });

    assert.equal(
      childBusy,
      false,
      "a request started before the wait must finish",
    );
    assert(now >= 250, "the idle window begins after the earlier request ends");
    assert.deepEqual(
      (await page.events()).map((event) => event.params.value),
      ["preserve this event"],
      "network-idle must not consume unrelated Page events",
    );
  });
});

test("Page waitForURL follows a popup from about:blank without activating it", async () => {
  await withFixture(async (fixture) => {
    let elapsedMs = 0;
    let popupTargetId;
    const expectedUrl = "https://example.test/delayed-popup";
    const task = taskForRound(fixture, "round-a", {
      now: () => elapsedMs,
      async sleep(ms) {
        elapsedMs += ms;
        if (popupTargetId && elapsedMs >= 150) {
          fixture.tabs.get(popupTargetId).url = expectedUrl;
        }
      },
    });
    const source = await openTestPage(task, "https://example.test/source");
    fixture.openPopupOnNextClick("about:blank");
    const receipt = await source.click("#open-popup");
    popupTargetId = receipt.popups[0].targetId;
    const popup = task.page(receipt.popups[0].label);
    fixture.addExternalTab("target-user", "https://example.test/user", {
      active: true,
    });
    const activationCallsBefore = fixture.calls.filter(
      ([kind, method]) => kind === "cdp" && method === "Target.activateTarget",
    ).length;

    await popup.waitForURL(expectedUrl, { timeout: 500 });
    await popup.waitForURL(/delayed-popup$/, { timeout: 1 });
    await popup.waitForURL("**/delayed-popup", { timeout: 1 });
    await popup.waitForURL(
      (url) =>
        url.hostname === "example.test" && url.pathname === "/delayed-popup",
      { timeout: 1 },
    );

    assert.equal(await popup.url(), expectedUrl);
    assert.equal(
      fixture.activeTarget(),
      "target-user",
      "waiting for a URL must not steal the active tab",
    );
    assert.equal(
      fixture.calls.filter(
        ([kind, method]) =>
          kind === "cdp" && method === "Target.activateTarget",
      ).length,
      activationCallsBefore,
    );
  });
});

test("Page.waitForEvent arms before a click and resolves the opened popup", async () => {
  await withFixture(async (fixture) => {
    resetPageNotices();
    const task = taskForRound(fixture, "round-a");
    const source = await openTestPage(task, "https://example.test/source");
    fixture.openPopupOnNextClick("https://example.test/popup");

    const popupPromise = source.waitForEvent("popup", { timeout: 1_000 });
    const receipt = await source.click("#open-popup");
    const popup = await popupPromise;

    assert.equal(popup.label, receipt.popups[0].label);
    assert.equal(await popup.url(), "https://example.test/popup");
    assert.deepEqual(consumeUnhandledPageNotices(), []);
  });
});

test("Page.waitForEvent exposes a Playwright-style download object", async () => {
  await withFixture(async (fixture) => {
    const sourcePath = join(fixture.rootDir, "download-source.txt");
    const outputPath = join(fixture.rootDir, "saved", "report.txt");
    await writeFile(sourcePath, "download body");
    let resolveDownload;
    const event = new Promise((resolve) => {
      resolveDownload = resolve;
    });
    const calls = [];
    const artifact = {
      url: "https://example.test/report",
      suggestedFilename: "report.txt",
      finished: Promise.resolve(),
      async saveAs(path) {
        calls.push(["saveAs", path]);
        await mkdir(dirname(path), { recursive: true });
        await copyFile(sourcePath, path);
      },
      async path() {
        return sourcePath;
      },
      async failure() {
        return null;
      },
      async cancel() {
        calls.push(["cancel"]);
      },
      async delete() {
        calls.push(["delete"]);
      },
    };
    const task = taskForRound(fixture, "round-a", {
      prepareDownload(targetId, options) {
        calls.push(["prepare", targetId, options]);
        return {
          async ready(sessionId) {
            calls.push(["ready", sessionId]);
          },
          event,
          async dispose(error) {
            calls.push(["dispose", error?.message]);
          },
        };
      },
      async cdp(method, params, sessionId, timeoutMs) {
        const result = await fixture.services.cdp(
          method,
          params,
          sessionId,
          timeoutMs,
        );
        if (
          method === "Input.dispatchMouseEvent" &&
          params.type === "mouseReleased"
        ) {
          resolveDownload(artifact);
        }
        return result;
      },
    });
    const source = await openTestPage(task, "https://example.test/source");

    const downloadPromise = source.waitForEvent("download", {
      timeout: 1_000,
    });
    await source.click("#download");
    const download = await downloadPromise;

    assert.equal(download.page(), source);
    assert.equal(download.url(), "https://example.test/report");
    assert.equal(download.suggestedFilename(), "report.txt");
    assert.equal(await download.path(), sourcePath);
    assert.equal(await download.failure(), null);
    await download.saveAs(outputPath);
    assert.equal(await readFile(outputPath, "utf8"), "download body");
    await download.cancel();
    await download.delete();
    assert.deepEqual(calls.slice(0, 2), [
      ["prepare", source.targetId, { timeoutMs: 1_000 }],
      ["ready", `session:${source.targetId}`],
    ]);
    assert.deepEqual(calls.slice(-3), [
      ["saveAs", outputPath],
      ["cancel"],
      ["delete"],
    ]);
  });
});

test("Page reapplies download behavior after its CDP session reconnects", async () => {
  await withFixture(async (fixture) => {
    let markFirstReady;
    const firstReady = new Promise((resolve) => {
      markFirstReady = resolve;
    });
    let resolveDownload;
    const event = new Promise((resolve) => {
      resolveDownload = resolve;
    });
    const readySessions = [];
    const artifact = {
      url: "https://example.test/report",
      suggestedFilename: "report.txt",
      finished: Promise.resolve(),
      async saveAs() {},
      async path() {
        return join(fixture.rootDir, "report.txt");
      },
      async failure() {
        return null;
      },
      async cancel() {},
      async delete() {},
    };
    const task = taskForRound(fixture, "round-a", {
      prepareDownload() {
        return {
          async ready(sessionId) {
            readySessions.push(sessionId);
            if (readySessions.length === 1) markFirstReady();
          },
          event,
          async dispose() {},
        };
      },
      async cdp(method, params, sessionId, timeoutMs) {
        const result = await fixture.services.cdp(
          method,
          params,
          sessionId,
          timeoutMs,
        );
        if (
          method === "Input.dispatchMouseEvent" &&
          params.type === "mouseReleased"
        ) {
          resolveDownload(artifact);
        }
        return result;
      },
    });
    const source = await openTestPage(task, "https://example.test/source");

    const downloadPromise = source.waitForEvent("download", {
      timeout: 1_000,
    });
    await firstReady;
    fixture.setSession(source.targetId, "session:reconnected");
    await source.click("#download");
    await downloadPromise;

    assert.deepEqual(readySessions, [
      `session:${source.targetId}`,
      "session:reconnected",
    ]);
  });
});

test("Page.waitForEvent ignores an older popup and resolves the next one", async () => {
  await withFixture(async (fixture) => {
    resetPageNotices();
    const task = taskForRound(fixture, "round-a");
    const source = await openTestPage(task, "https://example.test/source");
    fixture.openPopupOnNextClick("https://example.test/old-popup");

    const oldReceipt = await source.click("#open-old-popup");
    fixture.openPopupOnNextClick("https://example.test/next-popup");
    const popupPromise = source.waitForEvent("popup", { timeout: 1_000 });
    const nextReceipt = await source.click("#open-next-popup");
    const popup = await popupPromise;

    assert.notEqual(popup.label, oldReceipt.popups[0].label);
    assert.equal(popup.label, nextReceipt.popups[0].label);
    assert.equal(await popup.url(), "https://example.test/next-popup");
    assert.deepEqual(
      consumeUnhandledPageNotices().map((notice) => notice.targetId),
      [oldReceipt.popups[0].targetId],
    );
  });
});

test("a cancelled site plugin's popup waiter leaves later popups to the caller", async () => {
  const { runWithAbortSignal, runAmbientCleanups } =
    await import("../dist/src/plugin-hooks.js");
  await withFixture(async (fixture) => {
    resetPageNotices();
    const task = taskForRound(fixture, "round-a");
    const source = await openTestPage(task, "https://example.test/source");
    const controller = new AbortController();
    const waiting = runWithAbortSignal(controller.signal, () =>
      source.waitForEvent("popup", { timeout: 1_000 }),
    );
    controller.abort(new Error("cancelled"));
    await runAmbientCleanups(controller.signal, 3_000);
    await assert.rejects(waiting, /the site plugin was cancelled/);

    fixture.openPopupOnNextClick("https://example.test/later-popup");
    const receipt = await source.click("#open-later-popup");
    assert.deepEqual(
      consumeUnhandledPageNotices().map((notice) => notice.targetId),
      [receipt.popups[0].targetId],
      "the popup is still reported to the caller",
    );
  });
});

test("Page.waitForEvent rejects unsupported events and times out cleanly", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const source = await openTestPage(task, "https://example.test/source");

    assert.throws(
      () => source.waitForEvent("request", { timeout: 10 }),
      /only supports the popup and download events/,
    );
    await assert.rejects(
      source.waitForEvent("popup", { timeout: 5 }),
      /page\.waitForEvent\("popup"\) timed out after 5ms/,
    );
  });
});

test("Page.waitForURL immediately reports a matching popup opened by this Page", async () => {
  await withFixture(async (fixture) => {
    resetPageNotices();
    const task = taskForRound(fixture, "round-a");
    const source = await openTestPage(task, "https://example.test/source");
    fixture.openPopupOnNextClick("https://example.test/drive/home");
    await source.click("#open-popup");

    await assert.rejects(
      source.waitForURL("**/drive/home", { timeout: 15_000 }),
      (error) => {
        assert.equal(error.code, "EGO_URL_OPENED_IN_POPUP");
        assert.match(error.message, /p1 did not navigate/);
        assert.match(error.message, /popup p2 opened/);
        assert.match(error.message, /task\.page\("p2"\)/);
        assert.match(error.message, /triggering action already succeeded/i);
        assert.doesNotMatch(error.message, /timed out/);
        return true;
      },
    );
  });
});

test("Page.waitForURL still succeeds when the opener itself reaches the URL", async () => {
  await withFixture(async (fixture) => {
    resetPageNotices();
    const task = taskForRound(fixture, "round-a");
    const source = await openTestPage(task, "https://example.test/source");
    const expectedUrl = "https://example.test/drive/home";
    fixture.openPopupOnNextClick(expectedUrl);
    fixture.navigateOnNextClick(expectedUrl);
    await source.click("#open-popup");

    await source.waitForURL(/\/drive\/home/, { timeout: 500 });
  });
});

test("Page waitForURL validates its matcher and reports the last URL", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "about:blank");

    await assert.rejects(
      () => page.waitForURL("https://example.test/never", { timeout: 10 }),
      /waitForURL timed out after 10ms.*last URL was "about:blank"/,
    );
    await assert.rejects(
      () => page.waitForURL("", { timeout: 10 }),
      /non-empty string, RegExp, or function/,
    );
    await assert.rejects(
      () => page.waitForURL(42, { timeout: 10 }),
      /non-empty string, RegExp, or function/,
    );
    await assert.rejects(
      () => page.waitForURL(async () => true, { timeout: 10 }),
      /predicate must return a boolean synchronously/,
    );
    await assert.rejects(
      () => page.waitForURL((url) => url.includes("/search?"), { timeout: 10 }),
      /url\.includes is not a function.*receives a URL object; use url\.href/,
    );
    await assert.rejects(
      () => page.waitForURL("**/{ready", { timeout: 10 }),
      /Invalid URL glob.*unmatched '\{'/,
    );
    await assert.rejects(
      () => page.waitForURL(/blank/, { timeout: 0 }),
      /positive number of milliseconds/,
    );
  });
});

test("Page waitForURL retries a transient evaluation timeout", async () => {
  await withFixture(async (fixture) => {
    const expectedUrl = "https://example.test/after-timeout";
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, expectedUrl);
    fixture.timeoutNextUrlEvaluation();

    await page.waitForURL(expectedUrl, { timeout: 2_000 });
    assert.equal(await page.url(), expectedUrl);
  });
});

test("Page waitForSelector supports Playwright-style element states", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");

    fixture.setElementState({ present: true, visible: false });
    assert.equal(
      await page.waitForSelector("#ready", { state: "attached" }),
      true,
    );
    assert.equal(
      await page.waitForSelector("#ready", { state: "hidden" }),
      true,
    );

    fixture.setElementState({ present: false });
    assert.equal(
      await page.waitForSelector("#ready", { state: "detached" }),
      true,
    );
    assert.equal(
      await page.waitForSelector("#ready", { state: "hidden" }),
      true,
    );

    fixture.setElementState({ present: true, visible: true });
    assert.equal(
      await page.waitForSelector("#ready", { state: "visible" }),
      true,
    );
  });
});

test("Page wait methods reject invalid states and millisecond timeouts", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");

    fixture.setDocumentLifecycle({
      readyState: "interactive",
      domContentLoaded: false,
    });
    await assert.rejects(
      () => page.waitForLoadState("domcontentloaded", { timeout: 1 }),
      /waitForLoadState\(domcontentloaded\) timed out/,
    );
    fixture.setDocumentLifecycle({
      readyState: "interactive",
      domContentLoaded: true,
    });
    await page.waitForLoadState("domcontentloaded", { timeout: 1 });

    fixture.timeoutNextLifecycleEvaluation();
    await assert.rejects(
      () => page.waitForLoadState("load", { timeout: 10 }),
      /waitForLoadState\(load\) timed out after 10ms/,
    );

    await assert.rejects(
      () => page.waitForLoadState("commit"),
      /supports only "domcontentloaded", "load", and "networkidle"/,
    );

    // The state may also arrive inside the options object.
    await page.waitForLoadState({ state: "domcontentloaded", timeout: 1 });
    fixture.setDocumentLifecycle({
      readyState: "complete",
      domContentLoaded: true,
    });
    await page.waitForLoadState({ timeout: 10 });
    fixture.setDocumentLifecycle({
      readyState: "interactive",
      domContentLoaded: true,
    });
    await assert.rejects(
      () => page.waitForLoadState({ state: "load", timeout: 1 }),
      /waitForLoadState\(load\) timed out after 1ms/,
    );
    await assert.rejects(
      () => page.waitForLoadState({ state: "complete" }),
      /supports only "domcontentloaded", "load", and "networkidle"/,
    );
    await assert.rejects(
      () => page.waitForLoadState({ state: "load", waitUntil: "load" }),
      /received unknown option: waitUntil/,
    );
    await assert.rejects(
      () => page.waitForSelector("#ready", { timeout: 0 }),
      /positive number of milliseconds/,
    );
    await assert.rejects(
      () => page.waitForSelector("#ready", { state: "stable" }),
      /state must be one of/,
    );
    await assert.rejects(
      () => task.cdp("Page.navigate"),
      /only supports Target\. and Browser\. commands/,
    );
  });
});

test("Page actions resolve snapshot refs inside the addressed page", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const first = await openTestPage(task, "https://example.test/first");
    const second = await openTestPage(task, "https://example.test/second");

    await first.snapshot();
    await second.snapshot();
    await first.click("@21");
    await second.fill("@21", "page-scoped");

    const firstResolveCall = fixture.calls.find(
      ([kind, method, params, sessionId]) =>
        kind === "cdp" &&
        method === "DOM.resolveNode" &&
        params.backendNodeId === 21 &&
        sessionId === "session:target-1",
    );
    const secondResolveCall = fixture.calls.find(
      ([kind, method, params, sessionId]) =>
        kind === "cdp" &&
        method === "DOM.resolveNode" &&
        params.backendNodeId === 21 &&
        sessionId === "session:target-2",
    );
    assert(
      firstResolveCall,
      "click must resolve through the first Page session",
    );
    assert(
      secondResolveCall,
      "fill must resolve through the second Page session",
    );
    assert.equal(fixture.activeTarget(), second.targetId);
  });
});

test("consecutive clicks preserve sibling refs from one snapshot", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", {
      async snapshot() {
        return {
          content:
            'button "First" [ref=19]\nbutton "Second" [ref=22]\nbutton "Third" [ref=23]',
          refs: [19, 22, 23].map((refId) => ({
            refId,
            backendNodeId: refId + 100,
            role: "button",
          })),
        };
      },
    });
    const page = await openTestPage(task, "https://example.test/buttons");
    await page.snapshot();

    await page.click("@19");
    await page.click("@22");
    await page.click("@23");

    assert.deepEqual(
      fixture.calls
        .filter(([, method]) => method === "DOM.resolveNode")
        .map(([, , params]) => params.backendNodeId),
      [119, 122, 123],
    );
  });
});

test("fill and press reuse a published ref in a new round", async () => {
  await withFixture(async (fixture) => {
    const page = await openTestPage(
      taskForRound(fixture, "round-a"),
      "https://example.test/input",
    );
    await page.snapshot();
    await fixture.services.sleep(4_000);
    const restored = taskForRound(fixture, "round-b", {
      pageRefs: new PageRefRegistry(),
    }).page(page.label);

    await restored.fill("@21", "M2");
    await restored.press("@21", "Enter");

    assert(
      fixture.calls.some(
        ([, method, params]) =>
          method === "Input.dispatchKeyEvent" && params.key === "Enter",
      ),
    );
    assert.equal(
      fixture.calls.filter(([kind]) => kind === "snapshot").length,
      1,
      "reusing the same node must not trigger a new snapshot",
    );
  });
});

test("raw keyboard input preserves unchanged refs into the next round", async () => {
  await withFixture(async (fixture) => {
    const page = await openTestPage(
      taskForRound(fixture, "round-a"),
      "https://example.test/input",
    );
    await page.snapshot();
    await page.keyboard.press("Tab");
    const restored = taskForRound(fixture, "round-b", {
      pageRefs: new PageRefRegistry(),
    }).page(page.label);

    await restored.click("@21");
    assert.equal(
      fixture.calls.find(([, method]) => method === "DOM.resolveNode")[2]
        .backendNodeId,
      21,
    );
  });
});

test("a new round restores the published ref without renumbering from a fresh snapshot", async () => {
  await withFixture(async (fixture) => {
    fixture.services.snapshot = async () => {
      fixture.calls.push(["snapshot", fixture.activeTarget()]);
      return {
        content: 'button "Second" [ref=1]',
        refs: [{ refId: 1, backendNodeId: 42, role: "button", name: "Second" }],
      };
    };
    const firstRound = taskForRound(fixture, "round-a");
    const created = await openTestPage(
      firstRound,
      "https://example.test/first",
    );
    await created.snapshot();
    const snapshotsBefore = fixture.calls.filter(
      ([kind]) => kind === "snapshot",
    ).length;

    fixture.services.snapshot = async () => {
      fixture.calls.push(["snapshot", created.targetId]);
      return {
        content: 'button "First" [ref=1]',
        refs: [{ refId: 1, backendNodeId: 21, role: "button", name: "First" }],
      };
    };
    const secondRound = taskForRound(fixture, "round-b", {
      pageRefs: new PageRefRegistry(),
    });
    await secondRound.page(created.label).click("@1");

    assert.equal(
      fixture.calls.filter(([kind]) => kind === "snapshot").length,
      snapshotsBefore,
      "the saved mapping must survive a new round without reconstructing native ids",
    );
    const resolved = fixture.calls.filter(
      ([, method]) => method === "DOM.resolveNode",
    );
    assert.equal(resolved.at(-1)[2].backendNodeId, 42);
  });
});

test("an unknown Page ref fails without guessing a mapping from a new snapshot", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");

    await assert.rejects(() => page.click("@99"), /Unknown ref: 99/);
    assert.deepEqual(
      fixture.calls.filter(([kind]) => kind === "snapshot"),
      [],
    );
  });
});

test("raw CDP ref invalidation survives a new Agent round", async () => {
  await withFixture(async (fixture) => {
    const page = await openTestPage(
      taskForRound(fixture, "round-a"),
      "https://example.test/first",
    );
    await page.snapshot();
    await page.cdp("Page.getFrameTree");
    const restored = taskForRound(fixture, "round-b", {
      pageRefs: new PageRefRegistry(),
    }).page(page.label);

    await assert.rejects(() => restored.click("@21"), /Stale ref: @21/);
    assert.equal(
      fixture.calls.filter(([, method]) => method === "DOM.resolveNode").length,
      0,
    );
  });
});

for (const persistentFailure of [false, true]) {
  test(`cross-round refs survive an iframe document read failure${persistentFailure ? " after the action times out" : " during the first action"}`, async () => {
    await withFixture(async (fixture) => {
      let frameSession = "session:oopif";
      let failFrameRead = false;
      const baseCdp = fixture.services.cdp;
      const overrides = {
        async cdp(method, params, sessionId) {
          if (method === "Page.getFrameTree") {
            if (sessionId === "session:target-1") {
              return {
                frameTree: {
                  frame: { id: "main-frame", loaderId: "main-document" },
                },
              };
            }
            if (failFrameRead) {
              failFrameRead = persistentFailure;
              frameSession = "session:oopif-reconnected";
              throw Object.assign(
                new Error("Session with given id not found"),
                {
                  sessionId,
                },
              );
            }
            return {
              frameTree: {
                frame: { id: "child-frame", loaderId: "same-document" },
              },
            };
          }
          return baseCdp(method, params, sessionId);
        },
        async snapshot() {
          return {
            content: 'textbox "Cell address" [ref=19]',
            refs: [{ refId: 19, backendNodeId: 42, frameId: "child-frame" }],
          };
        },
        async ensureFrameSessions() {
          return new Map([["child-frame", frameSession]]);
        },
      };
      const page = await openTestPage(
        taskForRound(fixture, "round-a", overrides),
        "https://example.test/iframe",
      );
      await page.snapshot();
      failFrameRead = true;
      let restored = taskForRound(fixture, "round-b", {
        ...overrides,
        pageRefs: new PageRefRegistry(),
      }).page(page.label);

      if (persistentFailure) {
        await assert.rejects(
          () => restored.press("@19", "Enter", { timeout: 100 }),
          /timed out.*Session with given id not found/,
        );
        failFrameRead = false;
        restored = taskForRound(fixture, "round-c", {
          ...overrides,
          pageRefs: new PageRefRegistry(),
        }).page(page.label);
      }
      await restored.press("@19", "Enter");

      assert.equal(
        fixture.calls.filter(
          ([, method, params]) =>
            method === "Input.dispatchKeyEvent" &&
            params.type === "keyUp" &&
            params.key === "Enter",
        ).length,
        1,
        "document verification must recover before dispatching input once",
      );
      assert(
        fixture.calls.some(
          ([, method, params, sessionId]) =>
            method === "DOM.resolveNode" &&
            params.backendNodeId === 42 &&
            sessionId === "session:oopif-reconnected",
        ),
      );
    });
  });
}

for (const mode of ["page", "same-process iframe", "OOPIF"]) {
  const frameId = mode === "page" ? undefined : "child-frame";
  test(`saved refs reject a changed ${mode} document even when backend ids repeat`, async () => {
    await withFixture(async (fixture) => {
      let loaderId = "old-document";
      const baseCdp = fixture.services.cdp;
      const overrides = {
        async cdp(method, params, sessionId) {
          if (method === "Page.getFrameTree")
            return {
              frameTree:
                sessionId === "session:oopif"
                  ? { frame: { id: "child-frame", loaderId } }
                  : {
                      frame: {
                        id: "main-frame",
                        loaderId: frameId ? "main-document" : loaderId,
                      },
                      childFrames:
                        mode === "OOPIF"
                          ? []
                          : [{ frame: { id: "child-frame", loaderId } }],
                    },
            };
          return baseCdp(method, params, sessionId);
        },
        async snapshot() {
          return {
            content: 'button "Save" [ref=1]',
            refs: [
              {
                refId: 1,
                backendNodeId: 42,
                frameId,
                role: "button",
                name: "Save",
              },
            ],
          };
        },
        async ensureFrameSessions() {
          return new Map([
            [
              "child-frame",
              mode === "OOPIF" ? "session:oopif" : "session:target-1",
            ],
          ]);
        },
      };
      const first = taskForRound(fixture, "round-a", overrides);
      const page = await openTestPage(first, "https://example.test/first");
      await page.snapshot();
      loaderId = "new-document";
      const restored = taskForRound(fixture, "round-b", {
        ...overrides,
        pageRefs: new PageRefRegistry(),
      }).page(page.label);

      await assert.rejects(
        () => restored.snapshot({ scope: "subtree", root: "@1" }),
        /Stale ref: @1/,
      );
      assert.equal(
        fixture.calls.filter(([, method]) => method === "DOM.resolveNode")
          .length,
        0,
      );
      const fresh = await restored.snapshot();
      assert.doesNotMatch(
        fresh,
        /\[ref=1\]/,
        "a new document cannot inherit an old public ref",
      );
    });
  });
}

test("a navigation during snapshot capture is retried against the new document", async () => {
  await withFixture(async (fixture) => {
    let loaderId = "before";
    let captures = 0;
    const baseCdp = fixture.services.cdp;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId) {
        if (method === "Page.getFrameTree")
          return { frameTree: { frame: { id: "main", loaderId } } };
        return baseCdp(method, params, sessionId);
      },
      async snapshot() {
        captures += 1;
        // The commit lands while the first capture is in flight; the retry
        // sees the stable new document.
        loaderId = "after";
        return {
          content:
            captures === 1
              ? 'button "Old document" [ref=1]'
              : 'button "Save" [ref=1]',
          refs: [{ refId: 1, backendNodeId: 40 + captures }],
        };
      },
    });
    const page = await openTestPage(task, "https://example.test/first");
    const content = await page.snapshot();
    assert.equal(
      captures,
      2,
      "the mixed capture is discarded and retried once",
    );
    assert.match(content, /Save.*\[ref=1\]/);
    assert.doesNotMatch(content, /Old document/);
    assert.equal(
      fixture.services.pageRefs.forTarget(page.targetId).get("1")
        ?.backendNodeId,
      42,
      "only the stable capture publishes refs",
    );
  });
});

test("a large full-page snapshot does not keep the page ledger large after navigating away", async () => {
  await withFixture(async (fixture) => {
    let loaderId = "big";
    const refCount = () => (loaderId === "big" ? 9000 : 80);
    const baseCdp = fixture.services.cdp;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId) {
        if (method === "Page.getFrameTree")
          return { frameTree: { frame: { id: "main", loaderId } } };
        return baseCdp(method, params, sessionId);
      },
      async snapshot() {
        const refs = Array.from({ length: refCount() }, (_, index) => ({
          refId: index + 1,
          backendNodeId: index + 1,
          frameId: "main",
        }));
        return {
          content: refs.map((ref) => `button [ref=${ref.refId}]`).join("\n"),
          refs,
        };
      },
    });
    const page = await openTestPage(task, "https://example.test/big");
    await page.snapshot({ scope: "full_page" });
    loaderId = "small";
    await page.snapshot();

    const stored = await new PageLedgerStore({
      rootDir: fixture.rootDir,
    }).getPage(7, page.label);
    assert.equal(stored.refs.refs.filter((ref) => ref.active).length, 80);
    assert.ok(
      stored.refs.refs.length <= 80 + 500,
      `the persisted ledger keeps ${stored.refs.refs.length} refs`,
    );
    await assert.rejects(() => page.click("@9000"), /Stale ref: @9000/);
  });
});

test("a subtree snapshot whose root document commits away is stale, not retried with the old root", async () => {
  await withFixture(async (fixture) => {
    let loaderId = "before";
    const requestedRoots = [];
    const baseCdp = fixture.services.cdp;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId) {
        if (method === "Page.getFrameTree")
          return { frameTree: { frame: { id: "main", loaderId } } };
        return baseCdp(method, params, sessionId);
      },
      async snapshot(options) {
        if (options.scope !== "subtree") {
          return {
            content: 'button "First" [ref=21]',
            refs: [{ refId: 21, backendNodeId: 21 }],
          };
        }
        requestedRoots.push(options.root);
        // The navigation commits while the subtree capture is in flight.
        loaderId = "after";
        return {
          content: 'button "First" [ref=21]',
          refs: [{ refId: 21, backendNodeId: 21 }],
        };
      },
    });
    const page = await openTestPage(task, "https://example.test/first");
    await page.snapshot({ scope: "full_page" });

    await assert.rejects(
      () => page.snapshot({ scope: "subtree", root: "@21" }),
      (error) => {
        assert.match(error.message, /Stale ref: @21; take a new snapshot/);
        assert.equal(error.kind, "permanent");
        return true;
      },
    );
    assert.deepEqual(
      requestedRoots,
      [21],
      "the old document's root is not reused for a retry",
    );
    assert.equal(
      fixture.services.pageRefs.isInvalidated(page.targetId, "21"),
      true,
    );
  });
});

test("a subtree root pruned with its superseded document is stale, not retried", async () => {
  await withFixture(async (fixture) => {
    let loaderId = "before";
    const requestedRoots = [];
    const baseCdp = fixture.services.cdp;
    const bigRefs = () =>
      Array.from({ length: 900 }, (_, index) => ({
        refId: index + 1,
        backendNodeId: index + 1,
        frameId: "main",
      }));
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId) {
        if (method === "Page.getFrameTree")
          return { frameTree: { frame: { id: "main", loaderId } } };
        return baseCdp(method, params, sessionId);
      },
      async snapshot(options) {
        const refs = bigRefs();
        if (options.scope === "subtree") {
          requestedRoots.push(options.root);
          // The navigation commits while the subtree capture is in flight.
          loaderId = "after";
        }
        return {
          content: refs.map((ref) => `button [ref=${ref.refId}]`).join("\n"),
          refs,
        };
      },
    });
    const page = await openTestPage(task, "https://example.test/big");
    await page.snapshot({ scope: "full_page" });

    await assert.rejects(
      () => page.snapshot({ scope: "subtree", root: "@1" }),
      (error) => {
        assert.match(error.message, /Stale ref: @1; take a new snapshot/);
        assert.equal(error.kind, "permanent");
        return true;
      },
    );
    assert.deepEqual(
      requestedRoots,
      [1],
      "the pruned root's old backend id is not reused for a retry",
    );
    assert.equal(
      fixture.services.pageRefs.isInvalidated(page.targetId, "1"),
      false,
      "the root ref was pruned rather than kept as a tombstone",
    );
  });
});

test("a page that keeps navigating during snapshot captures fails after bounded retries", async () => {
  await withFixture(async (fixture) => {
    let loaderId = 0;
    let captures = 0;
    const baseCdp = fixture.services.cdp;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId) {
        if (method === "Page.getFrameTree")
          return {
            frameTree: { frame: { id: "main", loaderId: `load-${loaderId}` } },
          };
        return baseCdp(method, params, sessionId);
      },
      async snapshot() {
        captures += 1;
        loaderId += 1;
        return {
          content: 'button "Save" [ref=1]',
          refs: [{ refId: 1, backendNodeId: 42 }],
        };
      },
    });
    const page = await openTestPage(task, "https://example.test/first");
    await assert.rejects(
      () => page.snapshot(),
      (error) => {
        assert.match(error.message, /Page changed during snapshot/);
        assert.equal(error.kind, "transient");
        return true;
      },
    );
    assert.equal(captures, 3, "one capture plus two retries");
    assert.equal(
      fixture.services.pageRefs.forTarget(page.targetId).get("1"),
      undefined,
      "a mixed capture never publishes refs",
    );
  });
});

test("Page click uses the wheel motion engine to bring an element into view", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");
    fixture.scrollNextClickPoint();

    await page.click("#offscreen");

    const pointCalls = fixture.calls.filter(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Runtime.callFunctionOn" &&
        params.functionDeclaration.includes("getBoundingClientRect"),
    );
    assert(
      pointCalls.length >= 2,
      "the element position is rechecked after scrolling",
    );
    assert.doesNotMatch(pointCalls[0][2].functionDeclaration, /scrollIntoView/);
    const stabilityCall = pointCalls.find(([, , params]) =>
      params.functionDeclaration.includes("setTimeout(finish, 100)"),
    );
    assert(stabilityCall, "the final point check samples element stability");
    assert.match(
      stabilityCall[2].functionDeclaration,
      /setTimeout\(finish, 100\)/,
      "stability sampling must not wait indefinitely for background animation frames",
    );
    assert.doesNotMatch(
      stabilityCall[2].functionDeclaration,
      /firstRect|element is not stable/,
      "click safety follows the recomputed hit point instead of requiring a static rectangle",
    );
    const wheelCalls = fixture.calls.filter(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Input.dispatchMouseEvent" &&
        params.type === "mouseWheel",
    );
    assert(wheelCalls.length > 1);
    assert.equal(
      wheelCalls.reduce((total, [, , params]) => total + params.deltaY, 0),
      600,
    );
    const wheelEnd = fixture.calls.lastIndexOf(wheelCalls.at(-1));
    const press = fixture.calls.findIndex(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Input.dispatchMouseEvent" &&
        params.type === "mousePressed",
    );
    assert(
      wheelEnd < press,
      "scrolling must finish before the click is dispatched",
    );
  });
});

test("Page fill uses the wheel motion engine to bring an element into view", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");
    fixture.scrollNextClickPoint();

    await page.fill("#offscreen-field", "filled");

    const pointCalls = fixture.calls.filter(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Runtime.callFunctionOn" &&
        params.functionDeclaration.includes("getBoundingClientRect"),
    );
    assert(
      pointCalls.length >= 2,
      "the field position is rechecked after scrolling",
    );
    assert.doesNotMatch(pointCalls[0][2].functionDeclaration, /scrollIntoView/);
    assert.doesNotMatch(
      pointCalls[0][2].functionDeclaration,
      /requestAnimationFrame|element is not stable/,
      "fill scrolling must not block keyboard input on element motion",
    );
    const wheelCalls = fixture.calls.filter(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Input.dispatchMouseEvent" &&
        params.type === "mouseWheel",
    );
    assert(wheelCalls.length > 1);
    assert.equal(
      wheelCalls.reduce((total, [, , params]) => total + params.deltaY, 0),
      600,
    );
    const insertText = fixture.calls.findIndex(
      ([kind, method]) => kind === "cdp" && method === "Input.insertText",
    );
    const wheelEnd = fixture.calls.lastIndexOf(wheelCalls.at(-1));
    assert(
      wheelEnd < insertText,
      "scrolling must finish before text input is dispatched",
    );
  });
});

test("Page fill falls back to a programmatic scroll when wheel input does not move the target", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/map");
    fixture.trapClickPoints();

    await page.fill("#below-the-map", "hello");

    const wheelCalls = fixture.calls.filter(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Input.dispatchMouseEvent" &&
        params.type === "mouseWheel",
    );
    assert(wheelCalls.length > 1, "wheel input is still tried first");
    assert(
      wheelCalls.length <= 12,
      `one ineffective motion must not be repeated: ${wheelCalls.length} wheel events`,
    );
    const fallbackIndex = fixture.calls.findIndex(
      ([kind, method, params, session]) =>
        kind === "cdp" &&
        method === "DOM.scrollIntoViewIfNeeded" &&
        params.objectId === `element:${page.targetId}` &&
        session === `session:${page.targetId}`,
    );
    assert(
      fallbackIndex > 0,
      "a stalled motion falls back to DOM.scrollIntoViewIfNeeded",
    );
    assert(
      fallbackIndex > fixture.calls.lastIndexOf(wheelCalls.at(-1)),
      "the fallback runs after the wheel motion proved ineffective",
    );
    assert(
      fixture.calls.findIndex(
        ([kind, method]) => kind === "cdp" && method === "Input.insertText",
      ) > fallbackIndex,
      "text input waits for the fallback scroll",
    );
  });
});

test("Page click gives up when neither wheel input nor the fallback scroll moves the target", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/map");
    fixture.trapClickPoints();
    const task2 = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        const result = await fixture.services.cdp(
          method,
          params,
          sessionId,
          timeoutMs,
        );
        // The programmatic scroll is accepted but changes nothing either.
        if (method === "DOM.scrollIntoViewIfNeeded") fixture.trapClickPoints();
        return result;
      },
    });
    const stuck = task2.page(page.label);

    await assert.rejects(
      () => stuck.click("#below-the-map", { timeout: 1_000 }),
      /page\.click timed out after \d+ms: page\.click failed: element is not visible in the viewport/,
    );
    // A motion is a run of consecutive wheel events.
    let wheelMotions = 0;
    let inMotion = false;
    for (const [kind, method, params] of fixture.calls) {
      const wheel =
        kind === "cdp" &&
        method === "Input.dispatchMouseEvent" &&
        params.type === "mouseWheel";
      if (wheel && !inMotion) wheelMotions += 1;
      inMotion = wheel;
    }
    const fallbacks = fixture.calls.filter(
      ([kind, method]) =>
        kind === "cdp" && method === "DOM.scrollIntoViewIfNeeded",
    ).length;
    assert(fallbacks >= 1, "the fallback scroll was attempted");
    assert(
      wheelMotions <= fallbacks * 2,
      `each retry tries at most one wheel motion before and after the fallback: ${wheelMotions} motions, ${fallbacks} fallbacks`,
    );
  });
});

test("Page fill falls back to a programmatic scroll when the page acknowledges wheel input slowly", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/map");
    fixture.trapClickPoints();
    // A throttled Task Space renderer acknowledges each wheel event only on
    // its next frame, about once a second.
    fixture.setWheelDispatchDuration(1_000);
    const startedAt = fixture.services.now();

    await page.fill("#below-the-map", "hello", { timeout: 3_000 });

    const elapsed = fixture.services.now() - startedAt;
    assert(elapsed < 3_000, `fill finished within its budget: ${elapsed}ms`);
    const wheelCalls = fixture.calls.filter(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Input.dispatchMouseEvent" &&
        params.type === "mouseWheel",
    );
    assert.equal(
      wheelCalls.length,
      1,
      "the motion stops after the first slow wheel event",
    );
    const fallbacks = fixture.calls.filter(
      ([kind, method]) =>
        kind === "cdp" && method === "DOM.scrollIntoViewIfNeeded",
    );
    assert.equal(fallbacks.length, 1, "the fallback scroll runs once");
  });
});

test("Page fill stops auto-scrolling at the action deadline and reports the real duration", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/map");
    fixture.trapClickPoints();
    // A map that zooms on every wheel event keeps the renderer busy, so each
    // dispatched wheel event takes about two seconds to be acknowledged.
    fixture.setWheelDispatchDuration(2_000);
    // The programmatic scroll is accepted but changes nothing either, so the
    // action can only end at its deadline.
    const stuck = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        const result = await fixture.services.cdp(
          method,
          params,
          sessionId,
          timeoutMs,
        );
        if (method === "DOM.scrollIntoViewIfNeeded") fixture.trapClickPoints();
        return result;
      },
    }).page(page.label);
    const startedAt = fixture.services.now();

    await assert.rejects(
      () => stuck.fill("#below-the-map", "hello", { timeout: 3_000 }),
      (error) => {
        const elapsed = fixture.services.now() - startedAt;
        const reported = Number(
          /page\.fill timed out after (\d+)ms: /.exec(error.message)?.[1],
        );
        assert(
          reported > 3_000 && reported <= elapsed,
          `the timeout message reports the real duration, not the configured 3000ms: ${error.message} (elapsed ${elapsed}ms)`,
        );
        assert(
          elapsed < 6_000,
          `the action overran its 3000ms budget by ${elapsed - 3_000}ms`,
        );
        return true;
      },
    );
    const wheelCalls = fixture.calls.filter(
      ([kind, method, params]) =>
        kind === "cdp" &&
        method === "Input.dispatchMouseEvent" &&
        params.type === "mouseWheel",
    );
    assert(
      wheelCalls.length <= 3,
      `the motion stops at the deadline instead of finishing: ${wheelCalls.length} wheel events`,
    );
  });
});

test("Page click retries a transient visibility change before dispatching input", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");
    fixture.rejectNextClickPoint();

    assert.deepEqual(await page.click("#temporarily-hidden"), {});
    assert.equal(
      fixture.calls.filter(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Runtime.callFunctionOn" &&
          params.functionDeclaration.includes("setTimeout(finish, 100)"),
      ).length,
      2,
    );
    assert(
      fixture.calls.some(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Input.dispatchMouseEvent" &&
          params.type === "mouseReleased",
      ),
    );
  });
});

test("Page click retries when an iframe disappears during session discovery", async () => {
  await withFixture(async (fixture) => {
    let discoveries = 0;
    const discoveryTimeouts = [];
    const task = taskForRound(fixture, "round-a", {
      async ensureFrameSessions(_targetId, timeoutMs) {
        discoveries += 1;
        discoveryTimeouts.push(timeoutMs);
        if (discoveries === 1) {
          throw new Error("Frame with the given frameId is not found.");
        }
        return new Map();
      },
    });
    const page = await openTestPage(task, "https://example.test/first");

    assert.deepEqual(await page.click("#ready", { timeout: 1_000 }), {});
    assert.equal(discoveries, 2);
    // The retry runs 50ms later on the remaining budget.
    assert.deepEqual(discoveryTimeouts, [1_000, 950]);
  });
});

test("Page click does not re-dispatch a gesture after its session was lost", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");
    fixture.loseSessionOnNextMouseRelease();

    await assert.rejects(
      () => page.click("#submit", { timeout: 1_000 }),
      /Session with given id not found/,
    );
    assert.equal(
      fixture.calls.filter(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Input.dispatchMouseEvent" &&
          params.type === "mousePressed",
      ).length,
      1,
      "a gesture that already reached the page must not be dispatched again",
    );
  });
});

test("Page click reports the action timeout instead of a tail discovery timeout", async () => {
  await withFixture(async (fixture) => {
    const discoveryTimeouts = [];
    const task = taskForRound(fixture, "round-a", {
      async ensureFrameSessions(_targetId, timeoutMs) {
        discoveryTimeouts.push(timeoutMs);
        if (timeoutMs < 250) {
          // A discovery timeout consumes its whole budget before failing.
          await fixture.services.sleep(timeoutMs);
          const error = new Error("CDP request timed out: Target.getTargets");
          error.code = "EGO_CDP_REQUEST_TIMEOUT";
          throw error;
        }
        return new Map();
      },
    });
    const page = await openTestPage(task, "https://example.test/first");
    fixture.rejectClickPoints(100);

    await assert.rejects(
      () => page.click("#changing", { timeout: 1_000 }),
      /page\.click timed out after 1000ms.*not visible/i,
    );
    assert(
      discoveryTimeouts.every((timeoutMs) => timeoutMs <= 1_000),
      `frame discovery must never exceed the action timeout: ${discoveryTimeouts}`,
    );
  });
});

test("Page click retries when an iframe disappears while the element is resolved", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");
    fixture.loseFrameOnNextResolution({
      message: "Frame with the given frameId is not found.",
    });

    assert.deepEqual(await page.click("#ready", { timeout: 1_000 }), {});
    assert.equal(
      fixture.calls.filter(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Input.dispatchMouseEvent" &&
          params.type === "mousePressed",
      ).length,
      1,
    );
  });
});

test("Page click retries when an iframe session is lost while the element is resolved", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");
    fixture.loseFrameOnNextResolution({
      message: "Session with given id not found",
      sessionId: "session:frame-gone",
    });

    assert.deepEqual(await page.click("#ready", { timeout: 1_000 }), {});
  });
});

test("Page click fails fast when its own session is lost while the element is resolved", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");
    fixture.loseFrameOnNextResolution({
      message: "Session with given id not found",
      sessionId: "session:target-1",
    });

    await assert.rejects(
      () => page.click("#ready", { timeout: 1_000 }),
      /Session with given id not found/,
    );
    assert.equal(
      fixture.calls.some(
        ([kind, method]) =>
          kind === "cdp" && method === "Input.dispatchMouseEvent",
      ),
      false,
    );
  });
});

test("Page click reports the last transient state after its timeout", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");
    fixture.rejectClickPoints(100);

    await assert.rejects(
      () => page.click("#changing", { timeout: 1_000 }),
      /page\.click timed out after 1000ms.*not visible/i,
    );
    // The blocked target is re-examined every 50ms until the 1000ms deadline.
    assert.equal(
      fixture.calls.filter(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Runtime.callFunctionOn" &&
          params.functionDeclaration.includes("getBoundingClientRect"),
      ).length,
      21,
    );
    assert.equal(
      fixture.calls.some(
        ([kind, method]) =>
          kind === "cdp" && method === "Input.dispatchMouseEvent",
      ),
      false,
    );
  });
});

test("Page click waits for a temporary pointer interceptor", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");
    fixture.interceptNextClickPoint();

    assert.deepEqual(await page.click("#covered", { timeout: 100 }), {});
    assert(
      fixture.calls.some(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Input.dispatchMouseEvent" &&
          params.type === "mouseReleased",
      ),
      "input is dispatched after the overlay disappears",
    );
  });
});

test("Page click times out while a pointer interceptor remains", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");
    fixture.interceptClickPoints(100);

    await assert.rejects(
      () => page.click("#covered", { timeout: 100 }),
      /page\.click timed out after 100ms.*overlay.*intercepts pointer events/i,
    );
    assert.equal(
      fixture.calls.some(
        ([kind, method]) =>
          kind === "cdp" && method === "Input.dispatchMouseEvent",
      ),
      false,
      "an intercepted high-level click must not dispatch any mouse input",
    );
  });
});

test("Page click force bypasses only the pointer interception check", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/first");
    fixture.interceptClickPoints(100);

    assert.deepEqual(
      await page.click("#intentionally-covered", { force: true }),
      {},
    );
    assert(
      fixture.calls.some(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Input.dispatchMouseEvent" &&
          params.type === "mouseReleased",
      ),
    );
  });
});

test("close leaves an anchor tab and the next page gets a new label", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const first = await openTestPage(task, "https://example.test/first");

    await first.close();
    assert.equal(fixture.tabs.has("target-1"), false);
    assert.equal(
      fixture.tabs.size,
      1,
      "the task space must retain an anchor tab",
    );
    await assert.rejects(
      () => task.page("p1").goto("https://example.test/closed"),
      /page p1 was closed/,
    );

    const second = await openTestPage(task, "https://example.test/second");
    assert.equal(second.label, "p2");
    assert.equal(second.targetId, "target-3");
  });
});

test("close waits for the target to disappear before retiring its label", async () => {
  await withFixture(async (fixture) => {
    let closeRequested = false;
    let postCloseReads = 0;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Target.closeTarget") {
          closeRequested = true;
          return { success: true };
        }
        return fixture.services.cdp(method, params, sessionId, timeoutMs);
      },
      async listTabs() {
        await fixture.services.listTabs();
        if (closeRequested && ++postCloseReads === 3) {
          fixture.tabs.delete("target-1");
        }
        return [...fixture.tabs.values()];
      },
    });
    const page = await openTestPage(task, "https://example.test/first");

    await page.close();

    assert.equal(postCloseReads, 3);
    await assert.rejects(
      () => task.page(page.label).title(),
      /page p1 was closed/,
    );
  });
});

test("close keeps the page managed when the target never disappears", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Target.closeTarget") return { success: true };
        return fixture.services.cdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/first");

    await assert.rejects(() => page.close(), /did not close within 2000ms/);

    const inventory = await task.tabs();
    assert.equal(inventory[0].label, page.label);
    assert.equal(await page.title(), "https://example.test/first");
  });
});

test("a ledger failure closes the newly created uncommitted tab", async () => {
  await withFixture(async (fixture) => {
    const task = createTaskSpaceHandle(
      { id: 7, name: "research", ownership: "agent" },
      {
        ...fixture.services,
        ledger: {
          async reconcile() {
            return { pages: {} };
          },
          async addPage() {
            throw new Error("ledger unavailable");
          },
        },
      },
    );

    await assert.rejects(
      () => openTestPage(task, "https://example.test/uncommitted"),
      /ledger unavailable/,
    );
    assert.equal(fixture.tabs.size, 0);
    assert(
      fixture.calls.some(
        ([kind, method]) => kind === "cdp" && method === "Target.closeTarget",
      ),
    );
  });
});

test("pages returns every tab as a Page while tabs adds origin and the anchor", async () => {
  await withFixture(async (fixture) => {
    fixture.tabs.set("target-user", {
      targetId: "target-user",
      url: "https://example.test/user",
      title: "User page",
      active: false,
    });
    const task = taskForRound(fixture, "round-a");
    const managed = await openTestPage(task, "https://example.test/managed");
    fixture.tabs.set("target-popup", {
      targetId: "target-popup",
      url: "https://example.test/popup",
      title: "Late popup",
      active: false,
    });

    const pages = await task.pages();
    const tabs = await task.tabs();
    const userItem = tabs.find((item) => item.targetId === "target-user");
    const managedItem = tabs.find((item) => item.label === "p2");
    const popupItem = tabs.find((item) => item.label === "p3");

    assert.deepEqual(
      pages.map((page) => page.label),
      ["p1", "p2", "p3"],
    );
    assert(pages.every((page) => typeof page.url === "function"));
    assert.equal(userItem.label, "p1");
    assert.equal(userItem.openedBy, "unknown");
    assert.equal(userItem.title, "User page");
    assert.equal(await userItem.page.url(), "https://example.test/user");
    assert.equal(managedItem.page.targetId, managed.targetId);
    assert.equal(managedItem.title, "https://example.test/managed");
    assert.equal(managedItem.openedBy, "agent");
    assert.equal(popupItem.page.label, "p3");
    assert.equal(popupItem.openedBy, "agent");
    assert.equal(task.listPages, undefined);
  });
});

test("Pages of unknown origin do not count against the page budget", async () => {
  await withFixture(async (fixture) => {
    fixture.tabs.set("target-user", {
      targetId: "target-user",
      url: "https://example.test/user",
      title: "User page",
      active: false,
    });
    const task = taskForRound(fixture, "round-a", { pageBudget: 1 });

    const created = await task.newPage();
    assert.equal(created.label, "p2");
    await assert.rejects(
      () => task.newPage(),
      (error) => {
        assert.match(error.message, /Page budget reached \(1\/1\)/);
        assert.match(error.message, /\bp2\b/);
        assert.doesNotMatch(error.message, /\bp1\b.*User page/);
        return true;
      },
    );
  });
});

test("tabs automatically manages a tab created during agent control", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    await openTestPage(task, "https://example.test/managed");
    fixture.tabs.set("target-popup", {
      targetId: "target-popup",
      url: "https://example.test/popup",
      title: "Late popup",
      active: false,
    });

    const popup = (await task.tabs()).find(
      (item) => item.targetId === "target-popup",
    );

    assert.equal(popup.label, "p2");
    assert.equal(popup.openedBy, "agent");
    assert.equal(popup.page.label, "p2");
  });
});

test("adopt returns the existing Page for old scripts and keeps their label alias", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    fixture.tabs.set("target-user", {
      targetId: "target-user",
      url: "https://example.test/user",
      title: "User page",
      active: true,
    });
    const task = taskForRound(fixture, "round-a");
    const [{ page: existing }] = await task.tabs();

    const adopted = await task.adopt(existing, { as: "notes" });

    assert.equal(adopted.label, "p1");
    assert.equal(adopted.targetId, "target-user");
    assert.equal(adopted.openedBy, "unknown");
    assert.equal(await task.page("notes").url(), "https://example.test/user");
    assert.equal(
      (await task.adopt(adopted)).label,
      "p1",
      "adopting twice is harmless",
    );
    const output = capturedRoundOutput();
    assert.match(output, /task\.adopt\(\) is no longer needed/);
    assert.equal(
      output.match(/no longer needed/g).length,
      1,
      "the notice prints once",
    );
  });
});

test("adopt refuses an alias that would shadow a Page label, so finish cannot close a user Page", async () => {
  await withFixture(async (fixture) => {
    fixture.tabs.set("target-user", {
      targetId: "target-user",
      url: "https://example.test/user",
      title: "User page",
      active: true,
    });
    const lifecycleCalls = [];
    const task = taskForRound(fixture, "round-a", {
      async completeTaskSpace() {
        lifecycleCalls.push("finish");
      },
    });
    const [{ page: userPage }] = await task.tabs();
    const agentPage = await openTestPage(task, "https://example.test/agent");
    assert.equal(agentPage.label, "p2");

    await assert.rejects(
      () => task.adopt(userPage, { as: "p2" }),
      /cannot use \{ as: "p2" \}: it is a Page label/,
    );
    await assert.rejects(
      () => task.adopt(userPage, { as: "p9" }),
      /it is a Page label/,
    );
    assert.equal(await task.page("p2").url(), "https://example.test/agent");

    const receipt = await task.finish({ keep: ["p1"] });
    assert.deepEqual(receipt.closedManagedLabels, ["p2"]);
    assert.equal(
      fixture.tabs.has("target-user"),
      true,
      "the user Page stays open",
    );
    assert.equal(fixture.tabs.has(agentPage.targetId), false);
  });
});

test("adopt rejects cross-space handles, closed tabs, and the SDK anchor", async () => {
  await withFixture(async (fixture) => {
    fixture.tabs.set("target-user", {
      targetId: "target-user",
      url: "https://example.test/user",
      title: "User page",
      active: true,
    });
    const task = taskForRound(fixture, "round-a");
    const [{ page: existing }] = await task.tabs();
    const otherTask = createTaskSpaceHandle(
      { id: 8, name: "other", ownership: "agent" },
      {
        ledger: new PageLedgerStore({ rootDir: fixture.rootDir }),
        ...fixture.services,
      },
    );

    await assert.rejects(
      () => otherTask.adopt(existing),
      /belongs to space 7, not space 8/,
    );
    await assert.rejects(
      () => task.adopt(Promise.resolve(existing)),
      /await the page before adopting/,
    );

    await existing.close();
    const anchor = (await task.tabs()).find((item) => !item.label);
    await assert.rejects(
      () => task.adopt(anchor.page),
      /SDK's blank anchor tab, not a Page/,
    );
    await assert.rejects(
      () => task.adopt(existing),
      /no longer open|was closed/,
    );
  });
});

test("release keeps a user Page open and returns it for old scripts", async () => {
  await withFixture(async (fixture) => {
    resetSink();
    fixture.tabs.set("target-user", {
      targetId: "target-user",
      url: "https://example.test/user",
      title: "User page",
      active: true,
    });
    const task = taskForRound(fixture, "round-a");
    const existing = (await task.tabs())[0].page;

    const released = await task.release(existing.label);

    assert.equal(released.targetId, "target-user");
    assert.equal(released.label, "p1");
    assert.equal(fixture.tabs.has("target-user"), true);
    assert.equal((await task.tabs())[0].label, "p1");
    assert.equal(await existing.url(), "https://example.test/user");
    assert.match(
      capturedRoundOutput(),
      /task\.release\(\) is no longer needed/,
    );
  });
});

test("release refuses to orphan a page created by the agent", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const created = await openTestPage(task, "https://example.test/agent");

    await assert.rejects(
      () => task.release(created.label),
      /page p1 was created by the agent; close it instead/,
    );
    assert.equal(fixture.tabs.has(created.targetId), true);
    assert.equal((await task.tabs())[0].label, "p1");
  });
});

test("tabs retires a managed label when its browser tab disappeared", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/managed");
    fixture.tabs.delete(page.targetId);

    assert.deepEqual(await task.tabs(), []);
    await assert.rejects(
      () => task.page("p1").snapshot(),
      /page p1 was closed/,
    );
  });
});

test("newPage rejects before creating a tab when the managed budget is full", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", { pageBudget: 2 });
    const first = await openTestPage(task, "https://example.test/first");
    await openTestPage(task, "https://example.test/second");

    await assert.rejects(
      () => openTestPage(task, "https://example.test/third"),
      (error) => {
        assert.equal(error.name, "PageBudgetError");
        assert.equal(error.code, "EGO_PAGE_BUDGET_REACHED");
        assert.equal(error.spaceId, 7);
        assert.equal(error.limit, 2);
        assert.match(
          error.message,
          /Page budget reached \(2\/2\) in space "research"/,
        );
        assert.match(
          error.message,
          /Close finished Pages with await page\.close\(\), and reuse existing Pages \(createTaskSpace\(\) already opens task\.page\("p1"\)\)/,
        );
        assert.match(error.message, /p1\s+"https:\/\/example\.test\/first"/);
        assert.match(
          error.message,
          /Close: await task\.page\('p1'\)\.close\(\)/,
        );
        assert.match(
          error.message,
          /Reuse: await task\.page\('p1'\)\.goto\(url\)/,
        );
        return true;
      },
    );
    assert.equal(
      fixture.tabs.size,
      2,
      "budget rejection must happen before createTab",
    );
    assert.match(
      await first.snapshot(),
      /^\[p1 "https:\/\/example\.test\/first" \| budget 2\/2\]\n/,
      "a snapshot warns about a Page budget that is about to run out",
    );

    await first.close();
    const replacement = await openTestPage(task, "https://example.test/third");
    assert.equal(replacement.label, "p3");
    assert.equal(fixture.tabs.size, 2);
  });
});

test("a tab closed outside the runtime frees budget on the next newPage", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", { pageBudget: 2 });
    const first = await openTestPage(task, "https://example.test/first");
    await openTestPage(task, "https://example.test/second");
    fixture.tabs.delete(first.targetId);

    const replacement = await openTestPage(task, "https://example.test/third");

    assert.equal(replacement.label, "p3");
    assert.equal(fixture.tabs.size, 2);
    await assert.rejects(
      () => task.page("p1").snapshot(),
      /page p1 was closed/,
    );
  });
});

test("configured page budget silently defaults to 12 and still honors EGO_BROWSER_PAGE_BUDGET", async () => {
  const previous = process.env.EGO_BROWSER_PAGE_BUDGET;
  try {
    delete process.env.EGO_BROWSER_PAGE_BUDGET;
    await withFixture(async (fixture) => {
      const task = taskForRound(fixture, "round-a");
      for (let index = 0; index < 12; index += 1) {
        await openTestPage(task, `https://example.test/page-${index + 1}`);
      }
      await assert.rejects(
        () => openTestPage(task, "https://example.test/page-13"),
        (error) => {
          assert.equal(error.code, "EGO_PAGE_BUDGET_REACHED");
          assert.equal(error.limit, 12);
          assert.match(error.message, /Page budget reached \(12\/12\)/);
          return true;
        },
      );
    });

    process.env.EGO_BROWSER_PAGE_BUDGET = "0";
    await withFixture(async (fixture) => {
      const task = taskForRound(fixture, "round-a");
      for (let index = 0; index < 12; index += 1) {
        await openTestPage(task, `https://example.test/fallback-${index + 1}`);
      }
      await assert.rejects(
        () => openTestPage(task, "https://example.test/fallback-13"),
        (error) => {
          assert.equal(error.code, "EGO_PAGE_BUDGET_REACHED");
          assert.equal(error.limit, 12);
          return true;
        },
      );
    });

    process.env.EGO_BROWSER_PAGE_BUDGET = "3";
    await withFixture(async (fixture) => {
      const task = taskForRound(fixture, "round-a");
      for (let index = 0; index < 3; index += 1) {
        await openTestPage(task, `https://example.test/override-${index + 1}`);
      }
      await assert.rejects(
        () => openTestPage(task, "https://example.test/override-4"),
        (error) => {
          assert.equal(error.code, "EGO_PAGE_BUDGET_REACHED");
          assert.equal(error.limit, 3);
          assert.match(error.message, /Page budget reached \(3\/3\)/);
          return true;
        },
      );
    });
  } finally {
    if (previous === undefined) {
      delete process.env.EGO_BROWSER_PAGE_BUDGET;
    } else {
      process.env.EGO_BROWSER_PAGE_BUDGET = previous;
    }
  }
});

test("newPage never closes a managed page when native returns its target again", async () => {
  await withFixture(async (fixture) => {
    const firstTask = taskForRound(fixture, "round-a");
    const first = await openTestPage(firstTask, "https://example.test/first");
    const closeCallsBefore = fixture.calls.filter(
      ([kind, method]) => kind === "cdp" && method === "Target.closeTarget",
    ).length;
    const secondTask = taskForRound(fixture, "round-a", {
      async createTab() {
        return first.targetId;
      },
    });

    await assert.rejects(
      () => openTestPage(secondTask, "https://example.test/second"),
      /did not create a distinct tab.*already page p1/,
    );

    assert.equal(fixture.tabs.has(first.targetId), true);
    assert.equal(
      fixture.calls.filter(
        ([kind, method]) => kind === "cdp" && method === "Target.closeTarget",
      ).length,
      closeCallsBefore,
    );
  });
});

test("an input action without a popup skips tab polling and settle delays", async () => {
  await withFixture(async (fixture) => {
    let tabListCalls = 0;
    const task = taskForRound(fixture, "round-a", {
      async listTabs() {
        tabListCalls += 1;
        return fixture.services.listTabs();
      },
    });
    const page = await openTestPage(task, "https://example.test/source");
    tabListCalls = 0;
    const sleepsBefore = fixture.sleepDurations.length;
    const callsBefore = fixture.calls.length;

    const receipt = await page.click("#plain-button");

    assert.deepEqual(receipt, {});
    assert.equal(tabListCalls, 0, "no popup means no tab list round trips");
    assert.deepEqual(
      fixture.sleepDurations.slice(sleepsBefore),
      [],
      "the action boundary no longer sleeps to settle the tab list",
    );
    const syncCalls = fixture.calls
      .slice(callsBefore)
      .filter(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Runtime.evaluate" &&
          params?.expression === "0",
      );
    assert.equal(
      syncCalls.length,
      1,
      "one page round trip orders a popup event ahead of the receipt",
    );
  });
});

test("a popup reported by Target.targetCreated is adopted without a settle delay", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/source");
    const sleepsBefore = fixture.sleepDurations.length;
    fixture.openPopupOnNextClick("https://example.test/popup");

    const receipt = await page.click("#open-popup");

    assert.equal(receipt.popups.length, 1);
    assert.equal(receipt.popups[0].label, "p2");
    assert.equal(
      await task.page("p2").url(),
      "https://example.test/popup",
      "the popup Page is usable from the receipt",
    );
    assert.deepEqual(fixture.sleepDurations.slice(sleepsBefore), []);
  });
});

test("a target created outside this task space is not adopted as a popup", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/source");
    const baseCdp = fixture.services.cdp;
    fixture.services.cdp = async (method, params, sessionId, timeoutMs) => {
      if (method === "Input.dispatchMouseEvent") {
        // The user opens a tab in another window while the click runs.
        fixture.emitBrowserEvent("Target.targetCreated", {
          targetInfo: {
            targetId: "target-elsewhere",
            type: "page",
            url: "https://example.test/elsewhere",
          },
        });
      }
      return baseCdp(method, params, sessionId, timeoutMs);
    };

    const receipt = await page.click("#plain-button");

    assert.deepEqual(
      receipt,
      {},
      "a foreign target is not in this space's tab list",
    );
    const ledger = await new PageLedgerStore({ rootDir: fixture.rootDir }).read(
      7,
    );
    assert.equal(
      Object.values(ledger.pages).some(
        (entry) => entry.targetId === "target-elsewhere",
      ),
      false,
    );
  });
});

test("without target discovery the action boundary falls back to tab polling", async () => {
  await withFixture(async (fixture) => {
    fixture.setTargetDiscovery(false);
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/source");
    const sleepsBefore = fixture.sleepDurations.length;
    fixture.openPopupOnNextClick("https://example.test/popup");

    const receipt = await page.click("#open-popup");

    assert.equal(receipt.popups.length, 1);
    assert.deepEqual(
      fixture.sleepDurations.slice(sleepsBefore),
      [50],
      "the polling fallback keeps its settle delay",
    );
  });
});

test("a missing action target fails fast once the page is idle", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/source");
    fixture.markNetworkTracked("session:target-1", { lastActivityAt: 0 });
    fixture.setElementState({ present: false });
    fixture.setDomActivity({
      readyState: "complete",
      visible: true,
      idleMs: 650,
      framesLoading: false,
    });
    const startedAt = fixture.services.now();

    await assert.rejects(
      () => page.click("#nope"),
      (error) => {
        assert.equal(error.name, "ElementResolutionError");
        assert.equal(error.kind, "permanent");
        assert.match(
          error.message,
          /page\.click failed: Selector #nope matched 0 elements/,
        );
        assert.match(error.message, /idle for 650ms/);
        assert.match(error.message, /page\.waitForSelector\(\)/);
        return true;
      },
    );
    assert.equal(
      fixture.services.now() - startedAt,
      500,
      "the first attempt never gives up; the second attempt proves the page idle",
    );
    const probes = fixture.calls.filter(
      ([kind]) => kind === "domActivityProbe",
    );
    assert.equal(
      probes.length,
      1,
      "the page is probed only once idle time could have elapsed",
    );
  });
});

test("a missing action target keeps waiting while the page is busy", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/source");
    fixture.markNetworkTracked("session:target-1", { lastActivityAt: 0 });
    fixture.setElementState({ present: false });

    // Still mutating: the observer saw a change a moment ago.
    fixture.setDomActivity({
      readyState: "complete",
      visible: true,
      idleMs: 120,
      framesLoading: false,
    });
    let startedAt = fixture.services.now();
    await assert.rejects(
      () => page.click("#nope", { timeout: 1_000 }),
      /page\.click timed out after 1000ms: Selector #nope matched 0 elements/,
    );
    assert.equal(fixture.services.now() - startedAt, 1_000);

    // Idle DOM, but a request is in flight.
    fixture.setDomActivity({
      readyState: "complete",
      visible: true,
      idleMs: 900,
      framesLoading: false,
    });
    const baseActivity = fixture.services.networkActivity;
    const task2 = taskForRound(fixture, "round-a", {
      networkActivity(sessionIds) {
        return { ...baseActivity(sessionIds), tracking: true, inflight: 1 };
      },
    });
    const busyPage = task2.page("p1");
    startedAt = fixture.services.now();
    await assert.rejects(
      () => busyPage.click("#nope", { timeout: 1_000 }),
      /page\.click timed out after 1000ms/,
    );
    assert.equal(fixture.services.now() - startedAt, 1_000);

    // Network cannot be observed at all: never fail early.
    const task3 = taskForRound(fixture, "round-a", {
      networkActivity() {
        return { tracking: false, inflight: 0, lastActivityAt: 0 };
      },
    });
    startedAt = fixture.services.now();
    await assert.rejects(
      () => task3.page("p1").click("#nope", { timeout: 1_000 }),
      /page\.click timed out after 1000ms/,
    );
    assert.equal(fixture.services.now() - startedAt, 1_000);
  });
});

test("page.fill returns after the first accepted read-back", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/source");
    const callsBefore = fixture.calls.length;
    const sleepsBefore = fixture.sleepDurations.length;

    await page.fill("#text-input", "hello");

    const readBacks = fixture.calls
      .slice(callsBefore)
      .filter(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Runtime.callFunctionOn" &&
          params?.functionDeclaration?.includes("readFilledValue"),
      );
    assert.equal(readBacks.length, 1, "an accepted value is not re-read");
    assert.equal(
      fixture.sleepDurations.slice(sleepsBefore).includes(50),
      false,
      "no verification interval is spent on an accepted value",
    );
    assert.equal(fixture.fillText(), "hello");
  });
});

test("a missing action target keeps waiting while the page is hidden", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/source");
    fixture.markNetworkTracked("session:target-1", { lastActivityAt: 0 });
    fixture.setElementState({ present: false });
    fixture.setDomActivity({
      readyState: "complete",
      visible: false,
      idleMs: 5_000,
      framesLoading: false,
    });
    const startedAt = fixture.services.now();

    await assert.rejects(
      () => page.click("#nope", { timeout: 1_000 }),
      /page\.click timed out after 1000ms: Selector #nope matched 0 elements/,
    );
    assert.equal(fixture.services.now() - startedAt, 1_000);
  });
});

test("a popup waiter ignores the URL refresh of an earlier popup", async () => {
  await withFixture(async (fixture) => {
    resetPageNotices();
    const task = taskForRound(fixture, "round-a");
    const page = await openTestPage(task, "https://example.test/source");
    fixture.openPopupOnNextClick("about:blank");
    const oldReceipt = await page.click("#old-popup-link");
    const oldTargetId = oldReceipt.popups[0].targetId;

    const pending = page.waitForEvent("popup", { timeout: 200 });
    fixture.tabs.get(oldTargetId).url = "https://example.test/old-final";
    fixture.emitBrowserEvent("Target.targetInfoChanged", {
      targetInfo: {
        targetId: oldTargetId,
        type: "page",
        url: "https://example.test/old-final",
      },
    });
    fixture.openPopupOnNextClick("https://example.test/next");
    const nextReceipt = await page.click("#next-popup-link");

    const popup = await pending;
    assert.equal(popup.label, nextReceipt.popups[0].label);
    assert.notEqual(popup.label, oldReceipt.popups[0].label);
  });
});

test("a click that reaches a file input waits for the trailing chooser event", async () => {
  await withFixture(async (fixture) => {
    fixture.setFileInputClicked(true);
    const task = taskForRound(fixture, "round-a", {
      async sleep(ms) {
        fixture.sleepDurations.push(ms);
        // The chooser event lands only after the action acknowledged its input.
        fixture.emitFileChooser();
      },
    });
    const page = await openTestPage(task, "https://example.test/upload-guard");

    await assert.rejects(
      () => page.click("#open-upload"),
      (error) => {
        assert.equal(error.code, "EGO_FILE_CHOOSER_OPENED");
        return true;
      },
    );
    assert.deepEqual(
      fixture.sleepDurations.slice(-1),
      [1_000],
      "a confirmed file-input click waits for the chooser rather than a blind settle",
    );
  });
});

test("snapshot names the Page and the next step when the Page does not answer", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", {
      async ensureFrameSessions() {
        throw new PageUnresponsiveError("Page.getFrameTree", 1_500, "target-1");
      },
    });
    const page = await openTestPage(task, "https://example.test/pending");

    await assert.rejects(
      () => page.snapshot(),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_UNRESPONSIVE");
        assert.equal(error.method, "Page.getFrameTree");
        assert.equal(error.waitedMs, 1_500);
        assert.equal(error.targetId, "target-1");
        assert.match(
          error.message,
          /^Page p1 .*did not answer Page\.getFrameTree within 1500ms\./,
        );
        assert.match(error.message, /navigation has started but not committed/);
        assert.match(error.message, /page\.cdp\("Page\.stopLoading"\)/);
        assert.match(error.message, /task\.newPage\(\)/);
        return true;
      },
    );
  });
});

test("snapshot stops a pending navigation after its wait and says what the Page shows", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    const stops = [];
    let discoveryFailed = false;
    const task = taskForRound(fixture, "round-a", {
      async ensureFrameSessions() {
        discoveryFailed = true;
        throw new PageUnresponsiveError(
          "Page.getFrameTree",
          15_000,
          "target-1",
          "session-1",
        );
      },
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Target.getTargetInfo") {
          return { targetInfo: { url: "https://example.test/pending" } };
        }
        if (
          method === "Runtime.evaluate" &&
          discoveryFailed &&
          stops.length === 0
        ) {
          // The pending navigation suspends the renderer probe too.
          throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
        }
        if (method === "Page.stopLoading") {
          stops.push({ sessionId, timeoutMs });
          return {};
        }
        if (method === "Page.getFrameTree" && stops.length > 0) {
          return {
            result: {
              frameTree: {
                frame: {
                  id: "frame-1",
                  loaderId: "loader-old",
                  url: "https://example.test/previous",
                },
              },
            },
          };
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/previous");

    await assert.rejects(
      () => page.snapshot(),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_UNRESPONSIVE");
        assert.equal(error.stopped, true);
        assert.equal(error.currentUrl, "https://example.test/previous");
        assert.match(
          error.message,
          /^Page p1 \(https:\/\/example\.test\/pending\) did not answer Page\.getFrameTree within 15000ms: a main-frame navigation had started but not committed\. It was stopped once that wait ran out, so the Page answers again and shows https:\/\/example\.test\/previous\./,
        );
        assert.match(error.message, /Retry the call/);
        assert.match(error.message, /page\.goto\(url, \{ timeout \}\)/);
        assert.doesNotMatch(error.message, /page\.cdp\("Page\.stopLoading"\)/);
        return true;
      },
    );
    assert.deepEqual(stops, [{ sessionId: "session-1", timeoutMs: 1_000 }]);
  });
});

test("snapshot names a probably hung renderer when stopping does not help", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let hung = false;
    const task = taskForRound(fixture, "round-a", {
      async ensureFrameSessions() {
        hung = true;
        throw new PageUnresponsiveError(
          "Page.getFrameTree",
          15_000,
          "target-1",
          "session-1",
        );
      },
      async cdp(method, params, sessionId, timeoutMs) {
        if (
          method === "Page.stopLoading" ||
          (hung && method === "Runtime.evaluate")
        ) {
          throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/hung");

    await assert.rejects(
      () => page.snapshot(),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_UNRESPONSIVE");
        assert.equal(error.stopped, false);
        assert.match(
          error.message,
          /did not answer Page\.getFrameTree within 15000ms, and still did not answer after Page\.stopLoading, so its renderer is probably hung or blocked by an open JavaScript dialog\./,
        );
        assert.match(error.message, /page\.acceptDialog\(\)/);
        assert.match(error.message, /task\.newPage\(\)/);
        return true;
      },
    );
  });
});

test("screenshot stops a pending navigation when the Page never answers its renderer command", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let held = true;
    let navigationPending = false;
    const stops = [];
    const task = taskForRound(fixture, "round-a", {
      async screenshot(path, options, sessionId) {
        if (held) {
          navigationPending = true;
          throw new CdpRequestTimeoutError(
            "Runtime.evaluate",
            15_000,
            sessionId,
          );
        }
        return "/tmp/after-stop.png";
      },
      async cdp(method, params, sessionId, timeoutMs) {
        if (held && navigationPending && method === "Runtime.evaluate") {
          // The pending navigation suspends the renderer probe too.
          throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
        }
        if (method === "Page.stopLoading") {
          stops.push({ sessionId, timeoutMs });
          held = false;
          return {};
        }
        if (method === "Page.getFrameTree" && !held) {
          return {
            result: {
              frameTree: {
                frame: {
                  id: "frame-1",
                  loaderId: "loader-old",
                  url: "https://example.test/previous",
                },
              },
            },
          };
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/previous");

    await assert.rejects(
      () => page.screenshot(),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_UNRESPONSIVE");
        assert.equal(error.method, "Runtime.evaluate");
        assert.equal(error.waitedMs, 15_000);
        assert.equal(error.stopped, true);
        assert.equal(error.currentUrl, "https://example.test/previous");
        assert.match(
          error.message,
          /^Page p1 .*did not answer Runtime\.evaluate within 15000ms: a main-frame navigation had started but not committed\. It was stopped once that wait ran out/,
        );
        return true;
      },
    );
    assert.equal(stops.length, 1);
    assert.equal(typeof stops[0].sessionId, "string");
    assert.equal(await page.screenshot(), "/tmp/after-stop.png");
  });
});

test("a screenshot capture timeout reports EGO_PAGE_UNRESPONSIVE naming Page.captureScreenshot", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", {
      async screenshot(path, options, sessionId) {
        throw new CdpRequestTimeoutError(
          "Page.captureScreenshot",
          15_000,
          sessionId,
        );
      },
    });
    const page = await openTestPage(task, "https://example.test/canvas");

    await assert.rejects(
      () => page.screenshot(),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_UNRESPONSIVE");
        assert.equal(error.method, "Page.captureScreenshot");
        assert.equal(error.waitedMs, 15_000);
        return true;
      },
    );
  });
});

test("a screenshot of a committed Page that has not rendered yet does not stop its loading", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    const stops = [];
    const probes = [];
    const task = taskForRound(fixture, "round-a", {
      async screenshot(path, options, sessionId) {
        // A render-blocking stylesheet holds back the frame the capture waits
        // for, while the committed document still answers JavaScript.
        throw new CdpRequestTimeoutError(
          "Page.captureScreenshot",
          15_000,
          sessionId,
        );
      },
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Page.stopLoading") stops.push({ sessionId, timeoutMs });
        if (
          method === "Runtime.evaluate" &&
          params.expression === "document.readyState"
        ) {
          probes.push({ sessionId, timeoutMs });
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/slow-css");
    fixture.setDocumentLifecycle({
      readyState: "interactive",
      domContentLoaded: true,
    });
    probes.length = 0;

    await assert.rejects(
      () => page.screenshot(),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_UNRESPONSIVE");
        assert.equal(error.method, "Page.captureScreenshot");
        assert.equal(error.stopped, false);
        assert.equal(error.currentUrl, undefined);
        assert.match(
          error.message,
          /^Page p1 .*did not answer Page\.captureScreenshot within 15000ms, but it still answers JavaScript \(document\.readyState is "interactive"\), so no navigation is pending and nothing was stopped\./,
        );
        assert.match(error.message, /has not rendered one yet/);
        assert.match(error.message, /render-blocking resources/);
        assert.match(
          error.message,
          /page\.waitForLoadState\(\) and retry at most once/,
        );
        assert.match(error.message, /canvas\.toDataURL\('image\/png'\)/);
        assert.doesNotMatch(error.message, /not committed/);
        return true;
      },
    );
    assert.deepEqual(stops, [], "the committed document keeps loading");
    assert.equal(probes.length, 1);
    assert.equal(probes[0].timeoutMs, 1_000);
  });
});

test("a screenshot still stops the navigation when the renderer probe also goes unanswered", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let pending = false;
    const stops = [];
    const task = taskForRound(fixture, "round-a", {
      async screenshot(path, options, sessionId) {
        pending = true;
        throw new CdpRequestTimeoutError(
          "Page.captureScreenshot",
          15_000,
          sessionId,
        );
      },
      async cdp(method, params, sessionId, timeoutMs) {
        if (pending && method === "Runtime.evaluate") {
          throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
        }
        if (method === "Page.stopLoading") {
          stops.push({ sessionId, timeoutMs });
          pending = false;
          return {};
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/previous");

    await assert.rejects(
      () => page.screenshot(),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_UNRESPONSIVE");
        assert.equal(error.stopped, true);
        assert.match(
          error.message,
          /did not answer Page\.captureScreenshot within 15000ms: a main-frame navigation had started but not committed\./,
        );
        return true;
      },
    );
    assert.equal(stops.length, 1);
  });
});

test("a browser-level command timeout is not treated as an unresponsive Page", async () => {
  await withFixture(async (fixture) => {
    let stops = 0;
    const task = taskForRound(fixture, "round-a", {
      async screenshot(path, options, sessionId) {
        throw new CdpRequestTimeoutError("Target.getTargetInfo", 15_000);
      },
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Page.stopLoading") stops += 1;
        return fixture.services.cdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/browser");

    await assert.rejects(
      () => page.screenshot(),
      (error) => {
        assert.equal(error.code, "EGO_CDP_REQUEST_TIMEOUT");
        assert.equal(error.method, "Target.getTargetInfo");
        return true;
      },
    );
    assert.equal(stops, 0);
  });
});

test("evaluate stops a pending navigation when the Page never answers", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let held = false;
    let terminateCalls = 0;
    const stops = [];
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (
          method === "Runtime.evaluate" &&
          params.expression.includes("__egoPageEvaluate") &&
          params.expression.includes("pendingProbe")
        ) {
          held = true;
        }
        if (held && method === "Runtime.evaluate") {
          throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
        }
        if (held && method === "Runtime.terminateExecution") {
          terminateCalls += 1;
          throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
        }
        if (method === "Page.stopLoading") {
          stops.push({ sessionId, timeoutMs });
          held = false;
          return {};
        }
        if (method === "Page.getFrameTree" && stops.length > 0) {
          return {
            result: {
              frameTree: {
                frame: {
                  id: "frame-1",
                  loaderId: "loader-old",
                  url: "https://example.test/previous",
                },
              },
            },
          };
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/previous");

    await assert.rejects(
      () => page.evaluate(() => "pendingProbe"),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_EVALUATION_TIMED_OUT");
        assert.equal(error.stopped, true);
        assert.equal(error.currentUrl, "https://example.test/previous");
        assert.equal(error.pageResponsive, true);
        assert.equal(error.executionStopped, false);
        assert.equal(error.mayHaveLateEffects, true);
        assert.match(
          error.message,
          /^page\.evaluate on Page p1 timed out after \d+ms: a main-frame navigation had started but not committed, so the Page answered nothing\. It was stopped once that wait ran out, so the Page answers again and shows https:\/\/example\.test\/previous; the evaluation may still run late/,
        );
        assert.match(error.message, /Reload or close the Page when/);
        assert.match(error.message, /page\.goto\(url, \{ timeout \}\)/);
        return true;
      },
    );
    assert.equal(terminateCalls, 1, "termination is still attempted first");
    assert.equal(stops.length, 1);
  });
});

test("evaluate names a probably hung renderer when stopping does not help", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let held = false;
    const task = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (
          method === "Runtime.evaluate" &&
          params.expression.includes("hungProbe")
        ) {
          held = true;
        }
        if (
          held &&
          (method === "Runtime.evaluate" ||
            method === "Runtime.terminateExecution" ||
            method === "Page.stopLoading")
        ) {
          throw new CdpRequestTimeoutError(method, timeoutMs, sessionId);
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    const page = await openTestPage(task, "https://example.test/hung");

    await assert.rejects(
      () => page.evaluate(() => "hungProbe"),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_EVALUATION_TIMED_OUT");
        assert.equal(error.stopped, false);
        assert.equal(error.pageResponsive, false);
        assert.match(error.message, /renderer is probably hung/);
        assert.match(error.message, /task\.newPage\(\)/);
        return true;
      },
    );
  });
});

test("snapshot describes a Page that stops answering after the first document check", async () => {
  await withFixture(async (fixture) => {
    let calls = 0;
    const task = taskForRound(fixture, "round-a", {
      async ensureFrameSessions() {
        calls += 1;
        if (calls === 1) return new Map();
        throw new PageUnresponsiveError("Page.getFrameTree", 800, "target-1");
      },
      async snapshot() {
        return {
          content: 'button "Go" [ref=1]',
          refs: [{ refId: 1, backendNodeId: 1, role: "button", name: "Go" }],
        };
      },
    });
    const page = await openTestPage(task, "https://example.test/late");

    await assert.rejects(
      () => page.snapshot(),
      (error) => {
        assert.equal(error.code, "EGO_PAGE_UNRESPONSIVE");
        assert.match(
          error.message,
          /^Page p1 .*did not answer Page\.getFrameTree within 800ms\./,
        );
        assert.match(error.message, /Page\.stopLoading/);
        return true;
      },
    );
    assert.equal(calls, 2, "the second frame discovery is the one that failed");
  });
});

test("concurrent newPage calls cannot both take the last budget slot", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a", { pageBudget: 2 });
    await openTestPage(task, "https://example.test/one");

    const results = await Promise.allSettled([task.newPage(), task.newPage()]);

    assert.deepEqual(results.map((result) => result.status).sort(), [
      "fulfilled",
      "rejected",
    ]);
    assert.match(
      String(results.find((result) => result.status === "rejected").reason),
      /Page budget reached/,
    );
  });
});

test("a navigation's receipt leaves out tabs another Page opened meanwhile", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-a");
    const source = await openTestPage(task, "https://example.test/source");
    const other = await openTestPage(task, "https://example.test/other");
    const navigate = fixture.services.cdp;
    const navigating = taskForRound(fixture, "round-a", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Page.navigate" && params.url.includes("next")) {
          // While p1 navigates, p2 opens a popup.
          fixture.addExternalTab(
            "target-from-other",
            "https://example.test/pop",
            {
              openerId: other.targetId,
            },
          );
          fixture.emitBrowserEvent("Target.targetCreated", {
            targetInfo: {
              targetId: "target-from-other",
              type: "page",
              url: "https://example.test/pop",
              openerId: other.targetId,
            },
          });
        }
        return navigate(method, params, sessionId, timeoutMs);
      },
    });

    const receipt = await navigating
      .page(source.label)
      .goto("https://example.test/next");

    assert.equal(receipt.popups, undefined, "p2's popup is not p1's");
  });
});

test("Page actions retry when a navigation invalidates an execution context before input", async () => {
  await withFixture(async (fixture) => {
    const task = taskForRound(fixture, "round-context-retry");
    const page = await openTestPage(task, "https://example.test/form");
    const baseCdp = fixture.services.cdp;
    let lostOnce = false;
    const wrapped = taskForRound(fixture, "round-context-retry", {
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Runtime.evaluate" && !lostOnce) {
          lostOnce = true;
          throw new Error("Cannot find context with specified id");
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });

    await wrapped.page(page.label).click("#submit");
    assert.equal(lostOnce, true);
    assert.ok(
      fixture.calls.some(
        ([kind, method, params]) =>
          kind === "cdp" &&
          method === "Input.dispatchMouseEvent" &&
          params?.type === "mousePressed",
      ),
      "click retries after context loss and dispatches mouse input",
    );
  });
});

test("Page.goto suggests switching sources after repeated timeouts to the same host and resets on success", async () => {
  await withFixture(async (fixture) => {
    const baseCdp = fixture.services.cdp;
    let shouldStall = true;
    const baseOverrides = {
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Page.navigate" && shouldStall) {
          return { frameId: "frame-1", loaderId: "loader-stalled" };
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    };
    const task1 = taskForRound(fixture, "round-1", baseOverrides);
    const page = await task1.newPage();

    // First timeout on slow.test: no repeated-host hint yet.
    await assert.rejects(
      () => page.goto("https://slow.test/first", { timeout: 25 }),
      (error) => {
        assert.equal(error.code, "EGO_NAVIGATION_TIMEOUT");
        assert.doesNotMatch(error.message, /times in a row/);
        return true;
      },
    );

    // Second consecutive timeout on the same host in a new round: hint appears.
    const task2 = taskForRound(fixture, "round-2", baseOverrides);
    await assert.rejects(
      () =>
        task2.page(page.label).goto("https://slow.test/second", {
          timeout: 25,
        }),
      (error) => {
        assert.equal(error.code, "EGO_NAVIGATION_TIMEOUT");
        assert.match(
          error.message,
          /slow\.test has timed out 2 times in a row; try another source or report the site as unavailable instead of retrying\./,
        );
        return true;
      },
    );

    // Different host tracks independently (first timeout has no hint).
    await assert.rejects(
      () =>
        task2.page(page.label).goto("https://other.test/page", {
          timeout: 25,
        }),
      (error) => {
        assert.equal(error.code, "EGO_NAVIGATION_TIMEOUT");
        assert.doesNotMatch(error.message, /times in a row/);
        return true;
      },
    );

    // Phase 1 timeout (before Page.navigate is sent) does not increment host count.
    let now = 1_000;
    const phase1Task = taskForRound(fixture, "round-phase1", {
      ...baseOverrides,
      now: () => now,
      async cdp(method, params, sessionId, timeoutMs) {
        if (method === "Target.activateTarget") {
          now += 100;
        }
        return baseOverrides.cdp(method, params, sessionId, timeoutMs);
      },
    });
    await assert.rejects(
      () =>
        phase1Task.page(page.label).goto("https://other.test/queued", {
          timeout: 25,
        }),
      (error) => {
        assert.equal(error.code, "EGO_NAVIGATION_TIMEOUT");
        assert.equal(error.navigateSent, false);
        assert.doesNotMatch(error.message, /times in a row/);
        return true;
      },
    );

    // A successful navigation to slow.test clears its consecutive timeout counter.
    shouldStall = false;
    await task2.page(page.label).goto("https://slow.test/recovered", {
      timeout: 500,
    });
    shouldStall = true;
    await assert.rejects(
      () =>
        task2.page(page.label).goto("https://slow.test/again", {
          timeout: 25,
        }),
      (error) => {
        assert.equal(error.code, "EGO_NAVIGATION_TIMEOUT");
        assert.doesNotMatch(error.message, /times in a row/);
        return true;
      },
    );
  });
});

test("Page.goto transparently swaps an agent-created extension New Tab p1 without consuming a new label or budget slot", async () => {
  await withFixture(async (fixture) => {
    const extensionBlockError =
      "ego-browser blocks CDP access to all extensions by default. If an extension replaces your homepage or New Tab page, use const page = await task.newPage() instead.";
    fixture.addExternalTab("target-ext-newtab", "chrome://newtab/", {
      active: true,
    });
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const blockedEnsureSession = async (targetId, timeoutMs) => {
      if (targetId === "target-ext-newtab") {
        throw new Error(extensionBlockError);
      }
      return fixture.services.ensureSession(targetId, timeoutMs);
    };
    const gate = new NativeOperationGate({
      async selectSpace(spaceId) {
        await fixture.gate.withSpace(spaceId, () => {});
      },
      ensureSession: blockedEnsureSession,
    });
    const task = taskForRound(fixture, "round-ext-newtab", {
      ledger,
      gate,
      ensureSession: blockedEnsureSession,
    });
    await initializeTaskSpaceHandle(task, { created: true });

    const page = task.page("p1");
    await page.goto("https://example.test/ok");

    assert.equal(page.label, "p1");
    assert.notEqual(page.targetId, "target-ext-newtab");
    assert.equal(page.openedBy, "agent");
    assert.equal(fixture.tabs.has("target-ext-newtab"), false);
    assert.equal(fixture.tabs.size, 1);
    assert.equal(
      fixture.tabs.get(page.targetId)?.url,
      "https://example.test/ok",
    );

    const pages = await task.pages();
    assert.equal(pages.length, 1);
    assert.equal(pages[0].label, "p1");
    assert.equal(pages[0].targetId, page.targetId);

    const stored = await ledger.read(7);
    assert.deepEqual(stored.usedLabels, ["p1"]);
    assert.equal(stored.nextLabel, 2);
    assert.equal(stored.pages.p1.createdInTask, true);

    const next = await task.newPage();
    assert.equal(next.label, "p2");
  });
});

test("Page.goto does not swap user-origin extension tabs, ordinary web pages, extension destinations, or non-goto calls", async () => {
  await withFixture(async (fixture) => {
    const extensionBlockError =
      "ego-browser blocks CDP access to all extensions by default. If an extension replaces your homepage or New Tab page, use const page = await task.newPage() instead.";
    fixture.addExternalTab(
      "target-user-ext",
      "chrome-extension://ext-id/newtab.html",
      { active: true },
    );
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const blockedTargets = new Set(["target-user-ext"]);
    const blockedEnsureSession = async (targetId, timeoutMs) => {
      if (blockedTargets.has(targetId)) {
        throw new Error(extensionBlockError);
      }
      return fixture.services.ensureSession(targetId, timeoutMs);
    };
    const gate = new NativeOperationGate({
      async selectSpace(spaceId) {
        await fixture.gate.withSpace(spaceId, () => {});
      },
      ensureSession: blockedEnsureSession,
    });
    const task = taskForRound(fixture, "round-ext-guards", {
      ledger,
      gate,
      ensureSession: blockedEnsureSession,
    });
    await initializeTaskSpaceHandle(task);
    await captureTaskSpaceUserBoundary(task);

    // 1. User/unknown-origin extension tab must never be swapped or closed.
    const userTab = task.page("p1");
    assert.equal(userTab.label, "p1");
    await assert.rejects(
      () => userTab.goto("https://example.test/ok"),
      /blocks CDP access to all extensions/i,
    );
    assert.equal(userTab.openedBy, "unknown");
    assert.equal(fixture.tabs.has("target-user-ext"), true);
    assert.equal(
      fixture.calls.filter(([kind]) => kind === "createTab").length,
      0,
    );

    // 2. Agent extension tab still blocks snapshot() and navigating to chrome-extension://.
    fixture.addExternalTab("target-agent-ext", "chrome://newtab/");
    blockedTargets.add("target-agent-ext");
    const agentExt = await ledger.addPage(7, "target-agent-ext", {
      openedBy: "agent",
    });
    const agentExtPage = task.page(agentExt.label);
    await assert.rejects(
      () => agentExtPage.snapshot(),
      /blocks CDP access to all extensions/i,
    );
    await assert.rejects(
      () => agentExtPage.goto("chrome-extension://ext-id/options.html"),
      /blocks CDP access to all extensions/i,
    );
    assert.equal(fixture.tabs.has("target-agent-ext"), true);
    assert.equal(
      fixture.calls.filter(([kind]) => kind === "createTab").length,
      0,
    );

    // 3. Ordinary web URL must never be swapped even if attach throws the extension error.
    fixture.addExternalTab("target-web", "https://example.test/existing");
    blockedTargets.add("target-web");
    const webPageEntry = await ledger.addPage(7, "target-web", {
      openedBy: "agent",
    });
    await assert.rejects(
      () => task.page(webPageEntry.label).goto("https://example.test/next"),
      /blocks CDP access to all extensions/i,
    );
    assert.equal(fixture.tabs.has("target-web"), true);
    assert.equal(
      fixture.calls.filter(([kind]) => kind === "createTab").length,
      0,
    );
  });
});

test("Page.goto extension New Tab swap rolls back replacement tab on ledger failure and keeps unclosed old target unmanaged", async () => {
  await withFixture(async (fixture) => {
    const extensionBlockError =
      "ego-browser blocks CDP access to all extensions by default.";
    fixture.addExternalTab("target-ext-1", "", { active: true });
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const blockedEnsureSession = async (targetId, timeoutMs) => {
      if (targetId === "target-ext-1") {
        throw new Error(extensionBlockError);
      }
      return fixture.services.ensureSession(targetId, timeoutMs);
    };
    const gate = new NativeOperationGate({
      async selectSpace(spaceId) {
        await fixture.gate.withSpace(spaceId, () => {});
      },
      ensureSession: blockedEnsureSession,
    });

    // 1. Ledger failure rolls back the newly created about:blank tab.
    let failReplaceOnce = true;
    const origReplaceAgentPageTarget =
      ledger.replaceAgentPageTarget.bind(ledger);
    ledger.replaceAgentPageTarget = async (...args) => {
      if (failReplaceOnce) {
        failReplaceOnce = false;
        throw new Error("simulated ledger conflict");
      }
      return origReplaceAgentPageTarget(...args);
    };
    const task1 = taskForRound(fixture, "round-ext-rollback", {
      ledger,
      gate,
      ensureSession: blockedEnsureSession,
    });
    await initializeTaskSpaceHandle(task1, { created: true });
    await assert.rejects(
      () => task1.page("p1").goto("https://example.test/fail"),
      /simulated ledger conflict/,
    );
    assert.deepEqual([...fixture.tabs.keys()], ["target-ext-1"]);
    assert.equal((await ledger.read(7)).pages.p1.targetId, "target-ext-1");

    // 2. If Target.closeTarget fails for the old extension tab, keep it unmanaged
    //    so reconcilePages does not adopt it as a duplicate p2 Page.
    const baseCdp = fixture.services.cdp;
    const task2 = taskForRound(fixture, "round-ext-unclosed", {
      ledger,
      gate,
      ensureSession: blockedEnsureSession,
      async cdp(method, params, sessionId, timeoutMs) {
        if (
          method === "Target.closeTarget" &&
          params?.targetId === "target-ext-1"
        ) {
          return { success: false };
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    const p1 = task2.page("p1");
    await p1.goto("https://example.test/recovered");

    const pages = await task2.pages();
    assert.equal(pages.length, 1);
    assert.equal(pages[0].label, "p1");
    assert.equal(pages[0].targetId, p1.targetId);
    assert.equal(
      (await ledger.read(7)).unmanagedTargets["target-ext-1"],
      "agent",
    );
  });
});

test("Page.goto extension New Tab swap preserves monotonic ref ids and tracks old target even on user-control hard stop", async () => {
  await withFixture(async (fixture) => {
    const extensionBlockError =
      "ego-browser blocks CDP access to all extensions by default.";
    fixture.addExternalTab("target-ext-refs", "chrome-extension://ext/page", {
      active: true,
    });
    const ledger = new PageLedgerStore({ rootDir: fixture.rootDir });
    const blockedEnsureSession = async (targetId, timeoutMs) => {
      if (targetId === "target-ext-refs" || targetId === "target-ext-stop") {
        throw new Error(extensionBlockError);
      }
      return fixture.services.ensureSession(targetId, timeoutMs);
    };
    const gate = new NativeOperationGate({
      async selectSpace(spaceId) {
        await fixture.gate.withSpace(spaceId, () => {});
      },
      ensureSession: blockedEnsureSession,
    });
    const task = taskForRound(fixture, "round-ext-refs", {
      ledger,
      gate,
      ensureSession: blockedEnsureSession,
    });
    await initializeTaskSpaceHandle(task, { created: true });

    // Seed saved refs as if p1 had a prior snapshot before landing on an extension page.
    await ledger.setPageRefs(7, "p1", {
      nextRef: 22,
      refs: [
        {
          refId: "21",
          backendNodeId: 21,
          documentId: "old-doc",
          active: true,
        },
      ],
    });

    const page = task.page("p1");
    await page.goto("https://example.test/after-swap");

    // Old ref @21 must stay stale and never address the replacement page.
    await assert.rejects(
      () => page.click("@21"),
      /Stale ref: @21; take a new snapshot/,
    );

    // Next snapshot allocates from nextRef (22), never reusing @21 even with matching backendNodeId.
    const snap = await page.snapshot();
    assert.match(snap, /snapshot:https:\/\/example\.test\/after-swap/);
    const afterSnap = await ledger.getPage(7, "p1");
    assert.ok(afterSnap.refs);
    assert.equal(afterSnap.refs.nextRef, 23);
    assert.equal(
      afterSnap.refs.refs.find((ref) => ref.refId === "21")?.active,
      false,
    );
    assert.equal(
      afterSnap.refs.refs.find((ref) => ref.refId === "22")?.active,
      true,
    );

    // Hard stop during Target.closeTarget still leaves old target tracked as agent unmanaged.
    fixture.addExternalTab("target-ext-stop", "chrome://newtab/");
    const stopEntry = await ledger.addPage(7, "target-ext-stop", {
      openedBy: "agent",
    });
    const baseCdp = fixture.services.cdp;
    const stopTask = taskForRound(fixture, "round-ext-stop", {
      ledger,
      gate,
      ensureSession: blockedEnsureSession,
      async cdp(method, params, sessionId, timeoutMs) {
        if (
          method === "Target.closeTarget" &&
          params?.targetId === "target-ext-stop"
        ) {
          const err = new Error("user took control");
          err.error_code = "EGO_TASK_SPACE_USER_IN_CONTROL";
          throw err;
        }
        return baseCdp(method, params, sessionId, timeoutMs);
      },
    });
    await assert.rejects(
      () => stopTask.page(stopEntry.label).goto("https://example.test/stop"),
      (error) => error.error_code === "EGO_TASK_SPACE_USER_IN_CONTROL",
    );
    const storedAfterStop = await ledger.read(7);
    assert.notEqual(
      storedAfterStop.pages[stopEntry.label]?.targetId,
      "target-ext-stop",
    );
    assert.equal(storedAfterStop.unmanagedTargets["target-ext-stop"], "agent");
  });
});
