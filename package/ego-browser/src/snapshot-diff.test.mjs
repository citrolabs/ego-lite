import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach, afterEach } from "node:test";

import {
  createRoundConsole,
  flushSink,
  markHardStop,
  resetSink,
} from "../dist/src/output-sink.js";
import { edits, renderChanges, stampLines } from "../dist/src/snapshot-diff.js";
import {
  forgetSnapshot,
  rememberSnapshot,
} from "../dist/src/snapshot-output.js";

const originalDir = process.env.EGO_BROWSER_STATE_DIR;
let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ego-snapshot-test-"));
  process.env.EGO_BROWSER_STATE_DIR = dir;
});
afterEach(() => {
  resetSink();
  rmSync(dir, { recursive: true, force: true });
  if (originalDir === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
  else process.env.EGO_BROWSER_STATE_DIR = originalDir;
});

const header = '[p1 "Orders"]';
const a = [
  header,
  "root",
  '  heading "Current order" @1',
  "  checkbox @2 [unchecked]",
  '    "Include delivery"',
  ...Array.from(
    { length: 20 },
    (_, i) => `  @${i + 3} role:button[name="Archive ${i}"]`,
  ),
].join("\n");
const b = a.replace("[unchecked]", "[checked]");
const unchanged = '[p1 "Orders" unchanged]\n';

function take(text, full = false, scope = "view", page = "test-page") {
  return rememberSnapshot(text, page, scope, full);
}
function round(fn, thrown = false) {
  let result = "";
  fn(createRoundConsole());
  flushSink(
    {
      write(chunk) {
        result += chunk;
      },
    },
    thrown,
  );
  resetSink();
  return result;
}
function print(...args) {
  return round((out) => out.log(take(...args)));
}

test("only complete displays advance comparison; the script always gets the full string", () => {
  assert.equal(print(a), a + "\n");
  assert.equal(
    round((out) => {
      const snapshot = take(b);
      assert.equal(snapshot, b);
      out.log(snapshot.slice(0, 6));
      out.log("raw", snapshot);
      out.warn(snapshot);
      createRoundConsole((chunk) => assert.equal(chunk, b + "\n")).log(
        snapshot,
      );
    }),
    a.slice(0, 6) + "\nraw " + b + "\n[warn] " + b + "\n",
  );
  assert.equal(print(a), unchanged);
  assert.equal(
    print(b),
    '[p1 "Orders" diff]\n  root\n~   checkbox @2 [checked]\n      "Include delivery"\n',
  );
  assert.equal(print(b), unchanged);
  assert.equal(print(a, true), a + "\n");
  assert.equal(print(a), unchanged);
  assert.equal(
    round((out) => out.log(a)),
    a + "\n",
  );
});

test("buffer order, dropped hard stops and ordinary errors preserve the last displayed baseline", () => {
  assert.equal(
    round((out) => {
      out.log(take(a));
      out.info(take(a));
    }),
    a + "\n" + unchanged,
  );
  assert.equal(
    round((out) => {
      out.log(take(b));
      markHardStop("Stopped");
    }),
    "Stopped\n",
  );
  assert.equal(print(a), unchanged);
  assert.equal(
    round((out) => out.log(take(b)), true),
    b + "\n",
  );
  assert.match(print(a), /diff\]\n.*\n~   checkbox @2 \[unchecked\]/);
  assert.equal(
    round((out) => {
      take(b);
    }),
    "",
  );
  assert.equal(print(a), unchanged);
});

test("full output when a Page, scope, document or ownership changes", () => {
  assert.equal(print(a), a + "\n");
  assert.equal(print(a, false, "view", "other"), a + "\n");
  for (const key of [
    "full",
    "subtree:1",
    "subtree:2",
    "other-document",
    "view",
  ]) {
    assert.equal(print(a, false, key), a + "\n");
    assert.equal(print(a, false, key), unchanged);
  }
  forgetSnapshot("test-page");
  assert.equal(print(a), a + "\n");
  assert.equal(
    round((out) => {
      const x = take(b);
      take(b, false, "full");
      out.log(x);
    }),
    b + "\n",
  );
  assert.equal(print(a), a + "\n");
  assert.equal(
    print(b.replaceAll("Archive", "Refund")),
    b.replaceAll("Archive", "Refund") + "\n",
  );
});

test("oversized displays and empty results cannot leave an earlier baseline active", () => {
  for (const body of [
    "",
    "line\n".repeat(12_001),
    "x".repeat(1024 * 1024 + 1),
  ]) {
    const text = header + "\n" + body;
    print(a);
    assert.equal(print(text), text + "\n");
    assert.equal(print(a), a + "\n");
  }
});

test("cache keeps no page text, and stale, corrupt or unwritable slots fall back to full", () => {
  const secret = a.replace("Current order", "synthetic code 486210");
  print(secret);
  const cache = join(dir, "snapshot-diffs");
  const path = join(cache, readdirSync(cache)[0]);
  assert.doesNotMatch(
    readFileSync(path, "utf8"),
    /test-page|Orders|Archive|synthetic|486210/,
  );
  if (process.platform !== "win32")
    assert.equal(statSync(path).mode & 0o777, 0o600);
  utimesSync(path, new Date(1), new Date(1));
  assert.equal(print(secret), secret + "\n");
  writeFileSync(path, "{broken");
  assert.equal(print(secret), secret + "\n");
  const forged = JSON.parse(readFileSync(path, "utf8"));
  forged.rows[0][2] = "@1\nforged";
  writeFileSync(path, JSON.stringify(forged));
  assert.equal(print(secret), secret + "\n");
  rmSync(cache, { recursive: true });
  writeFileSync(cache, "occupied");
  assert.equal(print(a), a + "\n");
});

const stamp = (lines) => stampLines(lines, "fixture");
const changes = (lhs, rhs) => renderChanges(stamp(lhs), stamp(rhs), rhs);
test("changes keep row labels and actionable refs without mistaking a quoted @N for a ref", () => {
  const lines = [
    "root",
    "  table",
    "    row",
    '      cell "Order A"',
    '      cell "Ready"',
    "    row",
    '      cell "Order B"',
    '      cell "Ready"',
    '  button "Save @42" @9 [disabled]',
    '  "@99 [ref=2]"',
    '  @10 role:button[name="Restore @51"]',
  ];
  assert.deepEqual(
    stamp(lines)
      .slice(-3)
      .map((row) => row[2]),
    ["@9", "", "@10"],
  );
  const next = lines.with(7, '      cell "Sent"').toSpliced(8, 1);
  const result = changes(lines, next);
  assert.match(result, /cell "Order B"\n~ +cell "Sent"/);
  assert.match(result, /- +@9/);
  assert.doesNotMatch(result, /Order A|Save @42/);
  const mixed = changes(lines, lines.with(9, "  textbox @32"));
  assert.match(mixed, /- +line 10\n\+ +textbox @32/);
  assert.match(changes(lines, lines.with(8, '  "Note"')), /- +@9\n\+ +"Note"/);
});

test("opening and closing a menu shows new nodes and departing refs without repeating old values", () => {
  const base = a.split("\n").slice(1);
  const menu = base.toSpliced(
    2,
    0,
    "  menu",
    '    menuitem @51 "Private"',
    '    menuitem @52 "Search"',
  );
  assert.match(changes(base, menu), /\+ +menu\n\+ +menuitem @51 "Private"/);
  const closed = changes(menu, base);
  assert.match(closed, /- +@51 @52/);
  assert.doesNotMatch(closed, /Private|Search/);
});

test("edit intervals exactly replay repeated, inserted, moved and deleted lines", () => {
  let seed = 1;
  const pick = (n) => (seed = (seed * 16807) % 2147483647) % n;
  const sequence = () =>
    Array.from({ length: pick(30) }, () => String(pick(9)));
  for (let i = 0; i < 500; i++) {
    const left = sequence();
    const right = sequence();
    const rebuilt = left.slice();
    for (const { from, to, start, end } of edits(
      stamp(left),
      stamp(right),
    ).reverse()) {
      rebuilt.splice(from, to - from, ...right.slice(start, end));
    }
    assert.deepEqual(rebuilt, right);
  }
});
