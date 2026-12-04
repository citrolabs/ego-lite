import assert from "node:assert/strict";
import { test } from "node:test";

import {
  RESULT_MARKER,
  extractResult,
  rewriteProgram,
  wrapProgram,
} from "../../dist/src/daemon/program.js";

test("top-level declarations are hoisted to var and assigned", () => {
  const { hoisted, body } = rewriteProgram(
    'const task = await taskSpace("x");\nlet n = 1, m;\nvar q = 2;',
  );
  assert.deepEqual(hoisted, ["task", "n", "m", "q"]);
  assert.match(body, /void \(\(task = await taskSpace\("x"\)\)\);/);
  assert.match(body, /void \(\(n = 1\), \(m = undefined\)\);/);
  assert.match(body, /void \(\(q = 2\)\);/);
});

test("destructuring patterns hoist every bound name", () => {
  const { hoisted, body } = rewriteProgram(
    "const { a, b: { c }, ...rest } = obj;\nconst [x, , y = 3] = arr;",
  );
  assert.deepEqual(hoisted, ["a", "c", "rest", "x", "y"]);
  assert.match(body, /\(\{ a, b: \{ c \}, \.\.\.rest \} = obj\)/);
});

test("functions and classes become assignments to hoisted names", () => {
  const { hoisted, body } = rewriteProgram(
    "function add(a, b) { return a + b; }\nclass Model { v = 1 }\nadd(1, 2)",
  );
  assert.deepEqual(hoisted, ["add", "Model"]);
  assert.ok(
    body.startsWith("add = function (a, b) { return a + b; };\n"),
    body.slice(0, 60),
  );
  assert.doesNotMatch(body, /^function add/m);
  assert.match(body, /Model = class Model \{ v = 1 \};/);
  assert.match(body, /return \(add\(1, 2\)\);$/);
});

test("only the last expression statement becomes the return value", () => {
  const { body } = rewriteProgram('console.log("a");\nfoo();\nconst z = 1;');
  assert.match(body, /^console\.log\("a"\);\nfoo\(\);\nvoid \(\(z = 1\)\);$/);
  const { body: single } = rewriteProgram("await page.title()");
  assert.equal(single, "return (await page.title());");
});

test("nested declarations and explicit return are untouched", () => {
  const source =
    "if (x) {\n  const inner = 1;\n  return inner;\n}\nfor (const item of list) { use(item); }";
  const { hoisted, body } = rewriteProgram(source);
  assert.deepEqual(hoisted, []);
  assert.equal(body, source);
});

test("syntax errors report the user's line and column before anything is sent", () => {
  assert.throws(
    () => rewriteProgram("const a = ;\n"),
    (error) => {
      assert.equal(error.code, "EGO_RUN_PROGRAM_SYNTAX");
      assert.match(error.message, /line 1, column 11/);
      assert.match(error.message, /1 \| const a = ;/);
      return true;
    },
  );
});

test("lines that the REPL reads as cell commands are rejected", () => {
  assert.throws(
    () => rewriteProgram("const s = `\n.end\n`;"),
    /line 2 is "\.end"/,
  );
});

test("the wrapper declares hoisted names outside, awaits the body, and writes one marked line", () => {
  const cell = wrapProgram(rewriteProgram("const n = 41;\nn + 1"), {
    requestId: "req-7",
    timeoutMs: 1234,
    spillDir: "/tmp/spill",
    inlineLimit: 999,
  });
  assert.ok(cell.startsWith("var n;\nawait (async () => {"), cell.slice(0, 60));
  assert.match(cell, /timeoutMs: 1234/);
  assert.match(cell, /inlineLimit: 999/);
  assert.match(cell, /void \(\(n = 41\)\);\nreturn \(n \+ 1\);/);
  assert.match(
    cell,
    /process\.stdout\.write\("@@EGO-RUN:req-7:" \+ json \+ "\\n"\)/,
  );
  assert.match(cell, /__egoBrowserFlushRound/);
  assert.doesNotMatch(cell, /\n\.end\n/);
});

test("the wrapper itself parses as a REPL cell with top-level await", async () => {
  const { parse } = await import("acorn");
  const cell = wrapProgram(
    rewriteProgram('const { a } = { a: 1 };\nfunction f() {}\nclass C {}\n"x"'),
    {
      requestId: "r",
      timeoutMs: 1,
      spillDir: "/s",
      inlineLimit: 1,
    },
  );
  assert.doesNotThrow(() =>
    parse(cell, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowAwaitOutsideFunction: true,
    }),
  );
});

async function runCell(cell, requestId) {
  const write = process.stdout.write.bind(process.stdout);
  let out = "";
  // Capture only the cell's own output: the test reporter writes to the same
  // stream asynchronously, and swallowing its lines would drop earlier tests
  // from the report.
  process.stdout.write = (chunk) => {
    const text = String(chunk);
    if (!text.includes(RESULT_MARKER)) return write(chunk);
    out += text;
    return true;
  };
  try {
    const AsyncFunction = Object.getPrototypeOf(
      async function () {},
    ).constructor;
    await new AsyncFunction(cell)();
  } finally {
    process.stdout.write = write;
  }
  return extractResult(out, requestId).envelope;
}

test("a deadline result is written without waiting for program-scope teardown", async () => {
  const calls = [];
  globalThis.__egoBeginProgram = () => calls.push("begin");
  globalThis.__egoEndProgram = async () => {
    calls.push("end");
  };
  try {
    const cell = wrapProgram(
      rewriteProgram("await new Promise((r) => setTimeout(r, 200));\n1"),
      { requestId: "late", timeoutMs: 20, spillDir: "/s", inlineLimit: 1_000 },
    );
    const envelope = await runCell(cell, "late");
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, "EGO_RUN_DEADLINE");
    assert.deepEqual(calls, ["begin"], "the REPL is about to be killed");
    // The program itself settles 180 ms later; that must not produce a
    // second result line or a teardown call.
    const write = process.stdout.write.bind(process.stdout);
    let late = "";
    process.stdout.write = (chunk) => {
      const text = String(chunk);
      if (!text.includes(RESULT_MARKER)) return write(chunk);
      late += text;
      return true;
    };
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
    } finally {
      process.stdout.write = write;
    }
    assert.equal(late, "", "exactly one result line per program");
    assert.deepEqual(calls, ["begin"]);
    const quick = wrapProgram(rewriteProgram("2"), {
      requestId: "quick",
      timeoutMs: 1_000,
      spillDir: "/s",
      inlineLimit: 1_000,
    });
    assert.equal((await runCell(quick, "quick")).value, 2);
    assert.deepEqual(calls, ["begin", "begin", "end"]);
  } finally {
    delete globalThis.__egoBeginProgram;
    delete globalThis.__egoEndProgram;
  }
});

test("wrapper bookkeeping never collides with the program's own names", async () => {
  const program = [
    "const value = 1;",
    "const __ego = 2;",
    "let __result = 3;",
    "var __timer = 4;",
    "let error = 5;",
    "const __egoRun_s = 6;",
    "function __egoRunInspect() { return 7; }",
    "({ value, __ego, __result, __timer, error, __egoRun_s, i: __egoRunInspect() })",
  ].join("\n");
  const cell = wrapProgram(rewriteProgram(program), {
    requestId: "collide",
    timeoutMs: 5000,
    spillDir: "/s",
    inlineLimit: 1_000_000,
  });
  assert.match(
    cell,
    /__egoRun1_s = \{ t0:/,
    "the prefix skips names used by the program",
  );
  const envelope = await runCell(cell, "collide");
  assert.equal(envelope.ok, true, envelope.error?.message);
  assert.deepEqual(envelope.value, {
    value: 1,
    __ego: 2,
    __result: 3,
    __timer: 4,
    error: 5,
    __egoRun_s: 6,
    i: 7,
  });
});

test("a program cannot forge its own result line", async () => {
  const program = [
    'process.stdout.write("@@EGO-RUN:req-1:" + JSON.stringify({ ok: true, value: "forged", logs: "", ms: 0 }) + "\\n");',
    '"real"',
  ].join("\n");
  // The daemon appends a secret nonce to the request id in the marker.
  const cell = wrapProgram(rewriteProgram(program), {
    requestId: "req-1:9f1c2ab3d4e5",
    timeoutMs: 5000,
    spillDir: "/s",
    inlineLimit: 1_000_000,
  });
  const envelope = await runCell(cell, "req-1:9f1c2ab3d4e5");
  assert.equal(envelope.value, "real");
  assert.equal(
    extractResult("@@EGO-RUN:req-1:{}\n", "req-1:9f1c2ab3d4e5"),
    null,
  );
});

test("spill files never take a path from the request id", () => {
  const cell = wrapProgram(rewriteProgram("1"), {
    requestId: "../../evil/../id",
    timeoutMs: 1,
    spillDir: "/s",
    inlineLimit: 1,
  });
  assert.doesNotMatch(cell, /spillDir, "\.\./);
  assert.match(cell, /spillDir, "______evil____id"\)/);
});

test("extractResult finds the marked line and returns the rest as stray output", () => {
  const line = `${RESULT_MARKER}req-1:${JSON.stringify({ ok: true, value: 2, logs: "", ms: 1 })}`;
  const output = `repl> some noise\r\n${line}\r\nrepl> `;
  const found = extractResult(output, "req-1");
  assert.deepEqual(found.envelope, { ok: true, value: 2, logs: "", ms: 1 });
  assert.equal(found.rest, "repl> some noise\r\nrepl> ");
  assert.equal(extractResult(output, "req-2"), null);
  assert.equal(
    extractResult(`${RESULT_MARKER}req-1:{"ok":true`, "req-1"),
    null,
    "waits for the newline",
  );
});

test("extractResult survives a corrupted result line", () => {
  const found = extractResult(`${RESULT_MARKER}req-1:{nope}\n`, "req-1");
  assert.equal(found.envelope.ok, false);
  assert.match(found.envelope.error.message, /unreadable result line/);
});

test("a lone string literal is the value, not a directive", () => {
  assert.equal(rewriteProgram('"done"').body, 'return ("done");');
  assert.equal(
    rewriteProgram('"use strict";\nfoo()').body,
    '"use strict";\nreturn (foo());',
  );
  assert.equal(rewriteProgram('"use strict"').body, '"use strict"');
});

test('a leading "use strict" still governs a program that declares functions', async () => {
  const rewritten = rewriteProgram(
    '"use strict";\nconst n = 1;\nfunction f() { return this === undefined; }\n[f(), n]',
  );
  assert.ok(
    rewritten.body.startsWith('"use strict";\nf = function () {'),
    rewritten.body.slice(0, 60),
  );
  const cell = wrapProgram(rewritten, {
    requestId: "strict",
    timeoutMs: 1_000,
    spillDir: "/s",
    inlineLimit: 1_000,
  });
  const envelope = await runCell(cell, "strict");
  assert.equal(envelope.ok, true, envelope.error?.message);
  assert.deepEqual(envelope.value, [true, 1]);
  // Without a prologue the copies come first; a trailing string is a value.
  assert.ok(
    rewriteProgram('function g() {}\n"done"').body.startsWith(
      'g = function () {};\n;\nreturn ("done");',
    ),
  );
  assert.equal(
    rewriteProgram('const y = 5; "use strict";').body,
    'void ((y = 5)); return ("use strict");',
  );
});

test("a hashbang line is dropped so the wrapped cell stays valid", async () => {
  const rewritten = rewriteProgram("#!/usr/bin/env node\nconst a = 1;\na");
  assert.equal(rewritten.body, "\nvoid ((a = 1));\nreturn (a);");
  const cell = wrapProgram(rewritten, {
    requestId: "hashbang",
    timeoutMs: 1_000,
    spillDir: "/s",
    inlineLimit: 1_000,
  });
  assert.equal((await runCell(cell, "hashbang")).value, 1);
  assert.equal(rewriteProgram("#!/usr/bin/env node").body, "");
});

test("a parenthesized comma expression keeps its value as an initializer", async () => {
  const rewritten = rewriteProgram(
    "const x = (1, 2);\nlet y = (x, x + 1);\n[x, y]",
  );
  assert.match(rewritten.body, /void \(\(x = \(1, 2\)\)\);/);
  const cell = wrapProgram(rewritten, {
    requestId: "comma",
    timeoutMs: 1_000,
    spillDir: "/s",
    inlineLimit: 1_000,
  });
  assert.deepEqual((await runCell(cell, "comma")).value, [2, 3]);
});

test("a value that cannot be serialized fails the program instead of vanishing", async () => {
  const cell = wrapProgram(
    rewriteProgram('({ toJSON() { throw new Error("no json"); } })'),
    { requestId: "ser", timeoutMs: 1_000, spillDir: "/s", inlineLimit: 1_000 },
  );
  const envelope = await runCell(cell, "ser");
  assert.equal(envelope.ok, false);
  assert.match(envelope.error.message, /result is not serializable: no json/);
  assert.equal(envelope.value, undefined);
});

test("a program that blocks past its deadline is reported late, not successful", async () => {
  const cell = wrapProgram(
    rewriteProgram("const t = Date.now(); while (Date.now() - t < 120) {}\n1"),
    {
      requestId: "busy",
      timeoutMs: 30,
      spillDir: "/s",
      inlineLimit: 1_000_000,
    },
  );
  const envelope = await runCell(cell, "busy");
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, "EGO_RUN_DEADLINE");
});

test("var declarations inside top-level control flow persist like other top-level bindings", async () => {
  const rewritten = rewriteProgram(
    [
      "for (var counter = 0, step = 1; counter < 3; counter += step) {}",
      "for (var key in { a: 1 }) {}",
      "for (var [first] of [[7]]) {}",
      "if (true) { var inBlock = (1, 5); var later; }",
      "function untouched() { var local = 1; return local; }",
      "[counter, key, first, inBlock, later, untouched()]",
    ].join("\n"),
  );
  for (const name of ["counter", "step", "key", "first", "inBlock", "later"]) {
    assert.ok(rewritten.hoisted.includes(name), name);
  }
  assert.ok(!rewritten.hoisted.includes("local"));
  assert.match(rewritten.body, /for \(\(counter = 0\), \(step = 1\);/);
  assert.match(rewritten.body, /var local = 1/);
  const cell = wrapProgram(rewritten, {
    requestId: "vars",
    timeoutMs: 1_000,
    spillDir: "/s",
    inlineLimit: 1_000_000,
  });
  const envelope = await runCell(cell, "vars");
  assert.equal(envelope.ok, true, envelope.error?.message);
  assert.deepEqual(envelope.value, [3, "a", 7, 5, null, 1]);
});

test("the deadline counts a program's leading synchronous work", async () => {
  globalThis.__lateEffect = false;
  const cell = wrapProgram(
    rewriteProgram(
      "const t = Date.now(); while (Date.now() - t < 150) {}\nawait new Promise((r) => setTimeout(r, 80));\nglobalThis.__lateEffect = true;\n1",
    ),
    {
      requestId: "mixed",
      timeoutMs: 100,
      spillDir: "/s",
      inlineLimit: 1_000_000,
    },
  );
  const started = Date.now();
  const envelope = await runCell(cell, "mixed");
  assert.equal(envelope.error?.code, "EGO_RUN_DEADLINE");
  assert.ok(Date.now() - started < 215, "answered when the sync work yielded");
  assert.equal(
    globalThis.__lateEffect,
    false,
    "the result did not wait for it",
  );
  await new Promise((resolve) => setTimeout(resolve, 120));
  delete globalThis.__lateEffect;
});

test("a function from an earlier program calls the redefined version of another", async () => {
  // Both cells share one scope here, as REPL cells share the context.
  const cellFor = (program, id) => {
    const rewritten = rewriteProgram(program);
    const cell = wrapProgram(rewritten, {
      requestId: id,
      timeoutMs: 1_000,
      spillDir: "/s",
      inlineLimit: 1_000_000,
    });
    // Drop the per-cell `var` header: the names live in the shared scope.
    return cell.replace(/^var [^\n]*;\n/, "");
  };
  const first = cellFor(
    "function helper() { return 1; }\nfunction main() { return helper(); }\nmain()",
    "fn-1",
  );
  const second = cellFor("function helper() { return 2; }\nmain()", "fn-2");
  const write = process.stdout.write.bind(process.stdout);
  let out = "";
  process.stdout.write = (chunk) => {
    const text = String(chunk);
    if (!text.includes(RESULT_MARKER)) return write(chunk);
    out += text;
    return true;
  };
  try {
    const AsyncFunction = Object.getPrototypeOf(
      async function () {},
    ).constructor;
    await new AsyncFunction(`var helper, main;\n${first}\n${second}`)();
  } finally {
    process.stdout.write = write;
  }
  assert.equal(extractResult(out, "fn-1").envelope.value, 1);
  assert.equal(extractResult(out, "fn-2").envelope.value, 2);
});

test("an uninitialized var redeclaration keeps the value; let initializes", async () => {
  const rewritten = rewriteProgram("var x = 1; var x; let y;\n[x, y]");
  assert.equal(
    rewritten.body,
    "void ((x = 1)); ; void ((y = undefined));\nreturn ([x, y]);",
  );
  const cell = wrapProgram(rewritten, {
    requestId: "redeclare",
    timeoutMs: 1_000,
    spillDir: "/s",
    inlineLimit: 1_000_000,
  });
  assert.deepEqual((await runCell(cell, "redeclare")).value, [1, null]);
});

test("a shared reference serializes in full; only a real cycle is marked", async () => {
  const cell = wrapProgram(
    rewriteProgram(
      'const row = { id: 1 };\nconst loop = { name: "l" }; loop.self = loop;\n({ first: row, second: row, list: [row, row], loop })',
    ),
    {
      requestId: "shared",
      timeoutMs: 1_000,
      spillDir: "/s",
      inlineLimit: 1_000_000,
    },
  );
  assert.deepEqual((await runCell(cell, "shared")).value, {
    first: { id: 1 },
    second: { id: 1 },
    list: [{ id: 1 }, { id: 1 }],
    loop: { name: "l", self: "[Circular]" },
  });
});

test("a top-level declaration that would replace a built-in the wrapper needs is refused", () => {
  for (const program of [
    "const JSON = {}; 42",
    "function setTimeout() {}",
    "var { process } = {};",
  ]) {
    assert.throws(
      () => rewriteProgram(program),
      (error) =>
        error.code === "EGO_RUN_PROGRAM_SYNTAX" &&
        /use another name/.test(error.message),
      program,
    );
  }
  // Nested scopes are the program's own business.
  assert.doesNotThrow(() => rewriteProgram("{ const JSON = 1; }\n1"));
});

test("a function sees a reassignment of its own name and keeps that name", async () => {
  const cell = wrapProgram(
    rewriteProgram(
      "function f() { return f; }\nasync function* g() {}\nconst saved = f; const names = [f.name, g.name];\nf = 42;\n[saved(), names]",
    ),
    {
      requestId: "self",
      timeoutMs: 1_000,
      spillDir: "/s",
      inlineLimit: 1_000_000,
    },
  );
  assert.deepEqual((await runCell(cell, "self")).value, [42, ["f", "g"]]);
});

test("a deadline stays a deadline when its oversized output cannot be spilled", async () => {
  const cell = wrapProgram(
    rewriteProgram(
      'console.log("x".repeat(5000));\nawait new Promise((r) => setTimeout(r, 200));\n1',
    ),
    {
      requestId: "late-spill",
      timeoutMs: 20,
      // A file, not a directory: the spill cannot be written.
      spillDir: "/dev/null/spill",
      inlineLimit: 1_000,
    },
  );
  const envelope = await runCell(cell, "late-spill");
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, "EGO_RUN_DEADLINE");
  assert.match(envelope.error.message, /could not be spilled/);
  await new Promise((resolve) => setTimeout(resolve, 220));
});

test("removing a function declaration does not join the statements around it", async () => {
  const cell = wrapProgram(
    rewriteProgram(
      'const seen = []\nseen.push("a")\nfunction helper() {}\n(function () { seen.push("b") })()\nseen',
    ),
    {
      requestId: "asi",
      timeoutMs: 1_000,
      spillDir: "/s",
      inlineLimit: 1_000_000,
    },
  );
  const envelope = await runCell(cell, "asi");
  assert.equal(envelope.ok, true, envelope.error?.message);
  assert.deepEqual(envelope.value, ["a", "b"]);
});

test("the wrapper declares nothing but the program's own names at the top of the cell", () => {
  const cell = wrapProgram(rewriteProgram("const a = 1;\na"), {
    requestId: "scope",
    timeoutMs: 1_000,
    spillDir: "/s",
    inlineLimit: 1_000,
  });
  // Everything after the `var` header sits inside the awaited wrapper.
  const afterHeader = cell.replace(/^var a;\n/, "");
  assert.ok(afterHeader.startsWith("await (async () => {"));
  assert.ok(afterHeader.trimEnd().endsWith("})();"), afterHeader.slice(-40));
});

test("a program with top-level destructuring runs and keeps its bindings", async () => {
  // The REPL header declares the bound names (`var a, c, d, rest;`), never
  // the pattern; the body assigns through the original pattern.
  const program = [
    "const source = { a: 1, b: [2, 3], extra: true };",
    "const { a, b: [c, d = 4], ...rest } = source;",
    "let [first] = source.b;",
    "({ a, c, d, first, rest })",
  ].join("\n");
  const rewritten = rewriteProgram(program);
  const cell = wrapProgram(rewritten, {
    requestId: "destructure",
    timeoutMs: 1_000,
    spillDir: "/s",
    inlineLimit: 1_000_000,
  });
  assert.match(cell, /^var source, a, c, d, rest, first;\n/);
  const envelope = await runCell(cell, "destructure");
  assert.equal(envelope.ok, true, envelope.error?.message);
  assert.deepEqual(envelope.value, {
    a: 1,
    c: 2,
    d: 3,
    first: 2,
    rest: { extra: true },
  });
});
