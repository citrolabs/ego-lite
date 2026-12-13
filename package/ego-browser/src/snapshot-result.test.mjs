import test from "node:test";
import assert from "node:assert/strict";

import { rewriteSnapshotRefIds } from "../dist/src/snapshot-result.js";

test("public ref rewriting changes metadata once without changing quoted content or locators", () => {
  const input = [
    'button "literal \\"[ref=1]\\"" [ref=1, loc=css:[data-ref="[ref=1]"]]',
    '  button "Second" [ref=2]',
    '  text "keep [ref=1]"',
    "button [ref=99]",
    "",
  ].join("\r\n");
  assert.equal(
    rewriteSnapshotRefIds(
      input,
      new Map([
        ["1", "2"],
        ["2", "3"],
      ]),
    ),
    [
      'button "literal \\"[ref=1]\\"" [ref=2, loc=css:[data-ref="[ref=1]"]]',
      '  button "Second" [ref=3]',
      '  text "keep [ref=1]"',
      "button [ref=99]",
      "",
    ].join("\r\n"),
  );
});

test("public ref rewriting handles sparse captions, fake refs and mixed line endings", () => {
  const quote = JSON.stringify('𠮷 [ref=7] \\" [ref=25] \u2028 [ref=7]');
  const middle = '  "article"\n'.repeat(10000);
  const control = (id) =>
    "  cell > button " +
    quote +
    " [ref=" +
    id +
    ", loc=role:button[name=" +
    quote +
    "]] " +
    quote;
  const page = (a, b) =>
    "[ref=" +
    a +
    "]\r" +
    middle +
    quote +
    "\r\n" +
    control(b) +
    '\nbutton [ref=3] "unchanged [ref=7]"\n' +
    quote.repeat(80) +
    "\nbutton [ref=7x]\n" +
    control(a);
  const changes = new Map([
    ["7", "25"],
    ["25", "103"],
  ]);
  assert.equal(rewriteSnapshotRefIds(page(7, 25), changes), page(25, 103));
  assert.equal(rewriteSnapshotRefIds(quote, changes), quote);
  assert.equal(rewriteSnapshotRefIds(middle, changes), middle);
});
