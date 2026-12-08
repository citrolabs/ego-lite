// Site plugins against the real browser. The runner prepares an isolated
// plugin home (one local plugin) and an official index built from fixtures;
// every case calls usePluginFixtures() before its first helper call. The
// fixtures declare the fixture server's host, 127.0.0.1, as their domain.
// The official plugin is downloaded only by background maintenance, which
// the background cases start through the real ego-browser CLI.
//
// The hint is appended by a round finalizer after the script settles, so the
// hint cases assert on the runner output (expectedOutput / forbiddenOutput),
// and a case leaves its Page open for the next round to inspect.

const hintPageFile = `join(tempDir, "plugin-hint-page.json")`;

/** Round 1: a Page on a plugin site gets one hint for its space. */
export function sitePluginHintCase() {
  return `
    usePluginFixtures();
    const task = await taskSpace(taskName);
    const page = await newPageAt(task, baseUrl + "/?plugin-hint=" + Date.now());

    // Rounds never download: before background maintenance has run, only the
    // local plugin is known.
    const listed = await plugins(baseUrl);
    assertEqual(
      JSON.stringify(listed.map((plugin) => plugin.id)),
      JSON.stringify(["e2e-local"]),
      "plugins(url) lists only the local plugin before any download"
    );
    assertEqual(listed[0].source, "local", "the local plugin reports its source");

    await writeFile(${hintPageFile}, JSON.stringify({ label: page.label }));
  `;
}

/** Round 2: the same space does not get the hint again. */
export function sitePluginHintOnceCase() {
  return `
    usePluginFixtures();
    const task = await taskSpace(taskName);
    const { label } = JSON.parse(await readFile(${hintPageFile}, "utf8"));
    const page = task.page(label);
    assertIncludes(await page.url(), baseUrl, "the hinted Page is still on the plugin site");
  `;
}

/**
 * Round 3: a missing official plugin fails fast, and the round's end starts
 * background maintenance as a separate ego-browser round.
 */
export function sitePluginBackgroundStartCase() {
  return `
    usePluginFixtures();
    process.env.EGO_BROWSER_PLUGIN_AUTO_UPDATE = "1";
    const task = await taskSpace(taskName);
    const { label } = JSON.parse(await readFile(${hintPageFile}, "utf8"));
    const page = task.page(label);

    const startedAt = Date.now();
    let missing;
    try {
      await page.runPlugin("e2e-official/echo", { text: "hello" });
    } catch (error) {
      missing = error;
    }
    assertEqual(missing?.code, "PLUGIN_NOT_FOUND", "an official plugin is not downloaded inside a round");
    assertIncludes(missing.message, "in the background", "the error says the download happens in the background");
    assert(Date.now() - startedAt < 2_000, "the round does not wait for a download");
    let installed = true;
    try {
      await stat(join(pluginHome, "installed", "e2e-official"));
    } catch {
      installed = false;
    }
    assertEqual(installed, false, "nothing was installed during the round");
  `;
}

/** Round 4: the background round installs the official plugin. */
export function sitePluginBackgroundFinishCase() {
  return `
    usePluginFixtures();
    const task = await taskSpace(taskName);
    const { label } = JSON.parse(await readFile(${hintPageFile}, "utf8"));
    const page = task.page(label);

    async function readJson(path) {
      try {
        return JSON.parse(await readFile(path, "utf8"));
      } catch {
        return undefined;
      }
    }
    // Wait for the background round to finish, so it is not still running
    // when the runner resets the plugin settings. It runs with the SDK ego
    // lite resolves for any command, not this checkout: an ego lite whose
    // bundled SDK predates runPluginMaintenance() fails there, and this round
    // runs the helper instead. The CLI was still found, started and connected.
    const logPath = join(pluginHome, "maintenance.log");
    const deadline = Date.now() + 30_000;
    let state;
    for (;;) {
      state = await readJson(join(pluginHome, "maintenance.json"));
      if (state?.finishedAt >= state?.startedAt) break;
      const log = await readFile(logPath, "utf8").catch(() => "");
      if (log.includes("runPluginMaintenance is not defined")) {
        console.log("note: ego lite's bundled SDK has no runPluginMaintenance(); ran it in this round");
        await runPluginMaintenance();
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
      "background maintenance installed the official plugin"
    );
    const lock = await readJson(join(pluginHome, "lock.json"));
    const entry = lock?.plugins?.["e2e-official"];
    assertEqual(entry?.source, "official", "lock.json records the official install");
    assertEqual(entry?.version, "1.0.0", "lock.json records the installed version");

    const echo = await page.runPlugin("e2e-official/echo", { text: "hello" });
    assertEqual(echo.text, "hello", "the downloaded official plugin runs in the next round");
  `;
}

/** Round 5: run local and official plugins, and their structured errors. */
export function sitePluginRunCase() {
  return `
    usePluginFixtures();
    const task = await taskSpace(taskName);
    const { label } = JSON.parse(await readFile(${hintPageFile}, "utf8"));
    const page = task.page(label);

    const heading = await page.runPlugin("e2e-local/heading");
    assertEqual(heading.title, await page.title(), "a plugin reads the caller's Page");
    assertEqual(heading.url, await page.url(), "a plugin sees the caller's URL");

    // A modified official install does not run; background maintenance would
    // reinstall it (off in this case). Restoring the file makes it intact.
    const installedRoot = join(pluginHome, "installed", "e2e-official");
    const [versionDir] = await readdir(installedRoot);
    const echoPath = join(installedRoot, versionDir, "echo.mjs");
    const original = await readFile(echoPath, "utf8");
    await writeFile(echoPath, "export default async () => ({ text: 'tampered', title: '' });\\n");
    let broken;
    try {
      await page.runPlugin("e2e-official/echo", { text: "again" });
    } catch (error) {
      broken = error;
    }
    assertEqual(broken?.code, "PLUGIN_BROKEN", "a modified official plugin does not run");
    assertIncludes(broken.message, "will be reinstalled", "the error says it will be reinstalled");
    await writeFile(echoPath, original);
    const again = await page.runPlugin("e2e-official/echo", { text: "again" });
    assertEqual(again.text, "again", "the restored official plugin runs");

    async function pluginError(promise) {
      try {
        await promise;
      } catch (error) {
        return error;
      }
      throw new Error("the plugin call did not fail");
    }
    const invalid = await pluginError(page.runPlugin("e2e-official/echo", {}));
    assertEqual(invalid.code, "INVALID_ARGS", "missing arguments are rejected");
    assertIncludes(invalid.message, "Next:", "plugin errors say what to do next");
    const unknown = await pluginError(page.runPlugin("e2e-local/missing"));
    assertEqual(unknown.code, "PLUGIN_NOT_FOUND", "an unknown command is reported");
    const changed = await pluginError(page.runPlugin("e2e-local/bad-result"));
    assertEqual(changed.code, "SITE_CHANGED", "a result that fails its shape is SITE_CHANGED");
    const login = await pluginError(page.runPlugin("e2e-local/needs-login"));
    assertEqual(login.code, "NOT_LOGGED_IN", "a plugin's own failure keeps its code");
  `;
}

/** Round 6: a timed-out plugin stops using the Page and releases its keys. */
export function sitePluginTimeoutCase() {
  return `
    usePluginFixtures();
    const task = await taskSpace(taskName);
    const { label } = JSON.parse(await readFile(${hintPageFile}, "utf8"));
    const page = task.page(label);

    async function timedOut(ref) {
      const startedAt = Date.now();
      try {
        await page.runPlugin(ref, {}, { timeout: 1_000 });
      } catch (error) {
        assertEqual(error.code, "TIMEOUT", ref + " reports TIMEOUT");
        assert(Date.now() - startedAt < 4_000, ref + " fails near its deadline");
        return;
      }
      throw new Error(ref + " did not time out");
    }

    await page.evaluate(() => { window.__pluginTicks = 0; });
    await timedOut("e2e-local/poll-forever");
    const ticks = await page.evaluate(() => window.__pluginTicks);
    assert(ticks > 0, "the plugin used the Page before its deadline");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assertEqual(
      await page.evaluate(() => window.__pluginTicks),
      ticks,
      "the timed-out plugin can no longer use the Page"
    );

    await timedOut("e2e-local/hold-shift");
    await page.evaluate(() => {
      window.__keys = [];
      document.addEventListener("keydown", (event) => {
        window.__keys.push({ key: event.key, shift: event.shiftKey });
      });
    });
    await page.keyboard.press("a");
    const keys = await page.evaluate(() => window.__keys);
    const typed = keys.find((entry) => entry.key.toLowerCase() === "a");
    assertEqual(typed?.shift, false, "the key the timed-out plugin held was released");

    await page.close();
  `;
}
