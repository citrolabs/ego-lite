import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";

import {
  bufferOutput,
  installLifecycleFlush,
  markHardStop,
  resetSink,
} from "../dist/src/output-sink.js";
import { touchRoundSpace } from "../dist/src/round-status.js";

test("beforeExit refreshes the round status before the SDK path flushes", async () => {
  resetSink();
  const chunks = [];
  const lifecycle = new EventEmitter();
  installLifecycleFlush(
    {
      write(chunk) {
        chunks.push(chunk);
      },
    },
    lifecycle,
  );
  bufferOutput("result\n");
  let releaseRefresh;
  touchRoundSpace(
    7,
    "research",
    () =>
      new Promise((resolve) => {
        releaseRefresh = () => {
          // The space was taken back meanwhile: this must not wipe the
          // script's output as a hard stop.
          markHardStop("the user controls this task space");
          resolve({
            state: "ready",
            pages: [
              { label: "p1", title: "Done", targetId: "t1", openedBy: "agent" },
            ],
          });
        };
      }),
  );

  lifecycle.emit("beforeExit");
  lifecycle.emit("beforeExit");
  assert.deepEqual(chunks, [], "nothing is written while the refresh runs");

  releaseRefresh();
  await new Promise((resolve) => setImmediate(resolve));
  lifecycle.emit("beforeExit");
  lifecycle.emit("exit");

  assert.equal(chunks.join(""), 'result\n[7 "research" ready: p1 "Done"]\n');
});

test("an uncaught SDK error explains an unverified space and preserves the error", () => {
  const script = `
    import { installLifecycleFlush } from "./output-sink.js";
    import { touchRoundSpace } from "./round-status.js";
    installLifecycleFlush(process.stdout);
    touchRoundSpace(7, "research", async () => ({ state: "ready", pages: [] }));
    throw new Error("click intercepted");
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      cwd: new URL("../dist/src/", import.meta.url),
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Error: click intercepted/);
  assert.equal(
    result.stdout,
    '[7 "research" unknown (status not verified before exit, check listTaskSpaces())]\n',
  );
});

test("a teardown refusal that arrives after the next program began does not stop that program", async () => {
  const { flushRound, withHardStopsSuppressed } =
    await import("../dist/src/output-sink.js");
  resetSink();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  // The previous program's teardown: its command is refused late.
  const teardown = withHardStopsSuppressed(async () => {
    await gate;
    markHardStop("the user controls this task space");
  });

  // The host stopped waiting and began the next program.
  resetSink();
  bufferOutput("next program output\n");
  release();
  await teardown;
  const chunks = [];
  const sink = { write: (chunk) => chunks.push(chunk) };
  assert.equal(flushRound(sink, false), false);
  assert.equal(chunks.join(""), "next program output\n");

  // The next program's own hard stop still counts.
  bufferOutput("business output\n");
  markHardStop("stopped for real");
  chunks.length = 0;
  assert.equal(flushRound(sink, false), true);
  assert.equal(chunks.join(""), "stopped for real\n");
});

test("a stale teardown that starts after the reset does not hide the next program's hard stop", async () => {
  const { flushRound, withHardStopsSuppressed } =
    await import("../dist/src/output-sink.js");
  // The host begins the next program: the sink is reset first, then the
  // scope the previous program left open is torn down in the background.
  resetSink();
  let finishTeardown;
  const teardown = withHardStopsSuppressed(
    () =>
      new Promise((resolve) => {
        finishTeardown = resolve;
      }),
  );
  bufferOutput("business output\n");
  // An unrelated refusal in the new program, while the teardown is pending.
  markHardStop("the user controls this task space");
  const chunks = [];
  assert.equal(
    flushRound({ write: (chunk) => chunks.push(chunk) }, false),
    true,
  );
  assert.equal(chunks.join(""), "the user controls this task space\n");
  finishTeardown();
  await teardown;
});
