// Tools against the real browser: the tools a website registers through
// WebMCP, and toolsets. For toolsets the runner prepares an isolated tool home
// (one local toolset) and an official index built from fixtures; every toolset
// case calls useToolsetFixtures() before its first helper call. The fixtures
// declare the fixture server's host, 127.0.0.1, as their domain. The official
// toolset is downloaded only by background maintenance, which the background
// cases start through the real ego-browser CLI.
//
// The status line is written after the script settles, so the status case
// asserts on the runner output (expectedOutput / forbiddenOutput), and a case
// leaves its Page open for the next round to use.

const toolPageFile = `join(tempDir, "tool-page.json")`;

/**
 * A website's own tools: listed with source "site", called through the page,
 * and independent of the browser's toolset switch. The page registers them the
 * way a site does, with document.modelContext.registerTool().
 */
export function siteToolCase() {
  return `
    const task = await taskSpace(taskName);
    const page = await newPageAt(task, baseUrl + "/?site-tools=" + Date.now());
    const supported = await page.evaluate(() => typeof document.modelContext?.registerTool === "function");
    assert(supported, "this ego lite exposes document.modelContext");
    await page.evaluate(() => {
      document.modelContext.registerTool({
        name: "e2e_site_echo",
        description: "Echoes its text.",
        inputSchema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
        annotations: { readOnlyHint: true },
        execute: async (input) => ({ content: [{ type: "text", text: input.text }] }),
      });
      document.modelContext.registerTool({
        name: "e2e_site_throw",
        description: "Always throws.",
        inputSchema: { type: "object" },
        execute: () => { throw new Error("boom from the page"); },
      });
      document.modelContext.registerTool({
        name: "e2e_site_slow",
        description: "Never answers.",
        inputSchema: { type: "object" },
        execute: () => new Promise(() => { window.__siteSlowStarted = true; }),
      });
    });

    // The browser reports a page's tools in its own order.
    const tools = (await page.webmcp.tools())
      .filter((tool) => tool.name.startsWith("e2e_site_"))
      .sort((a, b) => a.name.localeCompare(b.name));
    assertEqual(
      JSON.stringify(tools.map((tool) => [tool.name, tool.source])),
      JSON.stringify([["e2e_site_echo", "site"], ["e2e_site_slow", "site"], ["e2e_site_throw", "site"]]),
      "page.webmcp.tools() lists the website's tools with their source"
    );
    assertEqual(tools[0].description, "Echoes its text.", "a tool carries its description");
    assertEqual(tools[0].inputSchema?.required?.[0], "text", "a tool carries its inputSchema");
    assertEqual(tools[0].annotations.readOnly, true, "a tool carries its annotations");

    const echo = await page.webmcp.callTool("e2e_site_echo", { text: "hello" });
    assertEqual(echo?.content?.[0]?.text, "hello", "callTool returns what the website's tool returned");

    async function toolError(promise) {
      try {
        await promise;
      } catch (error) {
        return error;
      }
      throw new Error("the tool call did not fail");
    }
    const thrown = await toolError(page.webmcp.callTool("e2e_site_throw", {}));
    assertEqual(thrown.code, "TOOL_FAILED", "a website's tool that throws is TOOL_FAILED");
    assertIncludes(thrown.message, "boom from the page", "the error carries the page's message");
    const missing = await toolError(page.webmcp.callTool("e2e_site_missing", {}));
    assertEqual(missing.code, "TOOL_NOT_FOUND", "an unknown tool name is reported");
    assertIncludes(missing.message, "e2e_site_echo", "the error lists the Page's tools");

    const startedAt = Date.now();
    const slow = await toolError(page.webmcp.callTool("e2e_site_slow", {}, { timeout: 1_000 }));
    assertEqual(slow.code, "TIMEOUT", "a website's tool that never answers times out");
    assert(Date.now() - startedAt < 4_000, "the call fails near its deadline");
    assertEqual(await page.evaluate(() => window.__siteSlowStarted), true, "the slow tool had started in the page");

    // The Page stays usable, and a navigation drops the document's tools.
    await page.goto(baseUrl + "/?site-tools-gone=" + Date.now());
    const after = (await page.webmcp.tools()).filter((tool) => tool.name.startsWith("e2e_site_"));
    assertEqual(after.length, 0, "a new document has none of the old document's tools");
    await page.close();
  `;
}

/** Round 1: a Page on a toolset's site names that toolset's tools. */
export function toolStatusCase() {
  return `
    useToolsetFixtures();
    const task = await taskSpace(taskName);
    const page = await newPageAt(task, baseUrl + "/?toolset-status=" + Date.now());

    // Rounds never download: before background maintenance has run, only the
    // local toolset is known.
    const listed = await listTools(baseUrl);
    assertEqual(
      JSON.stringify(listed.map((toolset) => toolset.id)),
      JSON.stringify(["e2e-local"]),
      "listTools(url) lists only the local toolset before any download"
    );
    assertEqual(listed[0].source, "local", "the local toolset reports its source");

    const tools = await page.webmcp.tools();
    const heading = tools.find((tool) => tool.name === "e2e-local_heading");
    assertEqual(heading?.source, "user", "a local toolset's tool is listed for a Page on its site");
    assertEqual(heading.annotations.readOnly, true, "a toolset's tool carries its annotations");
    assert(
      !tools.some((tool) => tool.name.startsWith("e2e-official_")),
      "an official toolset that is not downloaded is not listed"
    );

    await writeFile(${toolPageFile}, JSON.stringify({ label: page.label }));
  `;
}

/**
 * Round 2: a missing official toolset fails fast, and the round's end starts
 * background maintenance as a separate ego-browser round.
 */
export function toolBackgroundStartCase() {
  return `
    useToolsetFixtures();
    process.env.EGO_BROWSER_TOOL_AUTO_UPDATE = "1";
    const task = await taskSpace(taskName);
    const { label } = JSON.parse(await readFile(${toolPageFile}, "utf8"));
    const page = task.page(label);

    const startedAt = Date.now();
    let missing;
    try {
      await page.webmcp.callTool("e2e-official_echo", { text: "hello" });
    } catch (error) {
      missing = error;
    }
    assertEqual(missing?.code, "TOOL_NOT_FOUND", "an official toolset is not downloaded inside a round");
    assertIncludes(missing.message, "in the background", "the error says the download happens in the background");
    assert(Date.now() - startedAt < 2_000, "the round does not wait for a download");
    let installed = true;
    try {
      await stat(join(toolHome, "installed", "e2e-official"));
    } catch {
      installed = false;
    }
    assertEqual(installed, false, "nothing was installed during the round");
  `;
}

/** Round 3: the background round installs the official toolset. */
export function toolBackgroundFinishCase() {
  return `
    useToolsetFixtures();
    const task = await taskSpace(taskName);
    const { label } = JSON.parse(await readFile(${toolPageFile}, "utf8"));
    const page = task.page(label);

    async function readJson(path) {
      try {
        return JSON.parse(await readFile(path, "utf8"));
      } catch {
        return undefined;
      }
    }
    // Wait for the background round to finish, so it is not still running
    // when the runner resets the toolset settings. It runs with the SDK ego
    // lite resolves for any command, not this checkout: an ego lite whose
    // bundled SDK predates runToolMaintenance() fails there, and this round
    // runs the helper instead. The CLI was still found, started and connected.
    const logPath = join(toolHome, "maintenance.log");
    const deadline = Date.now() + 30_000;
    let state;
    for (;;) {
      state = await readJson(join(toolHome, "maintenance.json"));
      if (state?.finishedAt >= state?.startedAt) break;
      const log = await readFile(logPath, "utf8").catch(() => "");
      if (log.includes("runToolMaintenance is not defined")) {
        console.log("note: ego lite's bundled SDK has no runToolMaintenance(); ran it in this round");
        await runToolMaintenance();
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error("background maintenance did not finish: " + JSON.stringify(state) + " log: " + log);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assertEqual(state.error, undefined, "background maintenance reached the official index");
    assertEqual(
      JSON.stringify(state.results),
      JSON.stringify([{ id: "e2e-official", to: "1.0.0", status: "installed" }]),
      "background maintenance installed the official toolset"
    );
    const lock = await readJson(join(toolHome, "lock.json"));
    const entry = lock?.toolsets?.["e2e-official"];
    assertEqual(entry?.source, "official", "lock.json records the official install");
    assertEqual(entry?.version, "1.0.0", "lock.json records the installed version");

    const echo = await page.webmcp.callTool("e2e-official_echo", { text: "hello" });
    assertEqual(echo.text, "hello", "the downloaded official toolset runs in the next round");
  `;
}

/** Round 4: run local and official toolsets, and their structured errors. */
export function toolRunCase() {
  return `
    useToolsetFixtures();
    const task = await taskSpace(taskName);
    const { label } = JSON.parse(await readFile(${toolPageFile}, "utf8"));
    const page = task.page(label);

    const heading = await page.webmcp.callTool("e2e-local_heading");
    assertEqual(heading.title, await page.title(), "a toolset reads the caller's Page");
    assertEqual(heading.url, await page.url(), "a toolset sees the caller's URL");

    // A modified official install does not run; background maintenance would
    // reinstall it (off in this case). Restoring the file makes it intact.
    const installedRoot = join(toolHome, "installed", "e2e-official");
    const [versionDir] = await readdir(installedRoot);
    const echoPath = join(installedRoot, versionDir, "echo.mjs");
    const original = await readFile(echoPath, "utf8");
    await writeFile(echoPath, "export default async () => ({ text: 'tampered', title: '' });\\n");
    let broken;
    try {
      await page.webmcp.callTool("e2e-official_echo", { text: "again" });
    } catch (error) {
      broken = error;
    }
    assertEqual(broken?.code, "TOOL_BROKEN", "a modified official toolset does not run");
    assertIncludes(broken.message, "will be reinstalled", "the error says it will be reinstalled");
    await writeFile(echoPath, original);
    const again = await page.webmcp.callTool("e2e-official_echo", { text: "again" });
    assertEqual(again.text, "again", "the restored official toolset runs");

    async function toolError(promise) {
      try {
        await promise;
      } catch (error) {
        return error;
      }
      throw new Error("the toolset call did not fail");
    }
    const invalid = await toolError(page.webmcp.callTool("e2e-official_echo", {}));
    assertEqual(invalid.code, "INVALID_ARGS", "missing arguments are rejected");
    assertIncludes(invalid.message, "Next:", "toolset errors say what to do next");
    const unknown = await toolError(page.webmcp.callTool("e2e-local_missing"));
    assertEqual(unknown.code, "TOOL_NOT_FOUND", "an unknown tool of a toolset is reported");
    const changed = await toolError(page.webmcp.callTool("e2e-local_bad-result"));
    assertEqual(changed.code, "SITE_CHANGED", "a result that fails its shape is SITE_CHANGED");
    const login = await toolError(page.webmcp.callTool("e2e-local_needs-login"));
    assertEqual(login.code, "NOT_LOGGED_IN", "a toolset's own failure keeps its code");
  `;
}

/** Round 5: a timed-out tool stops using the Page and releases its keys. */
export function toolTimeoutCase() {
  return `
    useToolsetFixtures();
    const task = await taskSpace(taskName);
    const { label } = JSON.parse(await readFile(${toolPageFile}, "utf8"));
    const page = task.page(label);

    async function timedOut(ref) {
      const startedAt = Date.now();
      try {
        await page.webmcp.callTool(ref, {}, { timeout: 1_000 });
      } catch (error) {
        assertEqual(error.code, "TIMEOUT", ref + " reports TIMEOUT");
        assert(Date.now() - startedAt < 4_000, ref + " fails near its deadline");
        return;
      }
      throw new Error(ref + " did not time out");
    }

    await page.evaluate(() => { window.__toolsetTicks = 0; });
    await timedOut("e2e-local_poll-forever");
    const ticks = await page.evaluate(() => window.__toolsetTicks);
    assert(ticks > 0, "the toolset used the Page before its deadline");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assertEqual(
      await page.evaluate(() => window.__toolsetTicks),
      ticks,
      "the timed-out toolset can no longer use the Page"
    );

    await timedOut("e2e-local_hold-shift");
    await page.evaluate(() => {
      window.__keys = [];
      document.addEventListener("keydown", (event) => {
        window.__keys.push({ key: event.key, shift: event.shiftKey });
      });
    });
    await page.keyboard.press("a");
    const keys = await page.evaluate(() => window.__keys);
    const typed = keys.find((entry) => entry.key.toLowerCase() === "a");
    assertEqual(typed?.shift, false, "the key the timed-out toolset held was released");

    await page.close();
  `;
}
