import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  bufferOutput,
  installLifecycleFlush,
  markHardStop,
  registerRoundFinalizer,
} from "../dist/src/output-sink.js";
import {
  recordRoundSpaceStatus,
  touchRoundSpace,
} from "../dist/src/round-status.js";

const host = new EventEmitter();
const chunks = [];
const stdout = { write: (chunk) => chunks.push(chunk) };
installLifecycleFlush(stdout, host);
// The host can invoke the end listener outside the script's async context.
const end = AsyncResource.bind(host.listeners("ego:script-end")[0]);

test("a late status refresh cannot flush or change the next script's output", async () => {
  const refresh = Promise.withResolvers();
  host.emit("ego:script-start", { id: 1 });
  touchRoundSpace(7, "demo", () => refresh.promise);
  const first = end({ id: 1, thrown: false });

  // The host stopped waiting. Resume the old refresh between two new writes.
  stdout.write("first script's implicit value");
  host.emit("ego:script-start", { id: 2 });
  touchRoundSpace(7, "demo");
  recordRoundSpaceStatus(7, { state: "ready", pages: [] });
  bufferOutput("before\n");
  refresh.resolve({ state: "closed", pages: [] });
  await first;
  assert.deepEqual(chunks, []);
  stdout.write("explicit\n");
  bufferOutput("after\n");
  await end({ id: 2, thrown: false });
  stdout.write("second script's implicit value");
  assert.equal(chunks.join(""), 'explicit\nbefore\nafter\n[7 "demo" ready]\n');
});

test("a pending hint cannot suppress the next script's hard stop", async () => {
  chunks.length = 0;
  const started = Promise.withResolvers();
  const hint = Promise.withResolvers();
  host.emit("ego:script-start", { id: 3 });
  registerRoundFinalizer(() => {
    started.resolve();
    return hint.promise;
  });
  const third = end({ id: 3, thrown: false });
  await started.promise;

  host.emit("ego:script-start", { id: 4 });
  bufferOutput("private\n");
  markHardStop("paused");
  let committed = false;
  hint.resolve({
    text: "old",
    commit() {
      committed = true;
    },
  });
  await third;
  assert.equal(committed, false);
  await end({ id: 4, thrown: false });
  assert.deepEqual(chunks, ["paused\n"]);
});
