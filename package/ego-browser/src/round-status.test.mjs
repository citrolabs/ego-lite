import test from "node:test";
import assert from "node:assert/strict";

import {
  formatRoundStatus,
  recordRoundSpaceStatus,
  refreshRoundStatus,
  resetRoundStatus,
  touchRoundSpace,
} from "../dist/src/round-status.js";
import { sessionTurn } from "../dist/src/session-turn.js";

function page(label, title, openedBy = "agent") {
  return { label, title, targetId: `target-${label}`, openedBy };
}

function line(notices = []) {
  return formatRoundStatus(notices).line;
}

test("no operated space prints no status line", () => {
  resetRoundStatus();
  assert.equal(line(), "");
});

test("a ready space lists its Pages with JSON-quoted titles", () => {
  resetRoundStatus();
  touchRoundSpace(7, "采购调研");
  recordRoundSpaceStatus(7, {
    state: "ready",
    pages: [page("p1", "商品详情"), page("p2", "规格对比")],
  });
  assert.equal(line(), '[7 "采购调研" ready: p1 "商品详情", p2 "规格对比"]\n');
});

test("spaces are listed in first-operated order with their final state", () => {
  resetRoundStatus();
  touchRoundSpace(12, "报价整理");
  touchRoundSpace(7, "采购调研");
  touchRoundSpace(12, "报价整理");
  recordRoundSpaceStatus(7, {
    state: "ready",
    pages: [page("p2", "规格对比")],
  });
  recordRoundSpaceStatus(12, { state: "closed", pages: [] });
  assert.equal(
    line(),
    '[12 "报价整理" closed; 7 "采购调研" ready: p2 "规格对比"]\n',
  );
});

test("only ready and finished spaces list Pages", () => {
  resetRoundStatus();
  const cases = [
    [1, { state: "ready", pages: [] }, "ready"],
    [2, { state: "ready", pages: [page("p2", "")] }, 'ready: p2 ""'],
    [3, { state: "user_control", pages: null }, "user_control"],
    [
      4,
      {
        state: "finished",
        pages: [page("p1", "商品详情"), page("p2", "登录", "unknown")],
      },
      'finished: p1 "商品详情", p2 "登录" (user) | kept p1 for the user; when the user is done with it (including implicit closure like deciding, buying offline, or cancelling), claim the space and call finish({ keep: [] })',
    ],
    [5, { state: "closed", pages: [] }, "closed"],
  ];
  for (const [spaceId, status] of cases) {
    touchRoundSpace(spaceId, "");
    recordRoundSpaceStatus(spaceId, status);
  }
  touchRoundSpace(6, "");
  assert.equal(
    line(),
    `[${[...cases.map(([id, , text]) => `${id} "" ${text}`), '6 "" unknown (status not verified before exit, check listTaskSpaces())'].join("; ")}]\n`,
  );
});

test("titles keep separators as text and escape line breaks", () => {
  resetRoundStatus();
  touchRoundSpace(7, 'a "b"');
  recordRoundSpaceStatus(7, {
    state: "ready",
    pages: [page("p1", "x, y; (z)\nnext")],
  });
  assert.equal(line(), '[7 "a \\"b\\"" ready: p1 "x, y; (z)\\nnext"]\n');
});

test("unhandled Pages of listed spaces fold into the status line", () => {
  resetRoundStatus();
  touchRoundSpace(7, "research");
  recordRoundSpaceStatus(7, {
    state: "ready",
    pages: [page("p1", "Source"), page("p2", "Popup")],
  });
  const folded = {
    spaceId: 7,
    targetId: "target-p2",
    label: "p2",
    openerLabel: "p1",
    url: "https://example.test/popup",
  };
  const elsewhere = { spaceId: 9, targetId: "target-x", label: "p4" };

  const status = formatRoundStatus([folded, elsewhere]);

  assert.equal(
    status.line,
    '[7 "research" ready: p1 "Source", p2 "Popup" (new from p1)]\n',
  );
  assert.deepEqual(status.remainingNotices, [elsewhere]);
});

test("a ready space with five Pages of the current task suggests reusing one", () => {
  resetRoundStatus();
  const own = (label) => ({ ...page(label, label), createdInTask: true });
  const pages = [
    own("p1"),
    page("p2", "Sign in", "unknown"),
    page("p3", "kept by an earlier finish()"),
    own("p4"),
    own("p5"),
    own("p6"),
  ];
  touchRoundSpace(7, "research");
  recordRoundSpaceStatus(7, { state: "ready", pages });
  assert.doesNotMatch(line(), /you opened/, "four Pages give no suggestion");

  recordRoundSpaceStatus(7, { state: "ready", pages: [...pages, own("p7")] });
  assert.equal(
    line(),
    '[7 "research" ready: p1 "p1", p2 "Sign in" (user), p3 "kept by an earlier finish()", p4 "p4", p5 "p5", p6 "p6", p7 "p7"' +
      " | you opened 5 Pages (p1, p4, p5, p6, p7); keep at most 5 open — close finished extra Pages with page.close() or reuse them with goto()]\n",
  );

  recordRoundSpaceStatus(7, {
    state: "finished",
    pages: [...pages, own("p7")],
  });
  assert.doesNotMatch(line(), /you opened/, "only a ready space suggests it");
});

test("a finished space says to close the Pages the agent kept for the user", () => {
  resetRoundStatus();
  touchRoundSpace(7, "trip");
  recordRoundSpaceStatus(7, {
    state: "finished",
    pages: [page("p1", "A"), page("p2", "Sign in", "unknown"), page("p3", "B")],
  });
  assert.equal(
    line(),
    '[7 "trip" finished: p1 "A", p2 "Sign in" (user), p3 "B"' +
      " | kept p1, p3 for the user; when the user is done with them (including implicit closure like deciding, buying offline, or cancelling), claim the space and call finish({ keep: [] })]\n",
  );

  recordRoundSpaceStatus(7, {
    state: "finished",
    pages: [page("p2", "Sign in", "unknown")],
  });
  assert.equal(
    line(),
    '[7 "trip" finished: p2 "Sign in" (user)]\n',
    "only the user's own Pages remain: nothing for the agent to close",
  );

  recordRoundSpaceStatus(7, {
    state: "finished",
    pages: [page("p1", "A")],
    createdByUser: true,
  });
  assert.equal(
    line(),
    '[7 "trip" finished: p1 "A"]\n',
    "a Page kept in the user's own space is left to the user",
  );

  recordRoundSpaceStatus(7, { state: "ready", pages: [page("p1", "A")] });
  assert.doesNotMatch(line(), /kept/, "a ready space keeps nothing yet");
});

test("MCP turns emit keptHint using unified takeOverTaskSpace(spaceId) for agent-created spaces only", () => {
  const mcpTurn = Object.assign(new AbortController(), {
    mcpRequestId: "b".repeat(32),
  });
  sessionTurn.run(mcpTurn, () => {
    resetRoundStatus();
    touchRoundSpace(7, "trip");
    recordRoundSpaceStatus(7, {
      state: "finished",
      pages: [page("p1", "A"), page("p2", "Sign in", "unknown")],
    });
    assert.equal(
      line(),
      '[7 "trip" finished: p1 "A", p2 "Sign in" (user)' +
        " | kept p1 for the user; when the user is done with it (including implicit closure like deciding, buying offline, or cancelling), call takeOverTaskSpace(7) and finish({ keep: [] })]\n",
    );

    recordRoundSpaceStatus(7, {
      state: "finished",
      pages: [
        page("p1", "A"),
        page("p2", "Sign in", "unknown"),
        page("p3", "B"),
      ],
    });
    assert.equal(
      line(),
      '[7 "trip" finished: p1 "A", p2 "Sign in" (user), p3 "B"' +
        " | kept p1, p3 for the user; when the user is done with them (including implicit closure like deciding, buying offline, or cancelling), call takeOverTaskSpace(7) and finish({ keep: [] })]\n",
    );

    recordRoundSpaceStatus(7, {
      state: "finished",
      pages: [page("p2", "Sign in", "unknown")],
    });
    assert.equal(
      line(),
      '[7 "trip" finished: p2 "Sign in" (user)]\n',
      "only user Pages remain in MCP mode: no kept hint",
    );

    recordRoundSpaceStatus(7, {
      state: "finished",
      pages: [page("p1", "A")],
      createdByUser: true,
    });
    assert.equal(
      line(),
      '[7 "trip" finished: p1 "A"]\n',
      "a user-created space never emits keptHint in MCP mode",
    );
  });
});

test("refresh reads only spaces the agent may still operate", async () => {
  resetRoundStatus();
  const reads = [];
  const refresher = (id) => async () => {
    reads.push(id);
    return { state: "ready", pages: [page("p1", `fresh ${id}`)] };
  };
  touchRoundSpace(1, "", refresher(1));
  touchRoundSpace(2, "", refresher(2));
  touchRoundSpace(3, "", refresher(3));
  recordRoundSpaceStatus(1, { state: "ready", pages: [] });
  recordRoundSpaceStatus(2, { state: "user_control", pages: null });
  recordRoundSpaceStatus(3, { state: "finished", pages: [] });

  await refreshRoundStatus();

  assert.deepEqual(reads, [1]);
  assert.match(line(), /^\[1 "" ready: p1 "fresh 1"; 2 "" user_control;/);
});

test("unknown distinguishes a failed status check from a timeout", async () => {
  resetRoundStatus();
  touchRoundSpace(1, "", async () => {
    throw new Error("listTabs failed");
  });
  touchRoundSpace(2, "", () => new Promise(() => {}));
  recordRoundSpaceStatus(2, { state: "ready", pages: [page("p1", "stale")] });

  await refreshRoundStatus(20);

  assert.equal(
    line(),
    '[1 "" unknown (status check failed, check listTaskSpaces()); 2 "" unknown (round status deadline reached, check listTaskSpaces())]\n',
  );
});

test("a shared deadline explains why the next space was never checked", async (t) => {
  resetRoundStatus();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const checked = [];
  for (const id of [1, 2]) {
    touchRoundSpace(id, "", () => {
      checked.push(id);
      return new Promise(() => {});
    });
  }

  const refresh = refreshRoundStatus(20);
  t.mock.timers.tick(20);
  await refresh;

  assert.deepEqual(checked, [1]);
  assert.equal(
    line(),
    '[1 "" unknown (round status deadline reached, check listTaskSpaces()); 2 "" unknown (round status deadline reached, check listTaskSpaces())]\n',
  );
});

test("a timed-out refresh is aborted and its late cache writes are ignored", async () => {
  resetRoundStatus();
  let seenSignal;
  touchRoundSpace(7, "", (signal) => {
    seenSignal = signal;
    return new Promise(() => {});
  });

  await refreshRoundStatus(20);
  assert.equal(seenSignal.aborted, true, "the refresher is told to stop");

  recordRoundSpaceStatus(7, { state: "ready", pages: [page("p1", "late")] });
  assert.equal(
    line(),
    '[7 "" unknown (round status deadline reached, check listTaskSpaces())]\n',
  );
});
