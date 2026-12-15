import test from "node:test";
import assert from "node:assert/strict";

import {
  PageRefRegistry,
  validatePageRefState,
} from "../dist/src/page-ref-registry.js";

test("only changed ids need rewriting across full and partial snapshots", () => {
  const registry = new PageRefRegistry();
  const slots = () => ({ pageRefIds: null });
  let changed = slots();
  registry.replace(
    "page",
    [
      { refId: 1, backendNodeId: 21 },
      { refId: 2, backendNodeId: 35 },
    ],
    changed,
  );
  assert.equal(changed.pageRefIds, null);
  changed = slots();
  registry.merge("page", [{ refId: 1, backendNodeId: 35 }], changed);
  assert.deepEqual([...changed.pageRefIds], [2]);
  changed = slots();
  registry.replace(
    "page",
    [
      { refId: 1, backendNodeId: 35 },
      { refId: 2, backendNodeId: 21 },
      { refId: 3, backendNodeId: 61 },
    ],
    changed,
  );
  // Zero keeps the id the browser already rendered.
  assert.deepEqual([...changed.pageRefIds], [2, 1, 0]);
});

for (const operation of ["replace", "merge"]) {
  test(operation + " retires a reused row target even across rounds", () => {
    const registry = new PageRefRegistry();
    const control = {
      backendNodeId: 7,
      documentId: "doc",
      role: "button",
      name: "Select",
      refId: 1,
    };
    registry.replace("page", [{ ...control, rowContext: "row-a" }]);
    const restored = new PageRefRegistry();
    restored.restore("page", registry.exportState("page"));
    const second = { ...control, rowContext: "row-b" };
    restored[operation]("page", [second]);
    assert.notEqual(second.refId, 1);
    assert.equal(restored.forTarget("page").get("1"), undefined);
    assert.equal(restored.isInvalidated("page", "1"), true);
    const renamed = { ...control, name: "Selected", rowContext: "row-b" };
    restored.merge("page", [renamed]);
    assert.equal(renamed.refId, second.refId);
    const back = { ...control, rowContext: "row-a" };
    restored.merge("page", [back]);
    assert.notEqual(back.refId, 1);
    assert.notEqual(back.refId, second.refId);
  });
}

test("temporarily filtering a row does not change its refs when it returns", () => {
  const registry = new PageRefRegistry();
  const first = { refId: 1, backendNodeId: 11, rowContext: "A" };
  registry.replace("tab", [first]);
  registry.replace("tab", []);
  assert.equal(registry.forTarget("tab").get("1"), undefined);
  const back = { ...first };
  registry.replace("tab", [back]);
  assert.equal(back.refId, 1);
});

test("a partial row change retires unobserved siblings in that document only", () => {
  const registry = new PageRefRegistry();
  const first = {
    frameId: "a",
    documentId: "doc-a",
    backendNodeId: 11,
    rowContext: "A",
  };
  const sibling = { ...first, backendNodeId: 12 };
  registry.replace("tab", [
    { ...first, refId: 1 },
    { ...sibling, refId: 2 },
    { ...sibling, frameId: "b", documentId: "doc-b", refId: 3 },
    { ...sibling, backendNodeId: 13, rowContext: "C", refId: 4 },
  ]);
  const updated = { ...first, rowContext: "B", refId: 1 };
  registry.merge("tab", [updated]);
  const resumed = new PageRefRegistry();
  resumed.restore("tab", registry.exportState("tab"));
  const refs = resumed.forTarget("tab");
  assert.equal(refs.get("1"), undefined);
  assert.equal(refs.get("2"), undefined);
  assert.equal(refs.get("3").frameId, "b");
  assert.equal(refs.get("4").backendNodeId, 13);
  assert.equal(refs.get(String(updated.refId)).backendNodeId, 11);
  const back = { ...sibling, refId: 2 };
  resumed.merge("tab", [back]);
  assert.notEqual(back.refId, 2);
  assert.equal(resumed.forTarget("tab").get("2"), undefined);
});

test("snapshot write decisions follow the persisted mapping across rounds", () => {
  const button = {
    backendNodeId: 17,
    role: "button",
    name: "Open",
    frameId: "left",
    frameProvenance: "frame",
    documentId: "document",
    rowContext: "a",
  };
  let saved;
  function capture(replace, changes) {
    const registry = new PageRefRegistry();
    registry.restore("tab", saved);
    const native = changes.map((fields, i) => ({
      ...button,
      ...fields,
      refId: i + 1,
    }));
    const dirty = registry.registerSnapshot("tab", native, replace, {
      pageRefIds: null,
    });
    const next = JSON.parse(JSON.stringify(registry.exportState("tab")));
    assert.equal(dirty, JSON.stringify(next) !== JSON.stringify(saved));
    if (dirty) saved = next;
  }
  capture(true, [{}, { frameId: "right" }]);
  capture(true, [{ frameId: "right" }, {}]);
  capture(false, [{}]);
  for (const change of [
    { name: "Edit" },
    { role: "link" },
    { frameProvenance: "page" },
    { rowContext: "b" },
    {},
    { documentId: "next" },
    { frameProvenance: "unknown" },
  ]) {
    capture(false, [change]);
    capture(false, [change]);
  }
  capture(true, []);
  capture(true, []);
  capture(false, [{}]);
});

test("frozen versions reuse an index only while the mapping is unchanged", () => {
  const registry = new PageRefRegistry();
  const item = { refId: "1", backendNodeId: 31, documentId: "a", active: true };
  const state = Object.freeze({
    nextRef: 2,
    refs: Object.freeze([Object.freeze(item)]),
  });
  const restore = () => {
    registry.restore("page", state, "snapshot");
    return registry.forTarget("page");
  };
  const original = restore();
  registry.registerSnapshot("page", [{ ...item, refId: 7 }], false);
  assert.equal(restore(), original);
  for (const change of [
    () => registry.invalidate("page"),
    () => registry.clear("page"),
    () => registry.invalidateChangedDocuments("page", new Map([["", "b"]])),
    () => registry.registerSnapshot("page", [], true),
    () =>
      registry.registerSnapshot(
        "page",
        [{ ...item, rowContext: "new" }],
        false,
      ),
    () => registry.restore("page", { nextRef: 2, refs: [] }),
  ]) {
    change();
    assert.equal(registry.forTarget("page").get("1"), undefined);
    assert.equal(restore().get("1").backendNodeId, 31);
    assert.deepEqual(registry.exportState("page"), state);
  }
});

test("frozen versions track omissions, reassignment and changed frame documents", () => {
  const registry = new PageRefRegistry();
  const left = {
    refId: "1",
    backendNodeId: 8,
    frameId: "a",
    documentId: "A",
    active: true,
  };
  const right = { ...left, refId: "2", frameId: "b", documentId: "B" };
  const state = Object.freeze({
    nextRef: 3,
    refs: Object.freeze([Object.freeze(left), Object.freeze(right)]),
  });
  const restore = () => registry.restore("page", state, "snapshot");
  const docs = new Map([
    ["a", "A"],
    ["b", "B"],
  ]);
  restore();
  assert.equal(registry.invalidateChangedDocuments("page", docs), false);
  for (const replace of [false, true, false]) {
    const changed = { pageRefIds: null };
    const sample = replace
      ? [{ ...left }, { ...right }]
      : [{ ...right, refId: 1 }];
    assert.equal(
      registry.registerSnapshot("page", sample, replace, changed),
      false,
    );
    if (!replace) assert.deepEqual([...changed.pageRefIds], [2]);
    restore();
  }
  assert.equal(registry.registerSnapshot("page", [{ ...left }], true), true);
  assert.equal(registry.isInvalidated("page", "2"), true);
  restore();
  registry.invalidateChangedDocuments("page", docs);
  docs.set("b", "new");
  assert.equal(registry.invalidateChangedDocuments("page", docs), true);
  assert.equal(registry.isInvalidated("page", "2"), true);
  assert.equal(registry.forTarget("page").get("1").frameId, "a");
  restore();
  assert.equal(registry.registerSnapshot("page", [{ ...right }], false), false);
  const replacement = { ...right, rowContext: "other" };
  assert.equal(registry.registerSnapshot("page", [replacement], false), true);
  assert.equal(replacement.refId, 3);
  assert.equal(registry.isInvalidated("page", "2"), true);
});

test("unchanged documents and retained tombstones need no new ledger write", () => {
  const registry = new PageRefRegistry();
  registry.replace("tab", [
    { refId: 1, backendNodeId: 21, documentId: "one", frameId: "f" },
  ]);
  const docs = new Map([["f", "one"]]);
  assert.equal(registry.invalidateChangedDocuments("tab", docs), false);
  docs.set("f", "two");
  assert.equal(registry.invalidateChangedDocuments("tab", docs), true);
  assert.equal(registry.invalidateChangedDocuments("tab", docs), false);
  assert.equal(registry.isInvalidated("tab", "1"), true);
});

test("restored mappings stay frame-local when just one document changes", () => {
  const registry = new PageRefRegistry();
  registry.replace("page", [
    { refId: 1, backendNodeId: 22, documentId: "one", frameId: "left" },
    { refId: 2, backendNodeId: 22, documentId: "two", frameId: "right" },
  ]);
  const state = registry.exportState("page");
  const restored = new PageRefRegistry();
  restored.restore("page", state);
  const docs = new Map([
    ["left", "one"],
    ["right", "two"],
  ]);
  restored.invalidateChangedDocuments("page", docs);
  assert.equal(restored.forTarget("page").get("1").frameId, "left");
  docs.set("right", "replacement");
  restored.invalidateChangedDocuments("page", docs);
  assert.equal(restored.forTarget("page").get("2"), undefined);
  assert.equal(restored.forTarget("page").get("1").frameId, "left");
  assert.equal(state.refs[1].active, true);
});

test("equal backend ids in different frames retain distinct public refs", () => {
  const registry = new PageRefRegistry();
  registry.replace("page", [
    { refId: 1, backendNodeId: 42, frameId: "first" },
    { refId: 2, backendNodeId: 42, frameId: "second" },
  ]);
  const subtree = [
    { refId: 1, backendNodeId: 42, frameId: "second", name: "Renamed" },
  ];
  registry.merge("page", subtree);
  assert.equal(subtree[0].refId, 2);
  assert.equal(registry.forTarget("page").get("1").frameId, "first");
  assert.equal(registry.forTarget("page").get("2").name, "Renamed");
});

test("full snapshots expire omitted refs and never recycle them after restoring state", () => {
  const registry = new PageRefRegistry();
  registry.replace("page", [{ refId: 1, backendNodeId: 42 }]);
  registry.replace("page", []);
  const restored = new PageRefRegistry();
  restored.restore("page", registry.exportState("page"));
  const replacement = [{ refId: 1, backendNodeId: 43 }];
  restored.merge("page", replacement);
  assert.equal(restored.isInvalidated("page", "1"), true);
  assert.equal(replacement[0].refId, 2);
});

test("persisted refs reject duplicate ids and counters that would reuse a published id", () => {
  const ref = { refId: "1", backendNodeId: 42, active: true };
  for (const state of [
    { nextRef: 1, refs: [ref] },
    { nextRef: 2, refs: [ref, { ...ref, backendNodeId: 43 }] },
    { nextRef: 2, refs: [{ ...ref, backendNodeId: 0 }] },
  ])
    assert.throws(
      () => validatePageRefState(state),
      /Invalid persisted Page refs/,
    );
});

test("partial snapshots allocate a new public ref when native ids collide", () => {
  const registry = new PageRefRegistry();
  registry.replace("page-target", [
    { refId: 1, backendNodeId: 35, role: "iframe" },
    { refId: 2, backendNodeId: 36, role: "iframe" },
  ]);
  const subtree = [
    { refId: 1, backendNodeId: 35, role: "iframe" },
    { refId: 2, backendNodeId: 43, role: "button", frameId: "first-frame" },
  ];

  registry.merge("page-target", subtree);

  assert.equal(registry.forTarget("page-target").get("2").backendNodeId, 36);
  assert.notEqual(String(subtree[1].refId), "2");
  assert.equal(
    registry.forTarget("page-target").get(String(subtree[1].refId))
      .backendNodeId,
    43,
  );
});

test("the same node keeps its public ref when native snapshot numbering changes", () => {
  const registry = new PageRefRegistry();
  registry.replace("page-target", [
    { refId: 1, backendNodeId: 35, role: "iframe" },
    { refId: 2, backendNodeId: 36, role: "iframe" },
  ]);
  const subtree = [{ refId: 1, backendNodeId: 36, role: "iframe" }];

  registry.merge("page-target", subtree);

  assert.equal(String(subtree[0].refId), "2");
  assert.equal(registry.forTarget("page-target").get("1").backendNodeId, 35);
});

test("Page refs preserve native frame provenance and an explicit ref id", () => {
  const refs = new PageRefRegistry().replace("page-target", [
    {
      refId: 901,
      backendNodeId: 21,
      frameId: "frame-target",
      frameProvenance: "frame",
      role: "button",
      name: "Run iframe action",
    },
  ]);

  assert.deepEqual(refs.get("901"), {
    backendNodeId: 21,
    role: "button",
    name: "Run iframe action",
    nth: undefined,
    frameId: "frame-target",
    frameProvenance: "frame",
  });
  assert.equal(
    refs.get("21"),
    undefined,
    "a renderer-local backend node id must not replace the printed ref id",
  );
});

test("an explicit snapshot gives a replacement node a new ref and keeps old refs stale", () => {
  const registry = new PageRefRegistry();
  registry.replace("page-target", [
    { refId: 21, backendNodeId: 21, role: "button", name: "Old action" },
    { refId: 22, backendNodeId: 22, role: "button", name: "Removed action" },
  ]);

  registry.invalidate("page-target");

  assert.equal(registry.forTarget("page-target").get("21"), undefined);
  assert.equal(registry.isInvalidated("page-target", "21"), true);

  registry.replace("page-target", [
    { refId: 21, backendNodeId: 42, role: "button", name: "New action" },
  ]);

  assert.equal(registry.isInvalidated("page-target", "21"), true);
  assert.equal(
    registry.isInvalidated("page-target", "22"),
    true,
    "an explicit snapshot only revives refs that it advertises",
  );
  assert.equal(registry.forTarget("page-target").get("21"), undefined);
  assert.equal(registry.forTarget("page-target").get("23").backendNodeId, 42);
});

test("partial snapshots merge refs without invalidating omitted targets", () => {
  const registry = new PageRefRegistry();
  registry.replace("page-target", [
    { refId: 21, backendNodeId: 21, role: "button", name: "First" },
    { refId: 22, backendNodeId: 22, role: "button", name: "Second" },
  ]);

  registry.merge("page-target", [
    { refId: 21, backendNodeId: 42, role: "button", name: "Updated" },
  ]);

  assert.equal(registry.forTarget("page-target").get("21").backendNodeId, 21);
  assert.equal(registry.forTarget("page-target").get("23").backendNodeId, 42);
  assert.equal(registry.forTarget("page-target").get("22").backendNodeId, 22);
  assert.equal(registry.isInvalidated("page-target", "22"), false);
});

test("partial snapshots revive only the invalidated refs they advertise", () => {
  const registry = new PageRefRegistry();
  registry.replace("page-target", [
    { refId: 21, backendNodeId: 21, role: "button", name: "First" },
    { refId: 22, backendNodeId: 22, role: "button", name: "Second" },
  ]);
  registry.invalidate("page-target");

  registry.merge("page-target", [
    { refId: 99, backendNodeId: 21, role: "button", name: "Updated" },
  ]);

  assert.equal(registry.forTarget("page-target").get("21").backendNodeId, 21);
  assert.equal(registry.isInvalidated("page-target", "21"), false);
  assert.equal(registry.forTarget("page-target").get("22"), undefined);
  assert.equal(registry.isInvalidated("page-target", "22"), true);
});

test("stale ref tombstones stay bounded for long-lived pages", () => {
  const registry = new PageRefRegistry();
  registry.replace(
    "page-target",
    Array.from({ length: 10_001 }, (_, index) => ({
      refId: index + 1,
      backendNodeId: index + 1,
      role: "button",
      name: `Action ${index + 1}`,
    })),
  );

  registry.invalidate("page-target");

  assert.equal(registry.isInvalidated("page-target", "1"), false);
  assert.equal(registry.isInvalidated("page-target", "10001"), true);
});

function documentRefs(count, documentId) {
  return Array.from({ length: count }, (_, index) => ({
    refId: index + 1,
    backendNodeId: index + 1,
    frameId: "main",
    documentId,
  }));
}

test("refs of a document that was navigated away keep only a small stale window", () => {
  const registry = new PageRefRegistry();
  registry.replace("page-target", documentRefs(9000, "big"));

  registry.invalidateChangedDocuments(
    "page-target",
    new Map([
      ["main", "small"],
      ["", "small"],
    ]),
  );
  registry.replace("page-target", documentRefs(80, "small"));

  const state = registry.exportState("page-target");
  assert.equal(state.refs.filter((ref) => ref.active).length, 80);
  assert.ok(
    state.refs.length <= 80 + 500,
    `old document refs stay bounded, got ${state.refs.length}`,
  );
  assert.equal(
    registry.isInvalidated("page-target", "9000"),
    true,
    "the most recent refs of the old document still report as stale",
  );
  assert.ok(state.nextRef > 9000, "pruned ref ids are never reused");
});

test("inactive refs of the current document keep their public ids", () => {
  const registry = new PageRefRegistry();
  const documents = new Map([
    ["main", "doc"],
    ["", "doc"],
  ]);
  registry.replace("page-target", documentRefs(9000, "doc"));
  registry.invalidateChangedDocuments("page-target", documents);
  // A viewport snapshot of the same document omits most full-page refs.
  registry.replace("page-target", documentRefs(1, "doc"));
  registry.invalidateChangedDocuments("page-target", documents);

  const later = [
    { refId: 1, backendNodeId: 8000, frameId: "main", documentId: "doc" },
  ];
  registry.merge("page-target", later);
  assert.equal(later[0].refId, 8000);
});

test("rendering from a subtree ref cannot introduce skipped or recycled public ids", () => {
  const registry = new PageRefRegistry();
  registry.replace("tab", [
    { refId: 1, backendNodeId: 44 },
    { refId: 2, backendNodeId: 22 },
  ]);
  const reordered = [22, 44, 55].map((backendNodeId, i) => ({
    refId: i + 1,
    backendNodeId,
  }));
  const changes = { pageRefIds: null };
  registry.registerSnapshot("tab", reordered, false, changes);
  assert.deepEqual(
    reordered.map((r) => r.refId),
    [2, 1, 3],
  );
  assert.deepEqual([...changes.pageRefIds], [2, 1, 0]);
  const current = registry.exportState("tab");
  assert.equal(current.nextRef, 4);
  const again = [{ refId: 1, backendNodeId: 55 }];
  registry.registerSnapshot("tab", again, false, { pageRefIds: null });
  assert.equal(again[0].refId, 3);
  assert.deepEqual(registry.exportState("tab"), current);
});
