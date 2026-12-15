import assert from "node:assert/strict";
import test from "node:test";
import { installEgoSdk } from "../dist/src/index.js";
import { markHardStop } from "../dist/src/output-sink.js";

test("embedded REPL flushes before host completion and isolates late output", async (t) => {
  let output = "";
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (chunk, ...args) => {
    // node:test also sends binary test events through stdout.
    if (typeof chunk !== "string") return write(chunk, ...args);
    output += chunk;
    return true;
  });
  const host = {
    __egoEvaluateReplScript(run) {
      return run(this);
    },
    __egoCompleteReplEvaluation(tag) {
      assert.equal(this, host);
      const value = output;
      output = "";
      return [tag, value];
    },
  };
  installEgoSdk(host);
  const wrapper = host.__egoEvaluateReplScript;
  installEgoSdk(host);
  assert.equal(host.__egoEvaluateReplScript, wrapper);
  const run = host.__egoEvaluateReplScript.bind(host);
  const complete = host.__egoCompleteReplEvaluation.bind(host);

  let late;
  assert.equal(
    run((target) => {
      target.console.log("one");
      target.cliLog("two");
      target.console.error("three");
      late = new Promise((resolve) =>
        setImmediate(() => {
          target.console.log("late");
          resolve();
        }),
      );
      return 42;
    }),
    42,
  );
  assert.equal(output, "");
  assert.deepEqual(complete(1), [1, "one\ntwo\n[error] three\n"]);
  await late;
  assert.equal(output, "late\n");
  output = "";

  run(({ console }) => {
    late = new Promise((resolve) =>
      setImmediate(() => {
        console.log("previous");
        resolve();
      }),
    );
  });
  assert.deepEqual(complete(2), [2, ""]);
  await run(async ({ console }) => {
    await late;
    console.log("discard");
    markHardStop("stop");
    markHardStop("repeat");
  });
  assert.deepEqual(complete(3), [3, "previous\nstop\n"]);
  assert.throws(
    () =>
      run(({ console }) => {
        console.warn("before");
        throw Error("sync");
      }),
    /sync/,
  );
  assert.deepEqual(complete(4), [4, "[warn] before\n"]);
  await assert.rejects(
    run(async ({ console }) => {
      console.log("discard");
      markHardStop("blocked");
      throw Error("blocked");
    }),
    /blocked/,
  );
  assert.deepEqual(complete(5), [5, ""]);
  run(({ console }) => console.log("recovered"));
  assert.deepEqual(complete(6), [6, "recovered\n"]);
});
