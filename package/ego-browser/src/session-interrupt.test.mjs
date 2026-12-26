import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { EventEmitter } from "node:events";
import test from "node:test";

import { browserCdp } from "../dist/src/browser-runtime.js";
import { invokeEgo } from "../dist/src/ego-errors.js";
import { listTaskSpaces } from "../dist/src/helpers.js";
import { NativeOperationGate } from "../dist/src/native-gate.js";
import {
  createRoundConsole,
  installLifecycleFlush,
} from "../dist/src/output-sink.js";
import {
  recordRoundSpaceStatus,
  touchRoundSpace,
} from "../dist/src/round-status.js";

const host = new EventEmitter();
let stdout = "";
let stderr = "";
installLifecycleFlush({ write: (chunk) => (stdout += chunk) }, host, {
  write: (chunk) => (stderr += chunk),
});
const end = AsyncResource.bind(host.listeners("ego:script-end")[0]);
const log = createRoundConsole();
const control = { error_code: "EGO_TASK_SPACE_USER_IN_CONTROL" };
const marker = "[ego-browser:stopped] USER_CONTROL\n";
let id = 0;
function start() {
  stdout = stderr = "";
  host.emit("ego:script-start", { id: ++id });
}

test("caught takeover stops other spaces, queued work and detached calls, not the next turn", async () => {
  const calls = [];
  const gate = new NativeOperationGate({
    selectSpace: (space) => calls.push(space),
    ensureSession: () => "session",
  });
  const next = Promise.withResolvers();
  const operate = () => gate.withSpace(2, () => calls.push("B"));
  start();
  log.log("private");
  log.warn("private");
  const late = next.promise.then(operate);
  const a = gate.withSpace(1, () =>
    invokeEgo("listTabs", () => ({ ...control, error: "manual_takeover" })),
  );
  const b = operate();
  await Promise.all([assert.rejects(a, control), assert.rejects(b, control)]);
  await assert.rejects(operate, control);
  await assert.rejects(
    invokeEgo("profiles", () => calls.push("profiles")),
    control,
  );
  log.error("private");
  await end({ id, thrown: false });
  assert.deepEqual([stdout, stderr], ["", marker]);
  start();
  next.resolve();
  await assert.rejects(late, control);
  await operate();
  log.log("ok");
  await end({ id, thrown: false });
  assert.deepEqual(calls, [1, 2, "B"]);
  assert.deepEqual([stdout, stderr], ["ok\n", ""]);
});

test("native CDP takeover stops the sending turn even outside its async context", async () => {
  const failed = AsyncResource.bind(() =>
    globalThis.ego.onSendCDPMessageError("manual_takeover", control.error_code),
  );
  let sends = 0;
  globalThis.ego = {
    sendCDPMessage() {
      sends++;
      failed();
    },
    setAgentTaskState() {
      throw new Error("do not send a probe");
    },
  };
  start();
  log.log("private");
  await assert.rejects(browserCdp("Browser.getVersion"), control);
  await assert.rejects(browserCdp("Browser.getVersion"), control);
  await end({ id, thrown: true });
  assert.equal(sends, 1);
  assert.deepEqual([stdout, stderr], ["", marker]);
});

test("a takeover discovered during refresh discards output, voluntary handoff keeps it", async () => {
  const delegated = { state: "user_control", pages: null };
  start();
  touchRoundSpace(1, "A", async () => delegated);
  log.log("private");
  await end({ id, thrown: false });
  assert.deepEqual([stdout, stderr], ["", marker]);
  start();
  touchRoundSpace(1, "A", async () => delegated);
  recordRoundSpaceStatus(1, delegated);
  log.log("handed off");
  await end({ id, thrown: false });
  assert.deepEqual(
    [stdout, stderr],
    ['handed off\n[1 "A" user_control]\n', ""],
  );
});

test("a listing only stops work for a space used in this turn", async () => {
  globalThis.ego = {
    listTaskSpaces: () => ({
      taskSpaces: [{ id: 1, ownership: "agentDelegatedToUser" }],
    }),
  };
  start();
  touchRoundSpace(2, "B");
  await listTaskSpaces();
  log.log("private");
  touchRoundSpace(1, "A");
  await listTaskSpaces();
  await assert.rejects(listTaskSpaces(), control);
  await end({ id, thrown: false });
  assert.deepEqual([stdout, stderr], ["", marker]);
});
