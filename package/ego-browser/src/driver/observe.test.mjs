import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  browserCdp,
  invalidateSession,
} from "../../dist/src/browser-runtime.js";
import {
  captureScreenshot,
  captureScreenshotForSession,
  elementCenter,
  snapshot,
  snapshotText,
} from "../../dist/src/driver/observe.js";
import {
  enterMcpRound,
  leaveMcpRound,
  setMcpMode,
} from "../../dist/src/mcp-context.js";
import { setOverrides } from "../../dist/src/state.js";

function withCdpRuntime(fn) {
  const previous = globalThis.ego;
  const sent = [];
  const runtime = {
    async listTabs() {
      return {
        tabs: [
          {
            targetId: "target-1",
            active: true,
            title: "Example",
            url: "https://example.com/",
          },
        ],
      };
    },
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      sent.push(request);
      let result = {};
      if (request.method === "Target.attachToTarget") {
        result = { sessionId: "session-1" };
      } else if (request.method === "Page.captureScreenshot") {
        result = { data: Buffer.from("png").toString("base64") };
      } else if (request.method === "Runtime.evaluate") {
        result = {
          result: {
            value: { dpr: 2, w: 800, h: 600, sx: 24, sy: 1200 },
          },
        };
      }
      queueMicrotask(() =>
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result })),
      );
    },
    emit(method, params) {
      runtime.onCDPMessage(
        JSON.stringify({ sessionId: "session-1", method, params }),
      );
    },
  };
  globalThis.ego = runtime;
  invalidateSession();
  return Promise.resolve()
    .then(() => fn({ runtime, sent }))
    .finally(() => {
      invalidateSession();
      if (previous === undefined) {
        delete globalThis.ego;
      } else {
        globalThis.ego = previous;
      }
    });
}

test("snapshot passes native text and refs through without parsing", async () => {
  const previous = globalThis.ego;
  const calls = [];
  const loc = 'css:button[name="apply"]';
  const content =
    'root\n  container\n    button "查看 [ref=2]" [ref=1, loc=' + loc + "]\n";
  const refs = Object.freeze([
    Object.freeze({
      refId: 1,
      backendNodeId: 1,
      frameProvenance: "page",
      loc,
    }),
  ]);
  const native = Object.freeze({ snapshotVersion: 2, content, refs });
  globalThis.ego = {
    async snapshot(options) {
      calls.push(options);
      return native;
    },
  };

  try {
    const result = await snapshot({ scope: "full_page" });
    assert.deepEqual(calls, [{ scope: "full_page" }]);
    assert.equal(result, native);
    assert.equal(result.content, content);
    assert.equal(result.refs, refs);
  } finally {
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("snapshotText forwards a subtree root to the native snapshot", async () => {
  const previous = globalThis.ego;
  const calls = [];
  globalThis.ego = {
    async snapshot(options) {
      calls.push(options);
      return { content: "button [ref=21]", refs: [] };
    },
  };

  try {
    assert.equal(
      await snapshotText({ scope: "subtree", root: 21 }),
      "button [ref=21]",
    );
    assert.deepEqual(calls, [
      {
        scope: "subtree",
        root: 21,
        includeActionMarks: true,
        includeStableLocator: true,
      },
    ]);
  } finally {
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("snapshotText keeps the internal frameId option off the v1 surface", async () => {
  const previous = globalThis.ego;
  const calls = [];
  globalThis.ego = {
    async snapshot(options) {
      calls.push(options);
      return { content: "button [ref=1]", refs: [] };
    },
  };

  try {
    await snapshotText({ scope: "subtree", root: 8, frameId: "frame-child" });
    assert.deepEqual(calls, [
      {
        scope: "subtree",
        root: 8,
        includeActionMarks: true,
        includeStableLocator: true,
      },
    ]);
  } finally {
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("captureScreenshot fails fast while a native dialog is pending", async () => {
  const writes = [];
  const restore = setOverrides({
    async writeFile(path, data) {
      writes.push({ path, data });
    },
  });
  try {
    await withCdpRuntime(async ({ runtime, sent }) => {
      await browserCdp("Runtime.evaluate", { expression: "document.title" });
      runtime.emit("Page.javascriptDialogOpening", {
        type: "alert",
        message: "Blocked",
        url: "https://example.com/",
      });
      sent.length = 0;

      // Chromium does not answer Page.captureScreenshot until the dialog
      // closes, so the capture must not be attempted at all.
      await assert.rejects(
        () => captureScreenshot("/tmp/ego-browser-dialog-shot.png"),
        (error) => {
          assert.equal(error.code, "EGO_PAGE_DIALOG_OPENED");
          assert.match(error.message, /page\.dismissDialog\(\)/);
          return true;
        },
      );
      assert.equal(
        sent.some(
          (request) =>
            request.method === "Runtime.evaluate" ||
            request.method === "Page.captureScreenshot",
        ),
        false,
      );
    });
  } finally {
    restore();
  }

  assert.equal(writes.length, 0);
});

test("captureScreenshot clips the currently visible scrolled viewport", async () => {
  const restore = setOverrides({
    async writeFile() {},
  });
  try {
    await withCdpRuntime(async ({ sent }) => {
      await captureScreenshot("/tmp/ego-browser-scrolled-shot.png");

      const screenshot = sent.find(
        (request) => request.method === "Page.captureScreenshot",
      );
      assert.deepEqual(screenshot.params, {
        format: "png",
        captureBeyondViewport: false,
        clip: {
          x: 24,
          y: 1200,
          width: 800,
          height: 600,
          scale: 0.5,
        },
      });
    });
  } finally {
    restore();
  }
});

test("captureScreenshot keeps CSS-pixel sizing when scale is explicit", async () => {
  const restore = setOverrides({
    async writeFile() {},
  });
  try {
    await withCdpRuntime(async ({ sent }) => {
      await captureScreenshot("/tmp/ego-browser-css-shot.png", {
        scale: "css",
      });

      assert.equal(
        sent.some((request) => request.method === "Runtime.evaluate"),
        true,
      );
      const screenshot = sent.find(
        (request) => request.method === "Page.captureScreenshot",
      );
      assert.equal(screenshot.params.clip.scale, 0.5);
    });
  } finally {
    restore();
  }
});

test("screenshot clips preserve CLI document coordinates and use the MCP viewport by default", async () => {
  const clip = { x: 45, y: 30, width: 220, height: 135 };
  const viewport = { ...clip, x: 69, y: 1230, scale: 0.5 };
  const document = { ...clip, scale: 0.5 };
  const restore = setOverrides({ async writeFile() {} });
  try {
    await withCdpRuntime(async ({ sent }) => {
      async function check(options, expectedClip, beyond) {
        sent.length = 0;
        await captureScreenshotForSession(
          "/tmp/ego-clip.png",
          options,
          "session-1",
        );
        const commands = sent.filter(({ method }) =>
          [
            "Runtime.evaluate",
            "Page.getLayoutMetrics",
            "Page.captureScreenshot",
          ].includes(method),
        );
        assert.deepEqual(
          commands.map(({ method, sessionId }) => [method, sessionId]),
          [
            ["Runtime.evaluate", "session-1"],
            ["Page.getLayoutMetrics", "session-1"],
            ["Page.captureScreenshot", "session-1"],
          ],
        );
        assert.deepEqual(commands[2].params, {
          format: "png",
          captureBeyondViewport: beyond,
          clip: expectedClip,
        });
      }
      await check({ clip }, document, true);
      await check({ clip: { ...clip, origin: "viewport" } }, viewport, false);
      setMcpMode(true);
      enterMcpRound(1);
      await check({ clip }, viewport, false);
      await check({ clip: { ...clip, origin: "document" } }, document, true);
      await check({ clip, full: true }, document, true);
      await check(
        { clip: { ...clip, origin: "viewport" }, full: true },
        viewport,
        true,
      );
      await check(
        { clip: { ...clip, height: 580 } },
        { ...viewport, height: 580 },
        true,
      );
      await check({ clip, raw: true }, { ...viewport, scale: 1 }, false);
      await check({ clip, raw: true, scale: "css" }, viewport, false);
      await check(
        { clip: { ...clip, scale: 1.5 } },
        { ...viewport, scale: 1.5 },
        false,
      );
    });
  } finally {
    leaveMcpRound();
    setMcpMode(false);
    restore();
  }
});

test("screenshot handles browser zoom and a horizontally scrolled RTL page", async () => {
  const captures = [];
  const restore = setOverrides({
    async writeFile() {},
    async cdpOverride(method, params, sessionId) {
      assert.equal(sessionId, "rtl");
      if (method === "Runtime.evaluate")
        return {
          result: { value: { dpr: 2.5, w: 760, h: 500, sx: -292, sy: 1632 } },
        };
      if (method === "Page.getLayoutMetrics")
        return {
          // The screen scale here differs from the emulated devicePixelRatio.
          layoutViewport: { pageX: 937, pageY: 2040 },
          visualViewport: { clientWidth: 950 },
          cssVisualViewport: { zoom: 1.25, clientWidth: 760 },
        };
      assert.equal(method, "Page.captureScreenshot");
      captures.push(params);
      return { data: Buffer.from("png").toString("base64") };
    },
  });
  try {
    const capture = (options) =>
      captureScreenshotForSession("/tmp/ego-zoom.png", options, "rtl");
    const clip = { origin: "viewport", x: 60, y: 20, width: 160, height: 120 };
    await capture({ clip });
    assert.deepEqual(captures[0].clip, {
      x: 1012,
      y: 2065,
      width: 200,
      height: 150,
      scale: 0.4,
    });
    assert.equal(captures[0].captureBeyondViewport, false);
    await capture({ clip: { ...clip, x: -60 }, raw: true });
    assert.deepEqual(captures[1].clip, {
      x: 862,
      y: 2065,
      width: 200,
      height: 150,
      scale: 1,
    });
    assert.equal(captures[1].captureBeyondViewport, true);
    await capture({ clip: { ...clip, origin: "document" } });
    assert.deepEqual(captures[2].clip, {
      x: 75,
      y: 25,
      width: 200,
      height: 150,
      scale: 0.4,
    });
    await assert.rejects(
      capture({ clip: { ...clip, x: -780 } }),
      /left of the document/,
    );
    assert.equal(captures.length, 3);
  } finally {
    restore();
  }
});

test("captureScreenshot rejects unsupported device scale", async () => {
  await assert.rejects(
    () =>
      captureScreenshot("/tmp/ego-browser-device-shot.png", {
        scale: "device",
      }),
    /captureScreenshot scale must be css/,
  );
});

test("captureScreenshot creates missing parent directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "ego-browser-screenshot-test-"));
  const outputPath = join(root, "nested", "screenshots", "page.png");
  try {
    await withCdpRuntime(async () => {
      assert.equal(await captureScreenshot(outputPath), outputPath);
    });
    assert.equal(await readFile(outputPath, "utf8"), "png");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("captureScreenshot without a path writes unique files to EGO_BROWSER_OUTPUT_DIR", async () => {
  const root = await mkdtemp(join(tmpdir(), "ego-browser-output-dir-test-"));
  const previous = globalThis.EGO_BROWSER_OUTPUT_DIR;
  globalThis.EGO_BROWSER_OUTPUT_DIR = root;
  try {
    await withCdpRuntime(async () => {
      const first = await captureScreenshot();
      const second = await captureScreenshot();
      assert.equal(dirname(first), root);
      assert.equal(dirname(second), root);
      assert.match(basename(first), /^ego-browser-shot-\d{6}\.png$/);
      assert.notEqual(first, second);
      assert.equal(await readFile(first, "utf8"), "png");
    });
  } finally {
    if (previous === undefined) delete globalThis.EGO_BROWSER_OUTPUT_DIR;
    else globalThis.EGO_BROWSER_OUTPUT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("captureScreenshot without a path falls back to tmpdir", async () => {
  assert.equal(globalThis.EGO_BROWSER_OUTPUT_DIR, undefined);
  const restore = setOverrides({ async writeFile() {} });
  try {
    await withCdpRuntime(async () => {
      assert.equal(dirname(await captureScreenshot()), tmpdir());
    });
  } finally {
    restore();
  }
});

test("captureScreenshot rejects a relative EGO_BROWSER_OUTPUT_DIR", async () => {
  const previous = globalThis.EGO_BROWSER_OUTPUT_DIR;
  globalThis.EGO_BROWSER_OUTPUT_DIR = "shots";
  const restore = setOverrides({ async writeFile() {} });
  try {
    await withCdpRuntime(async () => {
      await assert.rejects(
        captureScreenshot(),
        /EGO_BROWSER_OUTPUT_DIR must be an absolute directory path/,
      );
    });
  } finally {
    restore();
    if (previous === undefined) delete globalThis.EGO_BROWSER_OUTPUT_DIR;
    else globalThis.EGO_BROWSER_OUTPUT_DIR = previous;
  }
});

test("elementCenter finds a role locator in a same-process iframe after a top-document miss", async () => {
  const calls = [];
  const button = {
    nodeId: "2",
    ignored: false,
    role: { value: "button" },
    name: { value: "Framed" },
    backendDOMNodeId: 7,
  };
  const restore = setOverrides({
    cdpOverride(method, params, sessionId) {
      calls.push({ method, params, sessionId });
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: params.frameId === "child-frame" ? [button] : [] };
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "main-frame" },
            childFrames: [{ frame: { id: "child-frame" } }],
          },
        };
      }
      if (method === "Target.getTargets") return { targetInfos: [] };
      if (method === "DOM.getBoxModel") {
        assert.equal(params.backendNodeId, 7);
        return { model: { content: [10, 20, 50, 20, 50, 40, 10, 40] } };
      }
      return {};
    },
  });
  try {
    const point = await elementCenter("loc=role:button[name='Framed']");
    assert.equal(point.x, 30);
    assert.equal(point.y, 30);
  } finally {
    restore();
  }
  assert.deepEqual(
    calls
      .filter((call) => call.method === "Accessibility.getFullAXTree")
      .map((call) => call.params.frameId ?? null),
    [null, null, "child-frame"],
  );
});

test("elementCenter keeps a top-document miss when the Page has no iframes", async () => {
  const restore = setOverrides({
    cdpOverride(method) {
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "main-frame" } } };
      }
      if (method === "Target.getTargets") return { targetInfos: [] };
      return {};
    },
  });
  try {
    await assert.rejects(
      () => elementCenter("loc=role:button[name='Missing']"),
      /matched 0 elements/,
    );
  } finally {
    restore();
  }
});

test("elementCenter does not search an out-of-process iframe through the Page session", async () => {
  const axFrameIds = [];
  const restore = setOverrides({
    cdpOverride(method, params) {
      if (method === "Accessibility.getFullAXTree") {
        axFrameIds.push(params.frameId ?? null);
        return { nodes: [] };
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "main-frame" },
            childFrames: [
              {
                frame: { id: "oopif-frame" },
                childFrames: [{ frame: { id: "oopif-child" } }],
              },
              { frame: { id: "same-process-frame" } },
            ],
          },
        };
      }
      if (method === "Target.getTargets") {
        return {
          targetInfos: [{ type: "iframe", targetId: "oopif-frame" }],
        };
      }
      return {};
    },
  });
  try {
    await assert.rejects(
      () => elementCenter("loc=role:button[name='Missing']"),
      /matched 0 elements/,
    );
  } finally {
    restore();
  }
  assert.deepEqual(axFrameIds, [null, null, "same-process-frame"]);
});
