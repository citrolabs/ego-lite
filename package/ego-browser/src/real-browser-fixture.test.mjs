import test from "node:test";
import assert from "node:assert/strict";

import {
  closeFixtureServer,
  startFixtureServer,
} from "../scripts/real-browser-e2e/fixture.mjs";
import { snapshotRef } from "../scripts/real-browser-e2e/ego-source.mjs";

test("real-browser cases read node refs in compact and legacy snapshots", () => {
  assert.equal(snapshotRef('  @8 role:button[name="Save @42"]'), "@8");
  assert.equal(snapshotRef('button "Save @42" @9 [disabled]'), "@9");
  assert.equal(snapshotRef("clickable @10"), "@10");
  assert.equal(snapshotRef('button "Save [ref=42]" [ref=11, disabled]'), "@11");
  assert.equal(snapshotRef("iframe [ref=12]"), "@12");
  assert.ok(!snapshotRef('  "quoted @42 [ref=43]"'));
  assert.ok(!snapshotRef('button "Save @42 [ref=43]"'));
  assert.ok(!snapshotRef('button css:input[placeholder="@42"]'));
});

test("the real-browser fixture uses a non-recursive cross-site iframe", async () => {
  const fixture = await startFixtureServer("fixture contract test");
  try {
    const homeHtml = await fetch(fixture.baseUrl).then((response) =>
      response.text(),
    );
    const iframeSrc = homeHtml.match(
      /<iframe id="fixture-frame" src="([^"]+)"/,
    )?.[1];

    assert.ok(iframeSrc, "the home fixture exposes its iframe URL");
    assert.notEqual(
      new URL(iframeSrc).hostname,
      new URL(fixture.baseUrl).hostname,
      "the iframe must be cross-site so Chromium exposes an OOPIF target",
    );

    // Chromium resolves *.localhost itself; Node on Windows asks DNS and fails.
    const frameUrl = new URL(iframeSrc);
    frameUrl.hostname = "127.0.0.1";
    const frameHtml = await fetch(frameUrl).then((response) => response.text());
    assert.match(frameHtml, /id="iframe-marker"/);
    assert.match(frameHtml, /id="iframe-action"/);
    assert.match(frameHtml, /id="iframe-field"/);
    assert.doesNotMatch(
      frameHtml,
      /id="fixture-frame"/,
      "the frame fixture must not recursively embed itself",
    );
  } finally {
    await closeFixtureServer(fixture.server);
  }
});
