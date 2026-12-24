import assert from "node:assert/strict";
import test from "node:test";
import { createTaskSpaceHandle } from "../dist/src/page-model.js";
import { runMain } from "../dist/src/run.js";
import { appendPageMethodHint } from "../dist/src/page-method-hint.js";

const page = createTaskSpaceHandle({ id: 4, name: "fixture" }).page("p1");
const hint = /is unavailable\. Use page\.snapshot\(\)/g;

async function cliError(script) {
  globalThis.__testPage = page;
  try {
    const sink = { write: () => {} };
    return await runMain({
      argv: [],
      stdinText: script,
      stdout: sink,
      stderr: sink,
    }).then(
      () => assert.fail("expected a script error"),
      (error) => error,
    );
  } finally {
    delete globalThis.__testPage;
  }
}

test("only an uncaught call on a Page gains one hint after its native stack", async () => {
  for (const name of ["locator", "getByRole", "getByText"]) {
    const error = await cliError(
      `const alias=__testPage; await alias.${name}("foo");`,
    );
    assert.ok(error instanceof TypeError);
    assert.equal(error.message, `alias.${name} is not a function`);
    assert.match(error.stack, /TypeError: .*\n    at /);
    assert.ok(error.stack.includes(`page.${name}() is unavailable`));
    appendPageMethodHint(error);
    assert.equal(error.stack.match(hint)?.length, 1);
  }
});

test("caught errors and unsupported feature checks keep native behavior", () => {
  assert.equal(typeof page.locator, "undefined");
  assert.equal(page.locator?.("x"), undefined);
  assert.equal(typeof page.waitForLoadState, "function");
  assert.throws(
    () => page.locator("x"),
    (error) => {
      assert.ok(error instanceof TypeError);
      assert.equal(error.message, "page.locator is not a function");
      assert.doesNotMatch(error.stack, hint);
      return true;
    },
  );
});

test("a matching name or message cannot turn another object's error into a Page hint", async () => {
  for (const code of [
    'const page={};page.locator("x")',
    'void __testPage.locator;const page={};page.locator("x")',
    'try { __testPage.getByRole("x") } catch {} const page={};page.getByRole("x")',
    'const page=Object.create(__testPage);page.locator("x")',
    'void __testPage.locator;throw new TypeError("page.locator is not a function")',
    'throw new Error("JavaScript evaluation failed: TypeError: page.locator is not a function")',
    'throw new TypeError("page.waitForLoadState is not a function")',
  ])
    assert.doesNotMatch((await cliError(code)).stack, hint);
});
