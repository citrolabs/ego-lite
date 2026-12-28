import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  bufferOutput,
  endTurnAfterHandoff,
  installLifecycleFlush,
  reserveScreenshot,
} from "../dist/src/output-sink.js";
import {
  recordRoundSpaceStatus,
  touchRoundSpace,
} from "../dist/src/round-status.js";
import { isMcpTurn } from "../dist/src/session-turn.js";

const lifecycle = new EventEmitter();
let id = 0;
let stdout = "";
let stderr = "";
globalThis.__egoNodeOutputCapture = {
  clear() {
    stdout = stderr = "";
  },
  take() {
    const raw = { stdout, stderr };
    this.clear();
    return raw;
  },
};
globalThis.__egoEvaluateProgram = (file, source) => {
  globalThis.__egoNodeOutputCapture.clear();
  lifecycle.emit("ego:script-start", { id: ++id });
  return { file, source };
};
installLifecycleFlush({ write: (s) => (stdout += s) }, lifecycle, {
  write: (s) => (stderr += s),
});
const end = (thrown = false) =>
  lifecycle.listeners("ego:script-end")[0]({ id, thrown });
const done = (nonce) => `EGO_DONE ${nonce} ${process.pid}\n`;
function start(nonce) {
  const source = '"use strict";\nvar x = await page.screenshot()';
  const header = nonce ? `#!ego-js-repl-v1 ${nonce}\n` : "";
  assert.deepEqual(
    globalThis.__egoEvaluateProgram("test.js", header + source),
    {
      file: "test.js",
      source,
    },
  );
  assert.equal(isMcpTurn(), Boolean(nonce));
}

test("frame completed captures in call order before raw output, even on throw", async () => {
  const nonce = "a".repeat(32);
  start(nonce);
  stdout = "raw\n";
  stderr = "raw error\n";
  const first = reserveScreenshot(3, "p1");
  reserveScreenshot(3, "p2"); // failed before producing a PNG
  reserveScreenshot(4, "p1")("second");
  first("first");
  bufferOutput("log\n");
  await end(true);
  assert.equal(
    stdout,
    `EGO1 ${nonce} [{"type":"image","spaceId":3,"page":"p1"},{"type":"image","spaceId":4,"page":"p1"}]\nfirst\nsecond\nraw\nlog\n`,
  );
  assert.equal(stderr, done(nonce) + "raw error\n");
});

test("only script-end acknowledges a turn, before even large raw diagnostics", async () => {
  const nonce = "f".repeat(32);
  start(nonce);
  const warning = "w".repeat(2 * 1024 * 1024);
  stderr = warning;
  await end();
  assert.equal(stderr, done(nonce) + warning);
  start("e".repeat(32));
  lifecycle.emit("exit", 0);
  assert.equal(stderr, "");
});

test("handoff seals both raw streams and unfinished captures", async () => {
  const nonce = "b".repeat(32);
  start(nonce);
  const pending = reserveScreenshot(1, "p1");
  stdout = "before\n";
  stderr = "warning\n";
  assert.throws(() => endTurnAfterHandoff(1), { error_code: "EGO_HANDOFF" });
  stdout += "after";
  stderr += "after";
  pending("too late");
  await end();
  assert.equal(
    stdout,
    `EGO1 ${nonce} [{"type":"handoff","spaceId":1,"browserPid":${process.ppid}}]\nbefore\n`,
  );
  assert.equal(stderr, done(nonce) + "warning\n");
});

test("late captures and the MCP marker never leak into another turn", async () => {
  start("b".repeat(32));
  const late = reserveScreenshot(1, "p1");
  const gate = Promise.withResolvers();
  const detached = gate.promise.then(() => reserveScreenshot(1, "p2")("late"));
  await end();
  assert.equal(stdout, "");
  assert.equal(stderr, done("b".repeat(32)));
  start("c".repeat(32));
  late("late");
  gate.resolve();
  await detached;
  bufferOutput("next\n");
  await end();
  assert.equal(stdout, "next\n");
  assert.equal(stderr, done("c".repeat(32)));
  start();
  await end();
  assert.equal(stdout, "");
  assert.equal(stderr, "");
});

test("takeover discards screenshots but voluntary handoff keeps them", async () => {
  const delegated = { state: "user_control", pages: null };
  for (const handoff of [false, true]) {
    start("d".repeat(32));
    touchRoundSpace(1, "A", async () => delegated);
    reserveScreenshot(1, "p1")("png");
    if (handoff) recordRoundSpaceStatus(1, delegated);
    await end();
    if (handoff) assert.match(stdout, /\npng\n\[1 "A" user_control\]/);
    else
      assert.deepEqual(
        [stdout, stderr],
        [
          `EGO1 ${"d".repeat(32)} [{"type":"user_control","spaceId":1,"browserPid":${process.ppid}}]\n`,
          done("d".repeat(32)),
        ],
      );
  }
});
