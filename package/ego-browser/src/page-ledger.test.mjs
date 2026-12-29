import test from "node:test";
import assert from "node:assert/strict";
import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PageLedgerStore, runtimeInstanceId } from "../dist/src/page-ledger.js";

test("runtimeInstanceId is a pure browser-host identifier", () => {
  const first = runtimeInstanceId(42);
  const second = runtimeInstanceId(42);

  assert.equal(second, first);
  assert.equal(first, "browser-host:42");
});

async function withTempLedger(fn) {
  const rootDir = await mkdtemp(join(tmpdir(), "ego-page-ledger-test-"));
  try {
    return await fn(rootDir);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

/** Parse the highest-numbered version of one ledger, e.g. base "space-5@browser-a". */
async function readLatest(rootDir, base) {
  const versions = (await readdir(rootDir))
    .map((name) => ({
      name,
      seq: Number(new RegExp(`^${base}\\.(\\d+)\\.json$`).exec(name)?.[1]),
    }))
    .filter((file) => Number.isInteger(file.seq))
    .sort((a, b) => b.seq - a.seq);
  assert.ok(versions.length > 0, `no ledger version for ${base}`);
  return JSON.parse(await readFile(join(rootDir, versions[0].name), "utf8"));
}

function sharingViolation(code, syscall) {
  const error = new Error(`${code}: operation not permitted, ${syscall}`);
  error.code = code;
  return error;
}

test("page labels survive a new process and are never reused", async () => {
  await withTempLedger(async (rootDir) => {
    const firstRound = new PageLedgerStore({ rootDir });
    const first = await firstRound.addPage(7, "target-a");

    assert.equal(first.label, "p1");
    assert.equal(first.targetId, "target-a");

    const secondRound = new PageLedgerStore({ rootDir });
    assert.deepEqual(await secondRound.getPage(7, "p1"), first);

    await secondRound.closePage(7, "p1");
    await assert.rejects(
      () => secondRound.getPage(7, "p1"),
      /page p1 was closed/,
    );

    const next = await secondRound.addPage(7, "target-b");
    assert.equal(next.label, "p2");
  });
});

test("Page ref state survives a process restart but not a browser restart or Page close", async () => {
  await withTempLedger(async (rootDir) => {
    const first = new PageLedgerStore({
      rootDir,
      browserInstanceId: "browser-a",
    });
    await first.addPage(7, "page-a");
    const refs = {
      nextRef: 3,
      refs: [
        {
          refId: "1",
          backendNodeId: 42,
          documentId: "document-a",
          active: false,
        },
        {
          refId: "2",
          backendNodeId: 43,
          documentId: "document-a",
          active: true,
        },
      ],
    };
    await first.setPageRefs(7, "p1", refs);
    const resumed = new PageLedgerStore({
      rootDir,
      browserInstanceId: "browser-a",
    });
    assert.deepEqual((await resumed.getPage(7, "p1")).refs, refs);
    const copy = await resumed.read(7);
    copy.pages.p1.refs.refs[0].active = false;
    copy.pages.p1.refs.nextRef = 1;
    assert.deepEqual((await resumed.read(7)).pages.p1.refs, refs);
    const restarted = new PageLedgerStore({
      rootDir,
      browserInstanceId: "browser-b",
    });
    await assert.rejects(
      () => restarted.getPage(7, "p1"),
      /page label not found/,
    );
    await resumed.closePage(7, "p1");
    assert.deepEqual((await resumed.read(7)).pages, {});
  });
});

test("a newly created space atomically replaces stale state with agent page p1", async () => {
  await withTempLedger(async (rootDir) => {
    const store = new PageLedgerStore({
      rootDir,
      browserInstanceId: "browser-current",
    });
    await store.addPage(7, "target-stale");
    await store.closePage(7, "p1");

    const initial = await store.initializeCreatedSpace(7, "target-initial");

    assert.deepEqual(initial, {
      label: "p1",
      targetId: "target-initial",
      openedBy: "agent",
      createdInTask: true,
    });
    assert.deepEqual(await store.read(7), {
      browserInstanceId: "browser-current",
      spaceId: 7,
      nextLabel: 2,
      usedLabels: ["p1"],
      releasedLabels: [],
      initialized: true,
      userControlPending: false,
      unmanagedTargets: {},
      retainedTargets: [],
      budgetTracked: true,
      pages: {
        p1: {
          targetId: "target-initial",
          openedBy: "agent",
          createdInTask: true,
        },
      },
    });

    const next = await store.addPage(7, "target-next");
    assert.equal(next.label, "p2");
  });
});

test("a reused space id starts conservatively in a new browser instance", async () => {
  await withTempLedger(async (rootDir) => {
    const firstBrowser = new PageLedgerStore({
      rootDir,
      browserInstanceId: "browser-a",
    });
    await firstBrowser.addPage(7, "target-from-browser-a");

    const secondBrowser = new PageLedgerStore({
      rootDir,
      browserInstanceId: "browser-b",
    });
    const fresh = await secondBrowser.read(7);
    assert.equal(fresh.initialized, false);
    assert.deepEqual(fresh.pages, {});

    const baseline = await secondBrowser.reconcile(7, ["target-existing"], {
      assignLabels: true,
    });
    assert.deepEqual(baseline.pages, {
      p1: { targetId: "target-existing", openedBy: "unknown" },
    });

    const persisted = await readLatest(rootDir, "space-7@browser-b");
    assert.equal(persisted.browserInstanceId, "browser-b");
  });
});

test("concurrent browser instances keep separate ledgers for the same space id", async () => {
  await withTempLedger(async (rootDir) => {
    const browserA = new PageLedgerStore({
      rootDir,
      browserInstanceId: "browser-host:101",
    });
    const browserB = new PageLedgerStore({
      rootDir,
      browserInstanceId: "browser-host:202",
    });

    const pageA = await browserA.initializeCreatedSpace(1, "target-a");
    const pageB = await browserB.initializeCreatedSpace(1, "target-b");
    await browserB.addPage(1, "target-b2");
    await browserA.addPage(1, "target-a2");

    assert.deepEqual(await browserA.getPage(1, "p1"), pageA);
    assert.deepEqual(await browserB.getPage(1, "p1"), pageB);
    assert.equal((await browserA.getPage(1, "p2")).targetId, "target-a2");
    assert.equal((await browserB.getPage(1, "p2")).targetId, "target-b2");

    await browserB.discard(1);
    assert.deepEqual(await browserA.getPage(1, "p1"), pageA);
    assert.deepEqual((await readdir(rootDir)).sort(), [
      "space-1@browser-host-101.2.json",
    ]);
  });
});

test("a shared-name ledger from this browser instance moves to its own file", async () => {
  await withTempLedger(async (rootDir) => {
    const legacyPath = join(rootDir, "space-7.json");
    await writeFile(
      legacyPath,
      JSON.stringify({
        browserInstanceId: "browser-host:101",
        spaceId: 7,
        nextLabel: 2,
        usedLabels: ["p1"],
        releasedLabels: [],
        initialized: true,
        userControlPending: false,
        unmanagedTargets: {},
        pages: {
          p1: { targetId: "target-live", openedBy: "agent" },
        },
      }),
    );

    const otherBrowser = new PageLedgerStore({
      rootDir,
      browserInstanceId: "browser-host:202",
    });
    assert.deepEqual((await otherBrowser.read(7)).pages, {});
    await readFile(legacyPath, "utf8");

    const sameBrowser = new PageLedgerStore({
      rootDir,
      browserInstanceId: "browser-host:101",
    });
    assert.equal((await sameBrowser.getPage(7, "p1")).targetId, "target-live");
    await assert.rejects(() => readFile(legacyPath, "utf8"), {
      code: "ENOENT",
    });
    assert.equal(
      (await readLatest(rootDir, "space-7@browser-host-101")).pages.p1.targetId,
      "target-live",
    );
  });
});

test("a ledger from before instance ids is preserved and backfilled", async () => {
  await withTempLedger(async (rootDir) => {
    const path = join(rootDir, "space-7.json");
    await writeFile(
      path,
      JSON.stringify({
        spaceId: 7,
        nextLabel: 2,
        usedLabels: ["p1"],
        releasedLabels: [],
        initialized: true,
        userControlPending: false,
        unmanagedTargets: {},
        pages: {
          p1: { targetId: "target-live", openedBy: "agent" },
        },
      }),
    );

    const store = new PageLedgerStore({
      rootDir,
      browserInstanceId: "browser-current",
    });
    assert.deepEqual(await store.getPage(7, "p1"), {
      label: "p1",
      targetId: "target-live",
      openedBy: "agent",
      createdInTask: true,
    });
    assert.equal(
      (await readLatest(rootDir, "space-7@browser-current")).browserInstanceId,
      "browser-current",
    );
    await assert.rejects(() => readFile(path, "utf8"), { code: "ENOENT" });
  });
});

test("expired ledgers from other browser instances are removed", async () => {
  await withTempLedger(async (rootDir) => {
    const stalePath = join(rootDir, "space-99.json");
    await writeFile(
      stalePath,
      JSON.stringify({
        browserInstanceId: "browser-a",
        spaceId: 99,
        nextLabel: 1,
        usedLabels: [],
        releasedLabels: [],
        initialized: true,
        userControlPending: false,
        unmanagedTargets: {},
        pages: {},
      }),
    );
    await utimes(stalePath, new Date(0), new Date(0));
    const staleVersionPath = join(rootDir, "space-98@browser-a.3.json");
    await writeFile(
      staleVersionPath,
      JSON.stringify({ browserInstanceId: "browser-a", spaceId: 98 }),
    );
    await utimes(staleVersionPath, new Date(0), new Date(0));

    const secondBrowser = new PageLedgerStore({
      rootDir,
      browserInstanceId: "browser-b",
      staleAfterMs: 1_000,
      now: () => 10_000,
    });
    await secondBrowser.read(7);

    await assert.rejects(() => readFile(stalePath, "utf8"), {
      code: "ENOENT",
    });
    await assert.rejects(() => readFile(staleVersionPath, "utf8"), {
      code: "ENOENT",
    });
  });
});

test("writes use a complete ledger document", async () => {
  await withTempLedger(async (rootDir) => {
    const store = new PageLedgerStore({ rootDir });
    await store.addPage(5, "target-a");

    const parsed = await readLatest(rootDir, "space-5");
    assert.deepEqual(parsed, {
      spaceId: 5,
      nextLabel: 2,
      usedLabels: ["p1"],
      releasedLabels: [],
      initialized: true,
      userControlPending: false,
      unmanagedTargets: {},
      retainedTargets: [],
      budgetTracked: true,
      pages: {
        p1: {
          targetId: "target-a",
          openedBy: "agent",
          createdInTask: true,
        },
      },
    });
  });
});

test("each write creates a new version and removes the superseded ones", async () => {
  await withTempLedger(async (rootDir) => {
    const store = new PageLedgerStore({ rootDir });
    await store.addPage(5, "target-a");
    assert.deepEqual(await readdir(rootDir), ["space-5.1.json"]);

    await store.addPage(5, "target-b");
    assert.deepEqual(await readdir(rootDir), ["space-5.2.json"]);
    assert.deepEqual(
      Object.keys((await readLatest(rootDir, "space-5")).pages),
      ["p1", "p2"],
    );
  });
});

test("a superseded version held open by another process is left behind and ignored", async () => {
  await withTempLedger(async (rootDir) => {
    // Windows refuses to delete (or rename over) a file that another process
    // holds without delete sharing. Only the removal is affected: the next
    // version is still created, and readers pick it up.
    let held;
    const store = new PageLedgerStore({
      rootDir,
      remove: async (path) => {
        if (path === held) throw sharingViolation("EBUSY", "unlink");
        await rm(path, { force: true });
      },
    });
    await store.addPage(5, "target-a");
    held = join(rootDir, "space-5.1.json");

    const page = await store.addPage(5, "target-b");

    assert.equal(page.label, "p2");
    assert.deepEqual((await readdir(rootDir)).sort(), [
      "space-5.1.json",
      "space-5.2.json",
    ]);
    const nextRound = new PageLedgerStore({ rootDir });
    assert.deepEqual(Object.keys((await nextRound.read(5)).pages), [
      "p1",
      "p2",
    ]);

    held = undefined;
    await store.addPage(5, "target-c");
    assert.deepEqual(await readdir(rootDir), ["space-5.3.json"]);
  });
});

test("reconcile returns private mutable data even after writing a new version", async () => {
  await withTempLedger(async (rootDir) => {
    const store = new PageLedgerStore({ rootDir });
    await store.addPage(5, "target-a");
    await store.setPageRefs(5, "p1", {
      nextRef: 2,
      refs: [{ refId: "1", backendNodeId: 42, active: true }],
    });
    const before = await store.read(5, "snapshot");
    const result = await store.reconcile(5, ["target-a", "target-b"], {
      assignLabels: true,
    });
    const after = await store.read(5, "snapshot");
    assert.deepEqual(result, after);
    result.usedLabels.pop();
    delete result.pages.p2;
    result.pages.p1.refs.refs[0].active = false;
    assert.deepEqual(before.usedLabels, ["p1"]);
    assert.deepEqual(after.usedLabels, ["p1", "p2"]);
    assert.equal(after.pages.p2.targetId, "target-b");
    assert.equal(after.pages.p1.refs.refs[0].active, true);
    assert.deepEqual(await store.read(5), after);
  });
});

test("guarded ref writes freeze their export before yielding and keep old ledgers readable", async () => {
  await withTempLedger(async (rootDir) => {
    const store = new PageLedgerStore({ rootDir });
    await store.addPage(5, "page-a");
    const path = join(rootDir, "space-5.1.json");
    const old = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify(old, null, 2));
    const page = await store.getPage(5, "p1", "snapshot");
    const exported = {
      nextRef: 2,
      refs: [{ refId: "1", backendNodeId: 31, active: true }],
    };
    const saving = store.setPageRefs(5, "p1", exported, page);
    assert.throws(() => (exported.refs[0].backendNodeId = 18), TypeError);
    assert.throws(() => exported.refs.pop(), TypeError);
    assert.throws(() => (exported.nextRef = 1), TypeError);
    await saving;
    const fresh = new PageLedgerStore({ rootDir });
    assert.deepEqual((await fresh.getPage(5, "p1")).refs, exported);
    const copy = structuredClone(exported);
    await fresh.setPageRefs(5, "p1", copy);
    copy.refs[0].backendNodeId = 44;
    assert.deepEqual((await store.getPage(5, "p1")).refs, exported);
  });
});

test("guarded ref writes cannot publish over a version still being written", async () => {
  await withTempLedger(async (rootDir) => {
    const reader = new PageLedgerStore({ rootDir });
    await reader.addPage(5, "target-a");
    const original = await reader.getPage(5, "p1", "snapshot");
    const next = join(rootDir, "space-5.2.json");
    const pending = await reader.read(5);
    const state = (backendNodeId) => ({
      nextRef: 2,
      refs: [{ refId: "1", active: true, backendNodeId }],
    });
    // A writer has reserved version 2 and has not finished its JSON yet.
    await writeFile(next, '{"spaceId":5,');
    assert.deepEqual(await reader.getPage(5, "p1"), original);
    await assert.rejects(
      reader.setPageRefs(5, "p1", state(42), original),
      /Page refs changed/,
    );
    assert.equal(await readFile(next, "utf8"), '{"spaceId":5,');
    pending.pages.p1.refs = state(99);
    await writeFile(next, JSON.stringify(pending));
    const current = await reader.getPage(5, "p1", "snapshot");
    assert.deepEqual(current.refs, state(99));
    await reader.setPageRefs(5, "p1", state(99), current);
    assert.deepEqual((await reader.getPage(5, "p1")).refs, state(99));
  });
});

test("concurrent ref writers cannot reuse a public id for different nodes", async () => {
  await withTempLedger(async (rootDir) => {
    const a = new PageLedgerStore({ rootDir });
    const b = new PageLedgerStore({ rootDir });
    await a.addPage(5, "page-a");
    const initial = await Promise.all(
      [a, b].map((store) => store.getPage(5, "p1", "snapshot")),
    );
    const results = await Promise.allSettled(
      [a, b].map((store, i) =>
        store.setPageRefs(
          5,
          "p1",
          {
            nextRef: 2,
            refs: [{ refId: "1", active: true, backendNodeId: i + 45 }],
          },
          initial[i],
        ),
      ),
    );
    const failed = results.filter((r) => r.status === "rejected");
    assert.equal(failed.length, 1);
    assert.match(failed[0].reason.message, /Page refs changed/);
    const winner = results.findIndex((r) => r.status === "fulfilled");
    assert.equal(
      (await b.getPage(5, "p1")).refs.refs[0].backendNodeId,
      winner + 45,
    );
    assert.ok(initial.every((item) => item.refs === undefined));
  });
});

test("ref writes isolate pages and reject a replaced Page or retired mapping", async () => {
  await withTempLedger(async (rootDir) => {
    const a = new PageLedgerStore({ rootDir });
    const b = new PageLedgerStore({ rootDir });
    await a.addPage(5, "page-a");
    await a.addPage(5, "page-b");
    const initial = {
      nextRef: 2,
      refs: [
        { refId: "1", active: true, backendNodeId: 14, rowContext: "order" },
      ],
    };
    await a.setPageRefs(5, "p1", initial);
    const basis = await a.getPage(5, "p1", "snapshot");
    const second = await b.getPage(5, "p2", "snapshot");
    const next = {
      nextRef: 3,
      refs: [...initial.refs, { refId: "2", active: true, backendNodeId: 17 }],
    };
    await Promise.all([
      a.setPageRefs(5, "p1", next, basis),
      b.setPageRefs(5, "p2", initial, second),
    ]);
    assert.deepEqual((await a.getPage(5, "p1")).refs, next);
    assert.deepEqual((await a.getPage(5, "p2")).refs, initial);
    assert.deepEqual(basis.refs, initial);
    assert.equal(second.refs, undefined);
    const published = await a.getPage(5, "p1", "snapshot");
    const retired = structuredClone(next);
    retired.refs[0].active = false;
    retired.refs[0].rowRetired = true;
    await b.setPageRefs(5, "p1", retired);
    await assert.rejects(
      a.setPageRefs(5, "p1", next, published),
      /Page refs changed/,
    );
    assert.deepEqual((await a.getPage(5, "p1")).refs, retired);
    assert.deepEqual(published.refs, next);
    await b.initializeCreatedSpace(5, "other-page");
    await assert.rejects(
      a.setPageRefs(5, "p1", next, { ...basis, refs: undefined }),
      /Page refs changed/,
    );
    assert.equal((await a.getPage(5, "p1")).refs, undefined);
  });
});

test("snapshot readers reuse one immutable version and notice replacement, including sequence reuse", async () => {
  await withTempLedger(async (rootDir) => {
    const reader = new PageLedgerStore({ rootDir });
    const writer = new PageLedgerStore({ rootDir });
    const latest = () => reader.read(5, "snapshot");
    await writer.addPage(5, "target-a");
    const initial = await latest();
    assert.equal(await latest(), initial);
    await writer.discard(5);
    await writer.addPage(5, "target-b");
    assert.equal((await latest()).pages.p1.targetId, "target-b");
    const refs = {
      nextRef: 2,
      refs: [{ refId: "1", backendNodeId: 42, active: true }],
    };
    await writer.setPageRefs(5, "p1", refs);
    const version = await latest();
    const page = await reader.getPage(5, "p1", "snapshot");
    assert.equal(page.refs, version.pages.p1.refs);
    assert.throws(() => (page.refs.refs[0].active = false), TypeError);
    assert.throws(() => version.usedLabels.pop(), TypeError);
    const ordinary = await reader.getPage(5, "p1");
    ordinary.refs.refs[0].active = false;
    assert.deepEqual((await latest()).pages.p1.refs, refs);
    const next = join(rootDir, "space-5.3.json");
    await writeFile(next, "{");
    assert.equal(await latest(), version);
    const updated = await writer.read(5);
    updated.pages.p1.refs.refs[0].active = false;
    await writeFile(next, JSON.stringify(updated));
    assert.equal((await latest()).pages.p1.refs.refs[0].active, false);
    await writer.closePage(5, "p1");
    await assert.rejects(reader.getPage(5, "p1", "snapshot"), /closed/);
    await writer.discard(5);
    assert.deepEqual((await latest()).pages, {});
  });
});

test(
  "a cached snapshot still reopens its file and reports a denied read",
  {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  },
  async () => {
    await withTempLedger(async (rootDir) => {
      const store = new PageLedgerStore({ rootDir, sleep: async () => {} });
      await store.addPage(5, "target");
      const original = await store.read(5, "snapshot");
      const path = join(rootDir, "space-5.1.json");
      await chmod(path, 0);
      try {
        await assert.rejects(store.read(5, "snapshot"), /EACCES|EPERM/);
      } finally {
        await chmod(path, 0o600);
      }
      assert.deepEqual(await store.read(5, "snapshot"), original);
    });
  },
);

test("readers can fall back but addPage waits for pending refs", async () => {
  await withTempLedger(async (rootDir) => {
    const path = join(rootDir, "space-5.2.json");
    const store = new PageLedgerStore({
      rootDir,
      sleep: async () => {
        await writeFile(path, JSON.stringify(pending));
      },
    });
    await store.addPage(5, "target-a");
    const pending = await store.read(5);
    pending.pages.p1.refs = {
      nextRef: 2,
      refs: [{ refId: "1", active: true, backendNodeId: 99 }],
    };
    await writeFile(path, '{"spaceId": 5,');
    assert.deepEqual(Object.keys((await store.read(5)).pages), ["p1"]);
    const page = await store.addPage(5, "target-b");
    assert.equal(page.label, "p2");
    assert.deepEqual(
      (await store.getPage(5, "p1")).refs,
      pending.pages.p1.refs,
    );
    assert.deepEqual(await readdir(rootDir), ["space-5.3.json"]);
  });
});

/** A store whose reads of `locked.path` fail with `code` until `locked.until` attempts. */
function lockedStore(rootDir, locked, options = {}) {
  const sleeps = [];
  const store = new PageLedgerStore({
    ...options,
    rootDir,
    read: async (path) => {
      if (path === locked.path && locked.attempts++ < locked.until) {
        throw sharingViolation(locked.code, "open");
      }
      return readFile(path, "utf8");
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { store, sleeps };
}

test("snapshot readers do not read past an inaccessible current version", async () => {
  await withTempLedger(async (rootDir) => {
    const locked = {
      path: undefined,
      attempts: 0,
      until: Infinity,
      code: "EBUSY",
    };
    const { store } = lockedStore(rootDir, locked);
    await store.addPage(5, "target-a");
    await store.read(5, "snapshot");
    locked.path = join(rootDir, "space-5.1.json");
    await assert.rejects(store.read(5, "snapshot"), /EBUSY/);
  });
});

test("a current version held open by another process is reported, never replaced", async () => {
  await withTempLedger(async (rootDir) => {
    // Windows refuses to open a file that another process holds without read
    // sharing (EBUSY/EPERM/EACCES). That version is still the current ledger:
    // reading past it would lose every Page label, and writing the resulting
    // empty ledger as the next version would make the loss permanent.
    const locked = {
      path: undefined,
      attempts: 0,
      until: Infinity,
      code: "EBUSY",
    };
    const { store, sleeps } = lockedStore(rootDir, locked);
    await store.addPage(5, "target-a");
    await store.addPage(5, "target-b");
    locked.path = join(rootDir, "space-5.2.json");

    await assert.rejects(
      () => store.read(5),
      /^LedgerLockedError: cannot read page ledger .*space-5\.2\.json: EBUSY: .*Another process holds the file open/,
    );
    await assert.rejects(() => store.addPage(5, "target-c"), /EBUSY/);
    await assert.rejects(() => store.getPage(5, "p1"), /EBUSY/);

    assert.deepEqual(await readdir(rootDir), ["space-5.2.json"]);
    assert.equal(sleeps.length, 30, "ten retries per load");
    assert.deepEqual(sleeps.slice(0, 6), [20, 40, 80, 160, 250, 250]);

    locked.until = 0;
    assert.deepEqual(Object.keys((await store.read(5)).pages), ["p1", "p2"]);
    assert.equal((await store.addPage(5, "target-c")).label, "p3");
    assert.deepEqual(await readdir(rootDir), ["space-5.3.json"]);
  });
});

test("a current version held open briefly is read once it is released", async () => {
  await withTempLedger(async (rootDir) => {
    const locked = { path: undefined, attempts: 0, until: 3, code: "EPERM" };
    const { store, sleeps } = lockedStore(rootDir, locked);
    await store.addPage(5, "target-a");
    locked.path = join(rootDir, "space-5.1.json");

    const page = await store.addPage(5, "target-b");

    assert.equal(page.label, "p2");
    assert.deepEqual(sleeps, [20, 40, 80]);
    assert.deepEqual(await readdir(rootDir), ["space-5.2.json"]);
  });
});

test("a locked shared-name ledger is not migrated to an empty one", async () => {
  await withTempLedger(async (rootDir) => {
    await writeFile(
      join(rootDir, "space-5.json"),
      JSON.stringify({
        browserInstanceId: "browser-a",
        spaceId: 5,
        nextLabel: 2,
        usedLabels: ["p1"],
        pages: { p1: { targetId: "target-a", openedBy: "agent" } },
      }),
    );
    const locked = {
      path: join(rootDir, "space-5.json"),
      attempts: 0,
      until: Infinity,
      code: "EACCES",
    };
    const { store } = lockedStore(rootDir, locked, {
      browserInstanceId: "browser-a",
    });

    await assert.rejects(
      () => store.read(5),
      /cannot read page ledger .*EACCES/,
    );

    assert.deepEqual(await readdir(rootDir), ["space-5.json"]);
    locked.until = 0;
    assert.deepEqual(Object.keys((await store.read(5)).pages), ["p1"]);
  });
});

test("concurrent writers never lose each other's update", async () => {
  await withTempLedger(async (rootDir) => {
    const roundA = new PageLedgerStore({ rootDir });
    const roundB = new PageLedgerStore({ rootDir });
    await roundA.addPage(5, "target-seed");

    const [pageA, pageB] = await Promise.all([
      roundA.addPage(5, "target-a"),
      roundB.addPage(5, "target-b"),
    ]);

    assert.notEqual(pageA.label, pageB.label);
    const ledger = await roundA.read(5);
    assert.deepEqual(
      Object.values(ledger.pages)
        .map((page) => page.targetId)
        .sort(),
      ["target-a", "target-b", "target-seed"],
    );
    assert.deepEqual(ledger.usedLabels, ["p1", "p2", "p3"]);
    assert.deepEqual(await readdir(rootDir), ["space-5.3.json"]);
  });
});

test("discard tolerates a version that cannot be removed yet", async () => {
  await withTempLedger(async (rootDir) => {
    const store = new PageLedgerStore({
      rootDir,
      remove: async () => {
        throw sharingViolation("EPERM", "unlink");
      },
    });
    await store.addPage(5, "target-a");

    await store.discard(5);

    assert.deepEqual(await readdir(rootDir), ["space-5.1.json"]);
  });
});

test("old ledger metadata is accepted and removed on the next write", async () => {
  await withTempLedger(async (rootDir) => {
    const path = join(rootDir, "space-12.json");
    await writeFile(
      path,
      JSON.stringify({
        spaceId: 12,
        version: 4,
        writerRound: "old-round",
        nextLabel: 2,
        usedLabels: ["p1"],
        releasedLabels: [],
        initialized: true,
        unmanagedTargets: {},
        pages: {
          p1: {
            targetId: "target-old",
            openedBy: "agent",
            openedAt: 100,
            lastUsedAt: 200,
          },
        },
        touchedAt: 200,
      }),
    );
    const store = new PageLedgerStore({ rootDir });

    assert.deepEqual(await store.getPage(12, "p1"), {
      label: "p1",
      targetId: "target-old",
      openedBy: "agent",
      createdInTask: true,
    });
    await store.addPage(12, "target-new");

    await assert.rejects(() => readFile(path, "utf8"), { code: "ENOENT" });
    const persisted = await readLatest(rootDir, "space-12");
    assert.equal(Object.hasOwn(persisted, "version"), false);
    assert.equal(Object.hasOwn(persisted, "writerRound"), false);
    assert.equal(Object.hasOwn(persisted, "touchedAt"), false);
    assert.equal(Object.hasOwn(persisted.pages.p1, "openedAt"), false);
    assert.equal(Object.hasOwn(persisted.pages.p1, "lastUsedAt"), false);
  });
});

test("old handoff baselines migrate to a pending user-control boundary", async () => {
  await withTempLedger(async (rootDir) => {
    const path = join(rootDir, "space-13.json");
    await writeFile(
      path,
      JSON.stringify({
        spaceId: 13,
        nextLabel: 2,
        usedLabels: ["p1"],
        releasedLabels: [],
        initialized: true,
        handoffBaseline: ["target-agent"],
        unmanagedTargets: {},
        pages: {
          p1: { targetId: "target-agent", openedBy: "agent" },
        },
      }),
    );
    const store = new PageLedgerStore({ rootDir });

    const restored = await store.read(13);
    assert.equal(restored.userControlPending, true);

    await store.reconcile(13, ["target-agent", "target-user"], {
      assignLabels: true,
    });
    const persisted = await readLatest(rootDir, "space-13");
    assert.equal(persisted.userControlPending, false);
    assert.equal(Object.hasOwn(persisted, "handoffBaseline"), false);
    assert.deepEqual(persisted.pages.p2, {
      targetId: "target-user",
      openedBy: "unknown",
    });
  });
});

test("legacy user origins are read conservatively as unknown", async () => {
  await withTempLedger(async (rootDir) => {
    const path = join(rootDir, "space-14.json");
    await writeFile(
      path,
      JSON.stringify({
        spaceId: 14,
        nextLabel: 2,
        usedLabels: ["p1"],
        releasedLabels: [],
        initialized: true,
        unmanagedTargets: { "target-unmanaged": "user" },
        pages: {
          p1: { targetId: "target-managed", openedBy: "user" },
        },
      }),
    );

    const restored = await new PageLedgerStore({ rootDir }).read(14);

    assert.equal(restored.pages.p1.openedBy, "unknown");
    assert.equal(restored.unmanagedTargets["target-unmanaged"], "unknown");
  });
});

test("a label released by an earlier runtime stays retired and its tab becomes a new Page", async () => {
  await withTempLedger(async (rootDir) => {
    const path = join(rootDir, "space-3.json");
    await writeFile(
      path,
      JSON.stringify({
        spaceId: 3,
        nextLabel: 2,
        usedLabels: ["p1"],
        releasedLabels: ["p1"],
        initialized: true,
        userControlPending: false,
        unmanagedTargets: { "target-user": "unknown" },
        pages: {},
      }),
    );
    const store = new PageLedgerStore({ rootDir });
    await assert.rejects(() => store.getPage(3, "p1"), /page p1 was released/);

    const reconciled = await store.reconcile(3, ["target-user"], {
      assignLabels: true,
    });
    assert.deepEqual(reconciled.pages, {
      p2: { targetId: "target-user", openedBy: "unknown" },
    });
    assert.deepEqual(reconciled.unmanagedTargets, {});
  });
});

test("different spaces update independently", async () => {
  await withTempLedger(async (rootDir) => {
    const first = new PageLedgerStore({ rootDir });
    const second = new PageLedgerStore({ rootDir });

    const [pageA, pageB] = await Promise.all([
      first.addPage(1, "target-a"),
      second.addPage(2, "target-b"),
    ]);

    assert.equal(pageA.label, "p1");
    assert.equal(pageB.label, "p1");
  });
});

test("discard removes one completed space without affecting another", async () => {
  await withTempLedger(async (rootDir) => {
    const store = new PageLedgerStore({ rootDir });
    await store.addPage(7, "target-7");
    await store.addPage(8, "target-8");

    await store.discard(7);

    assert.deepEqual((await store.read(7)).pages, {});
    assert.deepEqual((await store.read(8)).pages, {
      p1: { targetId: "target-8", openedBy: "agent", createdInTask: true },
    });
  });
});

test("reconciliation removes missing targets but permanently retires their labels", async () => {
  await withTempLedger(async (rootDir) => {
    const store = new PageLedgerStore({ rootDir });
    await store.addPage(4, "target-live");
    await store.addPage(4, "target-closed");

    const reconciled = await store.reconcile(4, ["target-live"]);

    assert.deepEqual(Object.keys(reconciled.pages), ["p1"]);
    assert.deepEqual(reconciled.usedLabels, ["p1", "p2"]);
    await assert.rejects(() => store.getPage(4, "p2"), /page p2 was closed/);
    const next = await store.addPage(4, "target-next");
    assert.equal(next.label, "p3");
  });
});

test("reconciliation leaves the ledger unchanged when every target is live", async () => {
  await withTempLedger(async (rootDir) => {
    const store = new PageLedgerStore({ rootDir });
    await store.addPage(6, "target-live");
    const before = await store.read(6);

    const after = await store.reconcile(6, ["target-live", "target-unknown"]);

    assert.deepEqual(after.pages, before.pages);
  });
});

test("reconciliation labels the first control baseline as unknown and later tabs as the agent's", async () => {
  await withTempLedger(async (rootDir) => {
    const store = new PageLedgerStore({ rootDir });

    const baseline = await store.reconcile(8, ["target-user"], {
      assignLabels: true,
    });
    assert.deepEqual(baseline.pages, {
      p1: { targetId: "target-user", openedBy: "unknown" },
    });
    assert.deepEqual(baseline.unmanagedTargets, {});

    const reconciled = await store.reconcile(
      8,
      ["target-user", "target-popup"],
      { assignLabels: true },
    );
    assert.deepEqual(reconciled.pages.p2, {
      targetId: "target-popup",
      openedBy: "agent",
      createdInTask: true,
    });
  });
});

test("without control, reconciliation records no new tabs and keeps the boundary pending", async () => {
  await withTempLedger(async (rootDir) => {
    const store = new PageLedgerStore({ rootDir });
    await store.addPage(8, "target-agent");
    await store.beginUserControl(8);

    const userOwned = await store.reconcile(8, ["target-agent", "target-user"]);
    assert.deepEqual(Object.keys(userOwned.pages), ["p1"]);
    assert.equal(userOwned.userControlPending, true);

    const claimed = await store.reconcile(8, ["target-agent", "target-user"], {
      assignLabels: true,
    });
    assert.deepEqual(claimed.pages.p2, {
      targetId: "target-user",
      openedBy: "unknown",
    });
  });
});

test("tabs opened during handoff become unknown-origin Pages after takeover", async () => {
  await withTempLedger(async (rootDir) => {
    const firstRound = new PageLedgerStore({ rootDir });
    await firstRound.addPage(8, "target-agent");
    await firstRound.beginUserControl(8);

    const secondRound = new PageLedgerStore({ rootDir });
    const afterTakeover = await secondRound.reconcile(
      8,
      ["target-agent", "target-user"],
      { assignLabels: true },
    );

    assert.equal(afterTakeover.userControlPending, false);
    assert.deepEqual(afterTakeover.pages, {
      p1: { targetId: "target-agent", openedBy: "agent", createdInTask: true },
      p2: { targetId: "target-user", openedBy: "unknown" },
    });

    const laterAgentPopup = await secondRound.reconcile(
      8,
      ["target-agent", "target-user", "target-popup"],
      { assignLabels: true },
    );
    assert.equal(laterAgentPopup.pages.p3.targetId, "target-popup");
    assert.equal(laterAgentPopup.pages.p3.openedBy, "agent");
    assert.equal(laterAgentPopup.pages.p3.createdInTask, true);
  });
});

test("an anchor the user navigated becomes an unknown-origin Page at the control boundary", async () => {
  await withTempLedger(async (rootDir) => {
    const store = new PageLedgerStore({ rootDir });
    await store.reconcile(10, [], { assignLabels: true });
    await store.keepUnmanaged(10, "target-anchor", "agent");
    await store.keepUnmanaged(10, "target-blank-anchor", "agent");

    const ownRound = await store.reconcile(
      10,
      ["target-anchor", "target-blank-anchor"],
      { assignLabels: true, blankTargetIds: [] },
    );
    assert.deepEqual(
      ownRound.pages,
      {},
      "outside a boundary anchors stay anchors",
    );

    await store.beginUserControl(10);
    const afterTakeover = await store.reconcile(
      10,
      ["target-anchor", "target-blank-anchor"],
      { assignLabels: true, blankTargetIds: ["target-blank-anchor"] },
    );
    assert.deepEqual(afterTakeover.pages, {
      p1: { targetId: "target-anchor", openedBy: "unknown" },
    });
    assert.deepEqual(afterTakeover.unmanagedTargets, {
      "target-blank-anchor": "agent",
    });
  });
});

test("an explicitly unmanaged anchor is not adopted during reconciliation", async () => {
  await withTempLedger(async (rootDir) => {
    const store = new PageLedgerStore({ rootDir });
    await store.reconcile(10, [], { assignLabels: true });
    await store.keepUnmanaged(10, "target-anchor", "agent");

    const reconciled = await store.reconcile(10, ["target-anchor"], {
      assignLabels: true,
    });

    assert.deepEqual(reconciled.pages, {});
    assert.equal(reconciled.unmanagedTargets["target-anchor"], "agent");
  });
});

test("agent Pages of an earlier runtime's active ledger keep counting against the budget", async () => {
  await withTempLedger(async (rootDir) => {
    await writeFile(
      join(rootDir, "space-9.json"),
      JSON.stringify({
        spaceId: 9,
        nextLabel: 3,
        usedLabels: ["p1", "p2"],
        releasedLabels: [],
        initialized: true,
        userControlPending: false,
        unmanagedTargets: {},
        pages: {
          p1: { targetId: "target-a", openedBy: "agent" },
          p2: { targetId: "target-user", openedBy: "unknown" },
        },
      }),
    );
    const store = new PageLedgerStore({ rootDir });
    const migrated = await store.read(9);
    assert.deepEqual(migrated.pages, {
      p1: { targetId: "target-a", openedBy: "agent", createdInTask: true },
      p2: { targetId: "target-user", openedBy: "unknown" },
    });

    // Pages kept by this runtime's finish() are not budgeted after a reload.
    await store.retainForUser(9);
    assert.deepEqual((await store.read(9)).pages.p1, {
      targetId: "target-a",
      openedBy: "agent",
    });
  });
});

test("retained targets default to empty for ledgers from earlier runtimes", async () => {
  await withTempLedger(async (rootDir) => {
    await writeFile(
      join(rootDir, "space-5.json"),
      JSON.stringify({
        spaceId: 5,
        nextLabel: 1,
        usedLabels: [],
        initialized: false,
        unmanagedTargets: {},
        pages: {},
      }),
    );
    const store = new PageLedgerStore({ rootDir });
    assert.deepEqual((await store.read(5)).retainedTargets, []);
  });
});

test("tabs an earlier runtime retained for the user become agent Pages at the claim", async () => {
  await withTempLedger(async (rootDir) => {
    await writeFile(
      join(rootDir, "space-5.json"),
      JSON.stringify({
        spaceId: 5,
        nextLabel: 1,
        usedLabels: [],
        releasedLabels: [],
        initialized: false,
        userControlPending: false,
        unmanagedTargets: { "target-kept": "agent" },
        retainedTargets: ["target-kept"],
        pages: {},
      }),
    );
    const store = new PageLedgerStore({ rootDir });

    const claimed = await store.reconcile(5, ["target-kept", "target-user"], {
      assignLabels: true,
      afterUserControl: true,
    });
    assert.deepEqual(claimed.pages, {
      p1: { targetId: "target-kept", openedBy: "agent" },
      p2: { targetId: "target-user", openedBy: "unknown" },
    });
    assert.deepEqual(claimed.retainedTargets, []);
    assert.deepEqual(claimed.unmanagedTargets, {});
  });
});

test("retainForUser keeps labels and origin, stops counting them, and marks the user boundary", async () => {
  await withTempLedger(async (rootDir) => {
    const store = new PageLedgerStore({ rootDir });
    await store.initializeCreatedSpace(6, "target-a");
    await store.addPage(6, "target-b");
    await store.closePage(6, "p1");
    await store.keepUnmanaged(6, "target-anchor", "agent");

    await store.retainForUser(6);
    const retained = await store.read(6);
    assert.deepEqual(retained.pages, {
      p2: { targetId: "target-b", openedBy: "agent" },
    });
    assert.equal(retained.userControlPending, true);
    assert.deepEqual(retained.unmanagedTargets, { "target-anchor": "agent" });

    const claimed = await store.reconcile(
      6,
      ["target-b", "target-anchor", "target-user"],
      { assignLabels: true, afterUserControl: true },
    );
    assert.deepEqual(claimed.pages, {
      p2: { targetId: "target-b", openedBy: "agent" },
      p3: { targetId: "target-user", openedBy: "unknown" },
    });
    assert.deepEqual(claimed.unmanagedTargets, { "target-anchor": "agent" });
    assert.equal((await store.addPage(6, "target-c")).label, "p4");
  });
});

test("an aborted reconcile writes nothing once its read returns late", async () => {
  await withTempLedger(async (rootDir) => {
    const setup = new PageLedgerStore({ rootDir });
    await setup.reconcile(7, ["target-a"], { assignLabels: true });

    // The read inside reconcile is delayed past the caller's deadline.
    let releaseRead;
    class SlowReadStore extends PageLedgerStore {
      async read(spaceId) {
        await new Promise((resolve) => {
          releaseRead = resolve;
        });
        return super.read(spaceId);
      }
    }
    const store = new SlowReadStore({ rootDir });
    const controller = new AbortController();
    const reconciling = store.reconcile(7, ["target-b"], {
      assignLabels: true,
      signal: controller.signal,
    });
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    releaseRead();

    await assert.rejects(reconciling, { name: "AbortError" });
    const after = await setup.read(7);
    assert.deepEqual(
      Object.values(after.pages).map((page) => page.targetId),
      ["target-a"],
      "the stale tab list did not replace the ledger",
    );
  });
});

test("replaceAgentPageTarget rebinds an agent page in place, retires old refs without resetting nextRef, and tracks the old target as unmanaged", async () => {
  await withTempLedger(async (rootDir) => {
    const store = new PageLedgerStore({ rootDir });
    await store.initializeCreatedSpace(7, "target-ext-newtab");
    await store.setPageRefs(7, "p1", {
      nextRef: 2,
      refs: [
        {
          refId: "1",
          backendNodeId: 10,
          documentId: "doc-1",
          active: true,
        },
      ],
    });
    await store.keepUnmanaged(7, "target-blank", "agent");

    const updated = await store.replaceAgentPageTarget(
      7,
      "p1",
      "target-ext-newtab",
      "target-blank",
    );

    const expectedRefs = {
      nextRef: 2,
      refs: [
        {
          refId: "1",
          backendNodeId: 10,
          documentId: "doc-1",
          frameProvenance: "unknown",
          active: false,
        },
      ],
    };
    assert.deepEqual(updated, {
      label: "p1",
      targetId: "target-blank",
      openedBy: "agent",
      createdInTask: true,
      refs: expectedRefs,
    });
    const ledger = await store.read(7);
    assert.deepEqual(ledger.usedLabels, ["p1"]);
    assert.equal(ledger.nextLabel, 2);
    assert.deepEqual(ledger.unmanagedTargets, {
      "target-ext-newtab": "agent",
    });
    assert.deepEqual(ledger.pages, {
      p1: {
        targetId: "target-blank",
        openedBy: "agent",
        createdInTask: true,
        refs: expectedRefs,
      },
    });

    const reconciled = await store.reconcile(7, ["target-blank"]);
    assert.deepEqual(reconciled.unmanagedTargets, {});
  });
});

test("replaceAgentPageTarget rejects non-agent pages, mismatched targets, and duplicate targets", async () => {
  await withTempLedger(async (rootDir) => {
    const store = new PageLedgerStore({ rootDir });
    await store.addPage(7, "target-user", { openedBy: "unknown" });
    await store.addPage(7, "target-agent", { openedBy: "agent" });

    await assert.rejects(
      () =>
        store.replaceAgentPageTarget(7, "p1", "target-user", "target-fresh"),
      /not agent-owned/,
    );
    await assert.rejects(
      () =>
        store.replaceAgentPageTarget(7, "p2", "target-stale", "target-fresh"),
      /target changed before replacement/,
    );
    await assert.rejects(
      () =>
        store.replaceAgentPageTarget(7, "p2", "target-agent", "target-agent"),
      /must differ/,
    );
    await assert.rejects(
      () =>
        store.replaceAgentPageTarget(7, "p2", "target-agent", "target-user"),
      /already page p1/,
    );
  });
});
