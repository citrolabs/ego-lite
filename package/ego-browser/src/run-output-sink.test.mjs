import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { runMain } from "../dist/src/run.js";

// A minimal native ego whose only method reports a hard stop, the same shape the real
// bindings return when the user holds (or has not handed over) the task space. The
// `listTaskSpaces` helper lifts it through invokeEgo -> buildEgoError, which is
// where the sink is told a hard stop occurred.
function hardStopEgo(
  error_code,
  error = "native wording that should never reach the agent",
) {
  return {
    calls: 0,
    async listTaskSpaces() {
      this.calls += 1;
      return {
        error,
        error_code,
      };
    },
  };
}

// A native ego whose `snapshot` REJECTS with a hard-stop code — the shape the real
// bindings use under user control (helpers.ts probeAgentControl relies on it). driver/
// observe.ts calls browserEgo().snapshot() directly, so the rejection only reaches the
// sink if snapshot() routes it through buildEgoError.
function snapshotHardStopEgo(error_code) {
  return {
    calls: 0,
    async snapshot() {
      this.calls += 1;
      const err = new Error("native wording that should never reach the agent");
      err.error_code = error_code;
      throw err;
    },
  };
}

function captureStream() {
  const chunks = [];
  return {
    write(chunk) {
      chunks.push(String(chunk));
    },
    text() {
      return chunks.join("");
    },
  };
}

async function runScript(code, ego) {
  const previous = globalThis.ego;
  if (ego === undefined) {
    delete globalThis.ego;
  } else {
    globalThis.ego = ego;
  }
  const stdout = captureStream();
  const stderr = captureStream();
  let exitCode = null;
  let error = null;
  try {
    exitCode = await runMain({
      argv: [],
      stdinText: code,
      stdout,
      stderr,
    });
  } catch (err) {
    error = err;
  } finally {
    if (previous === undefined) {
      delete globalThis.ego;
    } else {
      globalThis.ego = previous;
    }
  }
  return { exitCode, error, stdout: stdout.text(), stderr: stderr.text() };
}

test("a clean run flushes buffered cliLog output in order", async () => {
  const result = await runScript(`cliLog("one"); cliLog("two");`);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "one\ntwo\n");
});

test("help() prints its text without an explicit log", async () => {
  const result = await runScript(`help("TaskSpace.newPage");`);

  assert.equal(result.exitCode, 0);
  assert.equal(
    result.stdout,
    "TaskSpace.newPage\n\nCreate and durably label a blank Page.\n\nawait task.newPage()\n",
  );
});

test("the embedded SDK prints help() through the host cliLog and returns the text", async () => {
  const { installEgoSdk } = await import("../dist/src/index.js");
  const lines = [];
  const target = {};
  installEgoSdk(target, { cliLog: (line) => lines.push(line) });

  const text = target.help("TaskSpace.newPage");

  assert.equal(
    text,
    "TaskSpace.newPage\n\nCreate and durably label a blank Page.\n\nawait task.newPage()",
  );
  assert.deepEqual(lines, [text]);
});

test("round console sends log and info to stdout, warn and error to stderr", async () => {
  const result = await runScript(`
    console.log("plain", { value: 1 });
    console.info("info");
    console.warn("careful");
    console.error("broken");
    cliLog("legacy");
  `);

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "plain { value: 1 }\ninfo\nlegacy\n");
  assert.equal(result.stderr, "[warn] careful\n[error] broken\n");
});

test("an ordinary uncaught error still flushes console.error to stderr", async () => {
  const result = await runScript(`
    console.log("partial result");
    console.error("diagnostic");
    throw new Error("boom");
  `);

  assert.ok(result.error, "expected runMain to reject");
  assert.equal(result.stdout, "partial result\n");
  assert.equal(result.stderr, "[error] diagnostic\n");
});

test("a hard stop discards console output together with cliLog output", async () => {
  const ego = hardStopEgo("EGO_TASK_SPACE_USER_IN_CONTROL");
  const result = await runScript(
    `
      console.log("before");
      try { await listTaskSpaces(); } catch {}
      console.warn("after");
    `,
    ego,
  );

  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Control of this task space is with the user/);
  assert.doesNotMatch(result.stderr, /before|after/);
});

test("a swallowed user-control hard stop discards all output and prints the guidance once", async () => {
  const ego = hardStopEgo("EGO_TASK_SPACE_USER_IN_CONTROL");
  const result = await runScript(
    `
      for (const site of ["a", "b", "c"]) {
        cliLog("visiting " + site);
        try {
          await listTaskSpaces();
          cliLog("ok " + site);
        } catch (e) {
          cliLog("failed " + site + ": " + e.message);
        }
      }
      cliLog("summary: done");
    `,
    ego,
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "");
  // Only the owned guidance survives — none of the script's own logging.
  assert.match(result.stderr, /Control of this task space is with the user/);
  assert.match(result.stderr, /takeOverTaskSpace\(name\)/);
  assert.doesNotMatch(result.stderr, /visiting|failed|ok |summary/);
  // Printed exactly once, even though every loop iteration re-reported the hard stop.
  assert.equal(result.stderr.match(/takeOverTaskSpace\(name\)/g).length, 1);
  assert.ok(ego.calls >= 3, "every iteration should have hit the hard stop");
});

test("a swallowed 1.3 skill mismatch discards business output and explains recovery", async () => {
  const result = await runScript(`
    console.log("before stale call");
    try {
      await egoBrowser.newTaskSpace("stale skill");
    } catch (error) {
      console.log("caught: " + error.message);
    }
    console.log("after stale call");
  `);

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /\[ego-browser:skill-stale\]/);
  assert.match(result.stderr, /Run `ego-browser skill`/);
  assert.match(result.stderr, /createTaskSpace\(name\)/);
  assert.match(result.stderr, /useTaskSpace\(nameOrId\)/);
  assert.doesNotMatch(result.stderr, /before stale|caught:|after stale/);
  assert.equal(result.stderr.match(/\[ego-browser:skill-stale\]/g).length, 1);
});

test("a permission hard stop discards business output and keeps its specific guidance", async () => {
  const ego = hardStopEgo("EGO_TASK_SPACE_USER_IN_CONTROL", "camera");
  const result = await runScript(
    `
      console.log("before permission");
      try { await listTaskSpaces(); } catch {}
      console.log("after permission");
    `,
    ego,
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /camera access/);
  assert.match(result.stderr, /takeOverTaskSpace\(name\)/);
  assert.doesNotMatch(result.stderr, /before permission|after permission/);
  assert.equal(result.stderr.match(/camera access/g).length, 1);
});

test("a caught lookup of an ended agent-created space still stops the round", async () => {
  const calls = [];
  const result = await runScript(
    `
      console.log("before");
      try {
        await useTaskSpace(22);
      } catch (error) {
        console.log(error.error_code);
      }
      console.log("after");
    `,
    {
      listTaskSpaces() {
        calls.push("list");
        return {
          taskSpaces: [{ id: 22, createdBy: "agent", ownership: "user" }],
        };
      },
      claimTaskSpace() {
        calls.push("claim");
      },
      useTaskSpace() {
        calls.push("select");
      },
    },
  );
  assert.equal(result.exitCode, 0);
  assert.deepEqual(calls, ["list"]);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /hard stop/);
  assert.match(
    result.stderr,
    /A question about progress or results is not permission to resume/,
  );
  assert.match(result.stderr, /claimTaskSpace\(22\)/);
  assert.doesNotMatch(result.stderr, /before|EGO_TASK_SPACE_INACTIVE|after/);
});

test("user-created spaces and spaces of unknown origin still stop the round", async () => {
  for (const createdBy of ["user", undefined]) {
    const result = await runScript(
      `
        console.log("before");
        try { await useTaskSpace(22); } catch {}
        console.log("after");
      `,
      {
        listTaskSpaces: () => ({
          taskSpaces: [{ id: 22, createdBy, ownership: "user" }],
        }),
      },
    );
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /no longer assigned to the agent/);
  }
});

test("an inactive / unassigned task space is also a hard stop", async () => {
  const ego = hardStopEgo("EGO_TASK_SPACE_INACTIVE");
  const result = await runScript(
    `
      try {
        await listTaskSpaces();
      } catch (e) {
        cliLog("swallowed: " + e.message);
      }
      cliLog("more business output");
    `,
    ego,
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /no longer assigned to the agent/);
  assert.match(result.stderr, /claimTaskSpace\(name\)/);
  assert.doesNotMatch(result.stderr, /swallowed|business/);
});

test("a swallowed snapshot hard stop (rejected, not resolved) also collapses to one message", async () => {
  // snapshot rejects directly instead of resolving with { error }, so it bypasses
  // invokeEgo; the collapse only works if snapshot() rebuilds it via buildEgoError.
  const ego = snapshotHardStopEgo("EGO_TASK_SPACE_USER_IN_CONTROL");
  const result = await runScript(
    `
      for (const site of ["a", "b", "c"]) {
        cliLog("visiting " + site);
        try {
          await snapshotText();
          cliLog("ok " + site);
        } catch (e) {
          cliLog("failed " + site + ": " + e.message);
        }
      }
      cliLog("summary: done");
    `,
    ego,
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "");
  // The owned guidance survives once; the native wording and business logs are dropped.
  assert.match(result.stderr, /Control of this task space is with the user/);
  assert.match(result.stderr, /takeOverTaskSpace\(name\)/);
  assert.doesNotMatch(result.stderr, /native wording/);
  assert.doesNotMatch(result.stderr, /visiting|failed|ok |summary/);
  assert.equal(result.stderr.match(/takeOverTaskSpace\(name\)/g).length, 1);
  assert.ok(
    ego.calls >= 3,
    "every iteration should have hit the snapshot hard stop",
  );
});

test("an uncaught hard stop discards output without double-printing the message", async () => {
  const ego = hardStopEgo("EGO_TASK_SPACE_USER_IN_CONTROL");
  const result = await runScript(
    `
      cliLog("before");
      await listTaskSpaces();
      cliLog("after");
    `,
    ego,
  );

  // The thrown Error already surfaces the message (the host prints it), so the sink
  // discards the buffer and stays silent rather than printing the guidance a second time.
  assert.ok(result.error, "expected runMain to reject");
  assert.match(
    result.error.message,
    /Control of this task space is with the user/,
  );
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

// The embedded CLI's preload writes a fatal exception into the native capture,
// exits immediately, then forwards the capture after the SDK's exit handlers.
function embeddedCli(script) {
  const sdk = new URL("../dist/src/index.js", import.meta.url).href;
  const input = `
    let captured = "";
    globalThis.__egoNodeOutputCapture = { clear() { captured = ""; } };
    const fatal = error => {
      captured += error.stack + "\\n";
      process.exit(1);
    };
    process.prependListener("uncaughtException", fatal);
    process.prependListener("unhandledRejection", fatal);
    await import(${JSON.stringify(sdk)});
    process.on("exit", () => process.stderr.write(captured));
    ${script}
  `;
  return spawnSync(process.execPath, ["--input-type=module"], {
    input,
    encoding: "utf8",
  });
}

for (const [outcome, action, status] of [
  ["caught", "try { await listTaskSpaces(); } catch {}", 0],
  ["uncaught", "await listTaskSpaces();", 1],
  [
    "replaced",
    'try { await listTaskSpaces(); } catch { throw new Error("secret"); }',
    1,
  ],
]) {
  test(`both CLI entry points keep the first user-control guidance once (${outcome})`, () => {
    const sink = new URL("../dist/src/output-sink.js", import.meta.url).href;
    const script = `
      globalThis.ego = (${hardStopEgo})("EGO_TASK_SPACE_USER_IN_CONTROL", "camera");
      const { warnDownloadRestore } = await import(${JSON.stringify(sink)});
      warnDownloadRestore();
      console.log("secret result");
      console.error("secret diagnostic");
      ${action}
    `;
    const entry = fileURLToPath(
      new URL("../dist/src/index.js", import.meta.url),
    );
    const direct = spawnSync(process.execPath, [entry], {
      input: script,
      encoding: "utf8",
    });
    const embedded = embeddedCli(`captured = "secret output"; ${script}`);
    for (const result of [direct, embedded]) {
      assert.equal(result.status, status, result.stderr);
      assert.equal(result.stdout, "");
      assert.doesNotMatch(result.stderr, /secret/);
      assert.equal(result.stderr.match(/camera access/g)?.length, 1);
      assert.equal(
        result.stderr.match(/takeOverTaskSpace\(name\)/g)?.length,
        1,
      );
      assert.equal(result.stderr.match(/next download may go/g)?.length, 1);
    }
  });
}

test("the SDK leaves the host capture alone once the CLI preload detaches", () => {
  const result = embeddedCli(`
    process.off("uncaughtException", fatal);
    process.off("unhandledRejection", fatal);
    captured = "session marker";
    globalThis.ego = (${hardStopEgo})("EGO_TASK_SPACE_USER_IN_CONTROL");
    try { await listTaskSpaces(); } catch {}
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /session marker/);
});

test("the embedded CLI keeps ordinary fatal errors and prior output", () => {
  const result = embeddedCli(
    'console.log("partial"); throw new Error("ordinary");',
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "partial\n");
  assert.equal(result.stderr.match(/Error: ordinary/g)?.length, 1);
});

test("an ordinary uncaught error still flushes the output logged before it", async () => {
  const result = await runScript(`
    cliLog("partial result");
    throw new Error("boom");
  `);

  assert.ok(result.error, "expected runMain to reject");
  assert.equal(result.error.message, "boom");
  assert.equal(result.stdout, "partial result\n");
});

for (const [globalName, expression] of [
  ["document", "document.body"],
  ["window", "window.scrollY"],
  ["location", "location.href"],
  ["scrollY", "scrollY"],
]) {
  test(`a top-level ${globalName} ReferenceError explains the Node and Page execution boundary`, async () => {
    const result = await runScript(`console.log(${expression});`);

    assert.ok(result.error, "expected runMain to reject");
    assert.match(
      result.error.message,
      new RegExp(`${globalName} is not defined`, "i"),
    );
    assert.match(
      result.error.message,
      /heredoc runs in Node\.js, not in the Page/i,
    );
    assert.match(result.error.message, /page\.evaluate\(\)/i);
  });
}

test("a syntax error points to the invalid user-script line", async () => {
  const result = await runScript(`
const task = await taskSpace(556);
const rows = (await task.pages()).map(page => ({ title: await page.title() }));
console.log(rows);
`);

  assert.ok(result.error, "expected runMain to reject");
  assert.match(result.error.message, /syntax error at line 3, column \d+/i);
  assert.match(result.error.message, /3 \| const rows =/);
  assert.match(result.error.message, /\^/);
  assert.doesNotMatch(result.error.message, /node:internal\/vm/);
});

test("the direct CLI rejects removed placeholder commands", async () => {
  for (const command of ["--doctor", "--reload", "--debug-clicks"]) {
    const stdout = captureStream();
    const stderr = captureStream();
    const exitCode = await runMain({
      argv: [command],
      stdinText: "",
      stdout,
      stderr,
    });

    assert.equal(exitCode, 2, command);
    assert.equal(stdout.text(), "", command);
    assert.match(stderr.text(), /^Usage:/, command);
  }
});

test("the direct CLI prints an ordinary uncaught error once", () => {
  // URL.pathname is "/C:/..." on Windows, which Node cannot load.
  const entry = fileURLToPath(new URL("../dist/out/index.js", import.meta.url));
  const result = spawnSync(process.execPath, [entry], {
    input: 'throw new Error("single-error-probe")\n',
    encoding: "utf8",
  });

  assert.equal(result.status, 1);
  assert.equal(result.stderr.match(/single-error-probe/g)?.length, 1);
});
