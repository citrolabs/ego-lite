import assert from "node:assert/strict";
import test from "node:test";

import {
  ACTION_TARGET_STATE_HELPERS,
  HIT_TARGET_HELPERS,
  SCROLL_TARGET_HELPERS,
} from "../../dist/src/driver/action-target.js";

function stateHelpers() {
  return Function(`
    ${ACTION_TARGET_STATE_HELPERS}
    return { isActionTargetDisabled };
  `)();
}

function element({
  tagName = "DIV",
  parentElement = null,
  assignedSlot = null,
  rootHost = null,
  disabled = false,
  ariaDisabled,
  role,
  href = false,
  contentEditable = false,
} = {}) {
  return {
    tagName,
    parentElement,
    assignedSlot,
    disabled,
    isContentEditable: contentEditable,
    getAttribute(name) {
      if (name === "aria-disabled") return ariaDisabled ?? null;
      if (name === "role") return role ?? null;
      return null;
    },
    hasAttribute(name) {
      return name === "href" ? href : false;
    },
    getRootNode() {
      return rootHost ? { nodeType: 11, host: rootHost } : { nodeType: 9 };
    },
    matches(selector) {
      assert.equal(selector, ":disabled");
      return disabled;
    },
  };
}

test("action enabled state follows native controls and composed ARIA ancestry", () => {
  const { isActionTargetDisabled } = stateHelpers();

  const disabledButton = element({ tagName: "BUTTON", disabled: true });
  const nestedSpan = element({
    tagName: "SPAN",
    parentElement: disabledButton,
  });
  assert.equal(isActionTargetDisabled(nestedSpan), true);

  const ariaContainer = element({ ariaDisabled: " TRUE " });
  const inherited = element({
    tagName: "BUTTON",
    parentElement: ariaContainer,
  });
  assert.equal(isActionTargetDisabled(inherited), true);

  const overridden = element({
    tagName: "BUTTON",
    parentElement: ariaContainer,
    ariaDisabled: "false",
  });
  assert.equal(isActionTargetDisabled(overridden), false);

  const nativeWins = element({
    tagName: "BUTTON",
    disabled: true,
    ariaDisabled: "false",
  });
  assert.equal(isActionTargetDisabled(nativeWins), true);
});

test("action enabled state crosses shadow hosts and assigned slots", () => {
  const { isActionTargetDisabled } = stateHelpers();

  const host = element({ ariaDisabled: "true" });
  const shadowChild = element({ tagName: "BUTTON", rootHost: host });
  assert.equal(isActionTargetDisabled(shadowChild), true);

  const slot = element({ tagName: "SLOT", rootHost: host });
  const slottedChild = element({ tagName: "BUTTON", assignedSlot: slot });
  assert.equal(isActionTargetDisabled(slottedChild), true);

  const slottedOverride = element({
    tagName: "BUTTON",
    assignedSlot: slot,
    ariaDisabled: "false",
  });
  assert.equal(isActionTargetDisabled(slottedOverride), false);
});

test("action enabled state uses the nearest interactive owner for ARIA", () => {
  const { isActionTargetDisabled } = stateHelpers();

  const disabledButton = element({
    tagName: "BUTTON",
    ariaDisabled: "true",
  });
  const unsupportedOverride = element({
    tagName: "SPAN",
    parentElement: disabledButton,
    ariaDisabled: "false",
  });
  assert.equal(
    isActionTargetDisabled(unsupportedOverride),
    true,
    "aria-disabled=false on button content does not override the button",
  );

  const innerButton = element({
    parentElement: disabledButton,
    role: "button",
    ariaDisabled: "false",
  });
  const innerText = element({ tagName: "SPAN", parentElement: innerButton });
  assert.equal(
    isActionTargetDisabled(innerText),
    false,
    "a nested interactive owner can explicitly override its ancestor",
  );

  const unsupportedTarget = element({ ariaDisabled: "true" });
  assert.equal(
    isActionTargetDisabled(unsupportedTarget),
    false,
    "aria-disabled does not disable a target without a supporting role",
  );
});

test("scroll targeting recognizes an element clipped by a nested scroller", () => {
  const { scrollRequestForPoint } = Function(`
    ${SCROLL_TARGET_HELPERS}
    return { scrollRequestForPoint };
  `)();
  const body = { parentElement: null };
  const documentElement = { parentElement: null };
  const view = {
    innerWidth: 800,
    innerHeight: 600,
    getComputedStyle() {
      return { overflowX: "hidden", overflowY: "auto" };
    },
  };
  const ownerDocument = { body, documentElement, defaultView: view };
  const scroller = {
    ownerDocument,
    parentElement: body,
    scrollLeft: 0,
    scrollTop: 0,
    scrollWidth: 300,
    clientWidth: 300,
    scrollHeight: 900,
    clientHeight: 120,
    getBoundingClientRect() {
      return { left: 20, top: 100, right: 320, bottom: 220 };
    },
  };
  const target = { ownerDocument, parentElement: scroller };

  assert.deepEqual(scrollRequestForPoint(target, { x: 80, y: 700 }), {
    x: 170,
    y: 160,
    deltaX: 0,
    deltaY: 540,
  });
  assert.equal(scrollRequestForPoint(target, { x: 80, y: 160 }), null);
});

test("action targeting chooses a real inline fragment instead of the bounding-box gap", () => {
  const { actionPointForElement } = Function(`
    ${HIT_TARGET_HELPERS}
    return { actionPointForElement };
  `)();
  const target = {
    ownerDocument: {
      defaultView: { innerWidth: 800, innerHeight: 600 },
    },
    getRootNode: () => ({ nodeType: 9, elementsFromPoint: () => [target] }),
    getClientRects() {
      return [
        { left: 700, top: 100, right: 780, bottom: 120, width: 80, height: 20 },
        { left: 20, top: 140, right: 100, bottom: 160, width: 80, height: 20 },
      ];
    },
    getBoundingClientRect() {
      return {
        left: 20,
        top: 100,
        right: 780,
        bottom: 160,
        width: 760,
        height: 60,
      };
    },
  };

  assert.deepEqual(actionPointForElement(target), { x: 740, y: 110 });
});

test("a card's default point avoids independent controls but never bypasses overlays", () => {
  const { actionPointForElement, interceptingElementAtPoint } = Function(`
    ${HIT_TARGET_HELPERS}
    return { actionPointForElement, interceptingElementAtPoint };
  `)();
  const card = element();
  const nested = element({ parentElement: card, tagName: "BUTTON" });
  const icon = element({ parentElement: nested, tagName: "SVG" });
  const text = element({ parentElement: card, tagName: "SPAN" });
  card.firstElementChild = text;
  card.ownerDocument = { defaultView: { innerWidth: 400, innerHeight: 200 } };
  card.getBoundingClientRect = () => ({
    left: 0,
    right: 200,
    top: 0,
    bottom: 40,
    width: 200,
    height: 40,
  });
  const root = {
    nodeType: 9,
    elementsFromPoint: (x) => [x > 80 && x < 120 ? icon : text],
  };
  card.getRootNode = () => root;
  assert.equal(interceptingElementAtPoint(card, { x: 100, y: 20 }), nested);
  assert.equal(
    interceptingElementAtPoint(card, actionPointForElement(card)),
    null,
  );
  root.elementsFromPoint = () => [icon];
  assert.equal(
    interceptingElementAtPoint(card, actionPointForElement(card)),
    nested,
  );
  const overlay = element();
  root.elementsFromPoint = () => [overlay];
  assert.equal(
    interceptingElementAtPoint(card, actionPointForElement(card)),
    overlay,
  );
});

/** A childless 280x80 button at (8, 8); `cover(x, y)` says where it is hidden. */
function coveredButton(cover) {
  const mask = element();
  const button = element({ tagName: "BUTTON" });
  button.ownerDocument = {
    defaultView: { innerWidth: 800, innerHeight: 600 },
  };
  button.getBoundingClientRect = () => ({
    left: 8,
    right: 288,
    top: 8,
    bottom: 88,
    width: 280,
    height: 80,
  });
  const inside = (x, y) => x >= 8 && x < 288 && y >= 8 && y < 88;
  const page = element();
  button.getRootNode = () => ({
    nodeType: 9,
    elementsFromPoint: (x, y) => [
      cover(x, y) ? mask : inside(x, y) ? button : page,
    ],
  });
  return { button, mask };
}

function hitHelpers() {
  return Function(`
    ${HIT_TARGET_HELPERS}
    return { actionPointForElement, interceptingElementAtPoint };
  `)();
}

test("a default point moves off a covered center onto an exposed part of the target", () => {
  const { actionPointForElement, interceptingElementAtPoint } = hitHelpers();

  const sides = coveredButton((x) => x >= 80 && x < 200);
  assert.deepEqual(actionPointForElement(sides.button), { x: 78, y: 48 });

  // Only a narrow strip at each end is exposed: the quarter points are
  // covered, the points nearer the edges are not.
  const strips = coveredButton((x) => x >= 60 && x < 240);
  const stripPoint = actionPointForElement(strips.button);
  assert.deepEqual(stripPoint, { x: 43, y: 48 });
  assert.equal(interceptingElementAtPoint(strips.button, stripPoint), null);

  // Only one corner is exposed.
  const corner = coveredButton((x, y) => !(x < 100 && y < 40));
  assert.deepEqual(actionPointForElement(corner.button), { x: 78, y: 28 });
});

test("a fully covered target keeps its center, so the hit check names the cover", () => {
  const { actionPointForElement, interceptingElementAtPoint } = hitHelpers();
  const { button, mask } = coveredButton(() => true);

  const point = actionPointForElement(button);
  assert.deepEqual(point, { x: 148, y: 48 });
  assert.equal(interceptingElementAtPoint(button, point), mask);
});

test("a center that still has to scroll into view is not replaced", () => {
  const { actionPointForElement } = hitHelpers();
  // The lower half of the button is clipped by its scroller, so the hit test
  // at the center finds the element below the scroller.
  const { button } = coveredButton((x, y) => y >= 40);
  const body = { parentElement: null };
  const view = {
    innerWidth: 800,
    innerHeight: 600,
    getComputedStyle: () => ({ overflowX: "hidden", overflowY: "auto" }),
  };
  button.ownerDocument = { body, documentElement: {}, defaultView: view };
  button.parentElement = {
    parentElement: body,
    scrollLeft: 0,
    scrollTop: 0,
    scrollWidth: 300,
    clientWidth: 300,
    scrollHeight: 900,
    clientHeight: 40,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 300, bottom: 40 }),
  };

  assert.deepEqual(actionPointForElement(button), { x: 148, y: 48 });
});

test("elementLayoutDiagnostics rounds rect and viewport dimensions", () => {
  const { elementLayoutDiagnostics } = Function(`
    ${SCROLL_TARGET_HELPERS}
    return { elementLayoutDiagnostics };
  `)();

  assert.deepEqual(
    elementLayoutDiagnostics(
      { x: 12.4, y: 840.7, width: 119.6, height: 35.2 },
      { innerWidth: 1280, innerHeight: 720 },
    ),
    {
      rect: { x: 12, y: 841, width: 120, height: 35 },
      viewport: { width: 1280, height: 720 },
    },
  );
  assert.equal(
    elementLayoutDiagnostics(null, { innerWidth: 800, innerHeight: 600 }),
    null,
  );
});
