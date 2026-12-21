import test from "node:test";
import assert from "node:assert/strict";

import { clickInPage, fillInPage } from "../dist/src/driver/page-actions.js";
import { HIT_TARGET_HELPERS } from "../dist/src/driver/action-target.js";
import { RefMap } from "../dist/src/ref-map.js";

/**
 * Services for a top-level raw-selector click: the strict resolver counts and
 * resolves the selector with Runtime.evaluate, the action point comes from the
 * expression that settles layout, and every other page call answers `respond`.
 */
function topLevelClickServices({
  respond = () => ({ ok: true }),
  point = { x: 10, y: 20 },
} = {}) {
  const calls = [];
  const services = {
    calls,
    async cdp(method, params = {}, sessionId) {
      calls.push([method, params, sessionId]);
      if (method === "Runtime.evaluate") {
        return params.returnByValue === false
          ? { result: { objectId: "button-1" } }
          : { result: { value: 1 } };
      }
      if (method === "Runtime.callFunctionOn") {
        const value = params.functionDeclaration.includes("setTimeout(finish")
          ? point
          : respond(params);
        return { result: { value } };
      }
      return {};
    },
    async showAgentMousePosition() {},
    async showAgentTaskState() {},
    async sleep() {},
  };
  return services;
}

function actionSequence(calls) {
  return calls
    .filter(([method]) => method !== "Runtime.evaluate")
    .map(([method, params]) =>
      method === "Input.dispatchMouseEvent"
        ? `${method}:${params.type}`
        : method,
    );
}

function pageCalls(calls) {
  return calls
    .filter(([method]) => method === "Runtime.callFunctionOn")
    .map(([, params]) => params.functionDeclaration);
}

test("Page click validates a top-level target once before the move and once before the press", async () => {
  const services = topLevelClickServices();

  await clickInPage(services, "session:page", new RefMap(), "#button");

  assert.deepEqual(actionSequence(services.calls), [
    "Runtime.callFunctionOn",
    "Input.dispatchMouseEvent:mouseMoved",
    "Runtime.callFunctionOn",
    "Input.dispatchMouseEvent:mousePressed",
    "Input.dispatchMouseEvent:mouseReleased",
    "Runtime.releaseObject",
  ]);
  const [pointCheck, pressCheck] = pageCalls(services.calls);
  for (const check of [pointCheck, pressCheck]) {
    assert.match(
      check,
      /isActionTargetDisabled\(this\)/,
      "each page call verifies the enabled state",
    );
    assert.match(
      check,
      /interceptingElementAtPoint\(this, point\)/,
      "each page call verifies the hit target",
    );
  }
  assert.match(pointCheck, /setTimeout\(finish, 100\)/);
  assert.doesNotMatch(
    pressCheck,
    /setTimeout\(finish, 100\)/,
    "the pre-press recheck does not wait for layout again",
  );
  const pressEvents = services.calls.filter(
    ([method, params]) =>
      method === "Input.dispatchMouseEvent" && params.type !== "mouseMoved",
  );
  assert(
    pressEvents.every(([, params]) => params.x === 10 && params.y === 20),
    "press and release use the resolved action point",
  );
});

test("Page click hit-tests the caller's position while resolving the target", async () => {
  const resolverChecks = (calls) =>
    calls
      .filter(
        ([method, params]) =>
          method === "Runtime.evaluate" &&
          params.expression.includes(
            "interceptingElementAtPoint(element, point)",
          ),
      )
      .map(([, params]) => params.expression);

  const offset = topLevelClickServices();
  await clickInPage(offset, "session:page", new RefMap(), "#button", {
    position: { x: 20, y: 40 },
  });
  const offsetChecks = resolverChecks(offset.calls);
  assert(offsetChecks.length > 0);
  for (const check of offsetChecks) {
    assert.match(
      check,
      /const point = \(\{ x: rect\.x \+ 20, y: rect\.y \+ 40 \}\);/,
      "the resolver checks the point the click will use",
    );
  }

  const automatic = topLevelClickServices();
  await clickInPage(automatic, "session:page", new RefMap(), "#button");
  const automaticChecks = resolverChecks(automatic.calls);
  assert(automaticChecks.length > 0);
  for (const check of automaticChecks) {
    assert.match(check, /const point = actionPointForElement\(element\);/);
  }

  const forced = topLevelClickServices();
  await clickInPage(forced, "session:page", new RefMap(), "#button", {
    position: { x: 20, y: 40 },
    force: true,
  });
  for (const check of resolverChecks(forced.calls)) {
    assert.match(
      check,
      /if \(!false\) return true;/,
      "a forced click is still resolved without a hit test",
    );
    assert.doesNotMatch(check, /rect\.x \+ 20/);
  }

  await assert.rejects(
    () =>
      clickInPage(
        topLevelClickServices(),
        "session:page",
        new RefMap(),
        "#button",
        {
          position: { x: Number.NaN, y: 40 },
        },
      ),
    /page\.click position requires finite x and y offsets/,
  );
});

test("Page click fails before any pointer input when the element is disabled", async () => {
  const services = topLevelClickServices({
    point: { error: "element is disabled" },
  });

  await assert.rejects(
    () => clickInPage(services, "session:page", new RefMap(), "#button"),
    (error) => {
      assert.equal(error.name, "ElementResolutionError");
      assert.equal(error.kind, "transient");
      assert.equal(error.message, "page.click failed: element is disabled");
      return true;
    },
  );
  assert.equal(
    services.calls.some(([method]) => method === "Input.dispatchMouseEvent"),
    false,
  );
});

test("Page click fails closed when the pre-press recheck reports an interceptor", async () => {
  const services = topLevelClickServices({
    respond: () => ({
      error: '<div id="hover-overlay"> intercepts pointer events',
    }),
  });

  await assert.rejects(
    () => clickInPage(services, "session:page", new RefMap(), "#button"),
    (error) => {
      assert.equal(error.name, "ElementResolutionError");
      assert.equal(error.kind, "transient");
      assert.equal(
        error.message,
        'page.click failed: <div id="hover-overlay"> intercepts pointer events',
      );
      return true;
    },
  );
  assert.deepEqual(
    actionSequence(services.calls),
    [
      "Runtime.callFunctionOn",
      "Input.dispatchMouseEvent:mouseMoved",
      "Runtime.callFunctionOn",
      "Runtime.releaseObject",
    ],
    "the pointer moved but no press reached the page",
  );
});

test("Page click force skips the hit test but still rejects a disabled element", async () => {
  const services = topLevelClickServices();

  await clickInPage(services, "session:page", new RefMap(), "#button", {
    force: true,
  });

  for (const check of pageCalls(services.calls)) {
    assert.match(check, /isActionTargetDisabled\(this\)/);
    assert.doesNotMatch(check, /elementsFromPoint/);
  }
  assert.equal(
    services.calls.filter(
      ([method, params]) =>
        method === "Input.dispatchMouseEvent" && params.type === "mousePressed",
    ).length,
    1,
  );
});

test("Page click rechecks the target before every press of a multi-click", async () => {
  const services = topLevelClickServices();

  await clickInPage(services, "session:page", new RefMap(), "#button", {
    clickCount: 2,
  });

  assert.deepEqual(actionSequence(services.calls), [
    "Runtime.callFunctionOn",
    "Input.dispatchMouseEvent:mouseMoved",
    "Runtime.callFunctionOn",
    "Input.dispatchMouseEvent:mousePressed",
    "Input.dispatchMouseEvent:mouseReleased",
    "Runtime.callFunctionOn",
    "Input.dispatchMouseEvent:mousePressed",
    "Input.dispatchMouseEvent:mouseReleased",
    "Runtime.releaseObject",
  ]);
  const presses = services.calls
    .filter(
      ([method, params]) =>
        method === "Input.dispatchMouseEvent" && params.type === "mousePressed",
    )
    .map(([, params]) => params.clickCount);
  assert.deepEqual(presses, [1, 2]);
});

test("Page click translates same-process iframe coordinates to the Page viewport", async () => {
  const calls = [];
  const states = [];
  const services = {
    async cdp(method, params = {}, sessionId) {
      calls.push([method, params, sessionId]);
      if (method === "Accessibility.getFullAXTree") {
        return params.frameId === "frame-child"
          ? {
              nodes: [
                {
                  role: { value: "button" },
                  name: { value: "Run iframe action" },
                  backendDOMNodeId: 21,
                },
              ],
            }
          : { nodes: [] };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "iframe-button" } };
      }
      if (method === "Runtime.callFunctionOn") {
        if (params.functionDeclaration.includes("actionable: false")) {
          return { result: { value: { actionable: true } } };
        }
        return params.functionDeclaration.includes("getBoundingClientRect")
          ? { result: { value: { x: 10, y: 20 } } }
          : { result: { value: { ok: true } } };
      }
      if (method === "DOM.getFrameOwner") {
        return { backendNodeId: 90 };
      }
      if (method === "DOM.getBoxModel") {
        const callCount = calls.filter(
          ([calledMethod]) => calledMethod === "DOM.getBoxModel",
        ).length;
        const y = callCount === 1 ? 200 : 219;
        return {
          model: { content: [100, y, 300, y, 300, y + 200, 100, y + 200] },
        };
      }
      return {};
    },
    async showAgentMousePosition() {},
    async showAgentTaskState(state) {
      states.push(state);
    },
    async sleep() {},
  };

  await clickInPage(
    services,
    "session:page",
    new RefMap(),
    'loc=role:button[name="Run iframe action"]',
    {},
    0,
    new Map([["frame-child", "session:page"]]),
  );

  const pointerEvents = calls
    .filter(([method]) => method === "Input.dispatchMouseEvent")
    .map(([, params]) => params);
  assert.equal(pointerEvents.length, 4);
  assert(
    pointerEvents[0].x === 110 && pointerEvents[0].y === 220,
    "the initial move uses the first top-level Page coordinates",
  );
  assert(
    pointerEvents.slice(1).every(({ x, y }) => x === 110 && y === 239),
    "the press uses coordinates translated again after the pointer move",
  );
  const hitTest = calls.find(
    ([method, params]) =>
      method === "Runtime.callFunctionOn" &&
      params.functionDeclaration.includes("isConnected"),
  );
  assert.match(
    hitTest[1].functionDeclaration,
    /elementsFromPoint\(point\.x, point\.y\)/,
    "the iframe-local actionability check uses its own document",
  );
  const moveIndex = calls.findLastIndex(
    ([method, params]) =>
      method === "Input.dispatchMouseEvent" && params.type === "mouseMoved",
  );
  const initialMoveIndex = calls.findIndex(
    ([method, params]) =>
      method === "Input.dispatchMouseEvent" && params.type === "mouseMoved",
  );
  const pressIndex = calls.findIndex(
    ([method, params]) =>
      method === "Input.dispatchMouseEvent" && params.type === "mousePressed",
  );
  assert(
    calls
      .slice(initialMoveIndex + 1, moveIndex)
      .some(
        ([method, params]) =>
          method === "Runtime.callFunctionOn" &&
          params.functionDeclaration.includes("elementsFromPoint"),
      ),
    "iframe clicks recheck the frame-local hit target after the initial pointer move",
  );
  assert.equal(
    calls
      .slice(moveIndex + 1, pressIndex)
      .some(([method]) => method === "Runtime.callFunctionOn"),
    false,
    "same-process iframe input keeps mouseMoved and mousePressed contiguous",
  );
  assert.deepEqual(states, ["Clicking element"]);
});

test("Page click keeps raw-selector OOPIF input local but renders its cursor in the Page viewport", async () => {
  const calls = [];
  const cursorPoints = [];
  const services = {
    async cdp(method, params = {}, sessionId) {
      calls.push([method, params, sessionId]);
      if (method === "Accessibility.getFullAXTree") {
        return sessionId === "session:frame"
          ? {
              nodes: [
                {
                  role: { value: "button" },
                  name: { value: "Run OOPIF action" },
                  backendDOMNodeId: 21,
                },
              ],
            }
          : { nodes: [] };
      }
      if (method === "Runtime.evaluate") {
        if (params.returnByValue === false) {
          return sessionId === "session:frame"
            ? { result: { objectId: "iframe-button" } }
            : { result: {} };
        }
        return {
          result: {
            value: sessionId === "session:frame" ? 1 : 0,
          },
        };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "iframe-button" } };
      }
      if (method === "Runtime.callFunctionOn") {
        if (params.functionDeclaration.includes("actionable: false")) {
          return { result: { value: { actionable: true } } };
        }
        return params.functionDeclaration.includes("getBoundingClientRect")
          ? { result: { value: { x: 10, y: 20 } } }
          : { result: { value: { ok: true } } };
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "frame-page" },
            childFrames: [{ frame: { id: "frame-child" } }],
          },
        };
      }
      if (method === "DOM.getFrameOwner") {
        assert.equal(sessionId, "session:page");
        assert.equal(params.frameId, "frame-child");
        return { backendNodeId: 90 };
      }
      if (method === "DOM.getBoxModel") {
        assert.equal(sessionId, "session:page");
        return {
          model: { content: [100, 200, 300, 200, 300, 400, 100, 400] },
        };
      }
      return {};
    },
    async showAgentMousePosition(x, y) {
      cursorPoints.push({ x, y });
    },
    async showAgentTaskState() {},
    async sleep() {},
  };

  await clickInPage(
    services,
    "session:page",
    new RefMap(),
    "#iframe-button",
    {},
    0,
    new Map([["frame-child", "session:frame"]]),
  );

  const pointerEvents = calls
    .filter(([method]) => method === "Input.dispatchMouseEvent")
    .map(([, params, sessionId]) => ({ params, sessionId }));
  assert(
    pointerEvents.every(
      ({ params, sessionId }) =>
        sessionId === "session:frame" && params.x === 10 && params.y === 20,
    ),
    "OOPIF input stays in the child target's local viewport",
  );
  assert.deepEqual(cursorPoints, [{ x: 110, y: 220 }]);
});

test("Page click renders an OOPIF cursor when FrameTree omits its ancestor iframe", async () => {
  const calls = [];
  const cursorPoints = [];
  const services = {
    async cdp(method, params = {}, sessionId) {
      calls.push([method, params, sessionId]);
      if (method === "Accessibility.getFullAXTree") {
        return sessionId === "session:map"
          ? {
              nodes: [
                {
                  role: { value: "button" },
                  name: { value: "Run nested OOPIF action" },
                  backendDOMNodeId: 21,
                },
              ],
            }
          : { nodes: [] };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "iframe-button" } };
      }
      if (method === "Runtime.callFunctionOn") {
        if (params.functionDeclaration.includes("actionable: false")) {
          return { result: { value: { actionable: true } } };
        }
        return params.functionDeclaration.includes("getBoundingClientRect")
          ? { result: { value: { x: 10, y: 20 } } }
          : { result: { value: { ok: true } } };
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "frame-page" },
          },
        };
      }
      if (method === "DOM.getFrameOwner") {
        if (params.frameId === "frame-map") {
          assert.equal(sessionId, "session:runner");
          return { backendNodeId: 90 };
        }
        if (params.frameId === "frame-demo") {
          assert.equal(sessionId, "session:page");
          return { backendNodeId: 91 };
        }
        throw new Error(`unexpected frame owner ${params.frameId}`);
      }
      if (method === "DOM.getBoxModel") {
        const [x, y] = params.backendNodeId === 90 ? [100, 200] : [300, 400];
        return {
          model: { content: [x, y, x + 200, y, x + 200, y + 200, x, y + 200] },
        };
      }
      return {};
    },
    async showAgentMousePosition(x, y) {
      cursorPoints.push({ x, y });
    },
    async showAgentTaskState() {},
    async sleep() {},
  };

  const iframeSessions = new Map([
    ["frame-demo", "session:runner"],
    ["frame-map", "session:map"],
  ]);
  iframeSessions.parentFrameIds = new Map([
    ["frame-demo", "frame-page"],
    ["frame-map", "frame-demo"],
  ]);

  await clickInPage(
    services,
    "session:page",
    new RefMap(),
    'loc=role:button[name="Run nested OOPIF action"]',
    {},
    0,
    iframeSessions,
  );

  const pointerEvents = calls
    .filter(([method]) => method === "Input.dispatchMouseEvent")
    .map(([, params, sessionId]) => ({ params, sessionId }));
  assert(
    pointerEvents.every(
      ({ params, sessionId }) =>
        sessionId === "session:map" && params.x === 10 && params.y === 20,
    ),
    "OOPIF input stays in the child target's local viewport",
  );
  assert.deepEqual(cursorPoints, [{ x: 410, y: 620 }]);
});

test("hit test allows clicks between a label and its associated control", () => {
  function makeNode({
    tagName,
    parentElement = null,
    control = null,
    attrs = {},
    root,
  }) {
    return {
      tagName,
      parentElement,
      control,
      hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attrs, name),
      getAttribute: (name) => attrs[name] ?? null,
      getRootNode: () => root,
    };
  }

  function runHitTest(target, hitElement) {
    const root = {
      nodeType: 9,
      elementsFromPoint: () => [hitElement],
      elementFromPoint: () => hitElement,
    };
    const attachRoot = (node) => {
      for (let cur = node; cur; cur = cur.parentElement)
        cur.getRootNode = () => root;
    };
    attachRoot(target);
    attachRoot(hitElement);
    const fn = new Function(
      "target",
      "point",
      "document",
      `${HIT_TARGET_HELPERS}\nreturn interceptingElementAtPoint(target, point);`,
    );
    return fn(
      target,
      { x: 10, y: 10 },
      { documentElement: { tagName: "HTML" } },
    );
  }

  // Case 1: custom styled <span> inside <label for="sky"> covering <input id="sky">
  const radio = makeNode({ tagName: "INPUT" });
  const label = makeNode({ tagName: "LABEL", control: radio });
  const span = makeNode({ tagName: "SPAN", parentElement: label });
  assert.equal(runHitTest(radio, span), null);

  // Case 2: clicking <label for="r35"> when <input id="r35"> sits over it
  const input = makeNode({ tagName: "INPUT" });
  const forLabel = makeNode({ tagName: "LABEL", control: input });
  assert.equal(runHitTest(forLabel, input), null);

  // Case 3: <a href="/terms"> inside <label> still intercepts clicking the checkbox
  const checkbox = makeNode({ tagName: "INPUT" });
  const termsLabel = makeNode({ tagName: "LABEL", control: checkbox });
  const termsLink = makeNode({
    tagName: "A",
    parentElement: termsLabel,
    attrs: { href: "/terms" },
  });
  const linkSpan = makeNode({ tagName: "SPAN", parentElement: termsLink });
  assert.equal(runHitTest(checkbox, termsLink), termsLink);
  assert.equal(runHitTest(checkbox, linkSpan), linkSpan);

  // Case 4: unrelated label or overlay still intercepts
  const otherRadio = makeNode({ tagName: "INPUT" });
  const otherLabel = makeNode({ tagName: "LABEL", control: otherRadio });
  assert.equal(runHitTest(radio, otherLabel), otherLabel);
  const overlay = makeNode({ tagName: "DIV" });
  assert.equal(runHitTest(radio, overlay), overlay);
});

test("Page click surfaces rect and viewport diagnostics on visibility failures", async () => {
  const zeroSized = topLevelClickServices({
    point: {
      error: "element is not visible",
      layout: {
        rect: { x: 12, y: 34, width: 0, height: 0 },
        viewport: { width: 1280, height: 720 },
      },
    },
  });
  await assert.rejects(
    () => clickInPage(zeroSized, "session:page", new RefMap(), "#button"),
    /page\.click failed: element is not visible \(rect 0x0 at 12,34; viewport 1280x720\)/,
  );

  const stuckOffscreen = topLevelClickServices({
    point: {
      scroll: { x: 80, y: 300, deltaX: 0, deltaY: 600 },
      layout: {
        rect: { x: 40, y: 1480, width: 120, height: 36 },
        viewport: { width: 1280, height: 720 },
      },
    },
  });
  await assert.rejects(
    () => clickInPage(stuckOffscreen, "session:page", new RefMap(), "#button"),
    /page\.click failed: element is not visible in the viewport \(rect 120x36 at 40,1480; viewport 1280x720\)/,
  );
});

/**
 * A date/range/color style input for the fill preparation to run against,
 * with the own-property "value" tracker React installs on controlled inputs:
 * `onChange` counts input events that carry a value the tracker has not seen.
 */
function trackedDirectInput(type, initialValue, sanitize = (value) => value) {
  let domValue = initialValue;
  const stats = { tracked: initialValue, onChange: 0, events: [] };
  class FakeHTMLInputElement {
    get value() {
      return domValue;
    }
    set value(next) {
      domValue = sanitize(String(next));
    }
  }
  const native = Object.getOwnPropertyDescriptor(
    FakeHTMLInputElement.prototype,
    "value",
  );
  const element = Object.assign(new FakeHTMLInputElement(), {
    isConnected: true,
    nodeName: "INPUT",
    type,
    readOnly: false,
    disabled: false,
    ownerDocument: {
      defaultView: {
        innerWidth: 1280,
        innerHeight: 720,
        HTMLInputElement: FakeHTMLInputElement,
        getComputedStyle: () => ({ visibility: "visible", display: "block" }),
      },
    },
    getBoundingClientRect: () => ({
      left: 10,
      top: 10,
      right: 110,
      bottom: 40,
      width: 100,
      height: 30,
    }),
    focus() {},
    matches: () => false,
    closest: () => null,
    getAttribute: () => null,
    dispatchEvent(event) {
      stats.events.push(event.type);
      if (event.type === "input" && element.value !== stats.tracked) {
        stats.tracked = element.value;
        stats.onChange += 1;
      }
      return true;
    },
  });
  Object.defineProperty(element, "value", {
    configurable: true,
    get() {
      return native.get.call(this);
    },
    set(next) {
      stats.tracked = String(next);
      native.set.call(this, next);
    },
  });
  return { element, stats, value: () => domValue };
}

/** Run page.fill with its in-page preparation applied to `element`. */
async function fillDirectInput(element, value) {
  const services = {
    async cdp(method, params = {}) {
      if (method === "Runtime.evaluate") {
        return params.returnByValue === false
          ? { result: { objectId: "input-1" } }
          : { result: { value: 1 } };
      }
      if (method !== "Runtime.callFunctionOn") return {};
      if (params.returnByValue === false) {
        return { result: { objectId: "input-1" } };
      }
      if (params.functionDeclaration.includes("function fillPreparation")) {
        const prepare = new Function(
          `return (${params.functionDeclaration});`,
        )();
        const args = params.arguments.map((argument) => argument.value);
        return { result: { value: prepare.apply(element, args) } };
      }
      return { result: { value: { x: 10, y: 20, ok: true } } };
    },
    async showAgentMousePosition() {},
    async showAgentTaskState() {},
    async sleep() {},
  };
  await fillInPage(services, "session:page", new RefMap(), "#target", value);
}

test("Page fill on a date input reaches a React-style value tracker", async () => {
  const input = trackedDirectInput("date", "2026-01-01");
  await fillDirectInput(input.element, "2026-06-15");
  assert.equal(input.value(), "2026-06-15");
  assert.deepEqual(input.stats, {
    tracked: "2026-06-15",
    onChange: 1,
    events: ["input", "change"],
  });
});

test("Page fill accepts a color the browser lowercases", async () => {
  const input = trackedDirectInput("color", "#000000", (value) =>
    /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : "#000000",
  );
  await fillDirectInput(input.element, "#FF00AA");
  assert.equal(input.value(), "#ff00aa");
  assert.equal(input.stats.onChange, 1);
});

test("Page fill restores a direct input when the browser rejects the value", async () => {
  const input = trackedDirectInput("range", "10", (value) =>
    String(Math.min(100, Number(value))),
  );
  await assert.rejects(
    () => fillDirectInput(input.element, "150"),
    /page\.fill failed: malformed value: input\[type=range\] does not accept "150"/,
  );
  assert.equal(input.value(), "10");
  assert.deepEqual(input.stats, { tracked: "10", onChange: 0, events: [] });
});
