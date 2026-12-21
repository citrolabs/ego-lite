// Every variable the suite sets in the shared SDK process.
const SDK_ENV_NAMES = [
  "EGO_BROWSER_STATE_DIR",
  "EGO_BROWSER_PAGE_BUDGET",
  // Set by the cases that shorten the CDP response timeout.
  "EGO_BROWSER_RESPONSE_TIMEOUT_MS",
  // Set by every case (auto update) and the site plugin cases.
  "EGO_BROWSER_PLUGIN_AUTO_UPDATE",
  "EGO_BROWSER_PLUGIN_HOME",
  "EGO_BROWSER_PLUGIN_INDEX",
];
// Holds the values the suite found, as JSON, until the final reset.
const SAVED_ENV = "EGO_BROWSER_E2E_SAVED_ENV";

/**
 * A script that puts the SDK Node process's configuration back as the suite
 * found it.
 *
 * ego lite runs every `ego-browser nodejs` call in one long-lived Node
 * process, and a value a script writes to process.env stays there. Without
 * this, every later call on the machine, from any agent, would keep the
 * suite's three-Page budget, its short response timeout, and a state
 * directory that no longer exists. Values the user had set, such as a plugin
 * update opt-out, are restored rather than deleted.
 *
 * It runs once after the last case rather than at the end of each one: the
 * SDK still reads the state directory after a script returns, to report the
 * round status.
 */
/**
 * Reports the browser's feature switches (ego.getFeatures()) as one JSON line,
 * {} on a browser without them.
 */
export function browserFeaturesSource() {
  return `
    const features =
      typeof globalThis.ego?.getFeatures === "function"
        ? await globalThis.ego.getFeatures()
        : {};
    cliLog(JSON.stringify({ browserFeatures: features || {} }));
  `;
}

export function resetSdkEnvironmentSource() {
  return `
    const names = ${JSON.stringify(SDK_ENV_NAMES)};
    let saved = {};
    try {
      saved = JSON.parse(process.env[${JSON.stringify(SAVED_ENV)}] || "{}");
    } catch {}
    for (const name of names) {
      if (typeof saved[name] === "string") process.env[name] = saved[name];
      else delete process.env[name];
    }
    delete process.env[${JSON.stringify(SAVED_ENV)}];
    cliLog(JSON.stringify({ sdkEnvironmentReset: names }));
  `;
}

/**
 * A statement that records the values the suite is about to override, once
 * per run: later cases would otherwise record the suite's own values.
 */
function saveSdkEnvironmentSource() {
  return `
    if (process.env[${JSON.stringify(SAVED_ENV)}] === undefined) {
      const saved = {};
      for (const name of ${JSON.stringify(SDK_ENV_NAMES)}) {
        if (process.env[name] !== undefined) saved[name] = process.env[name];
      }
      process.env[${JSON.stringify(SAVED_ENV)}] = JSON.stringify(saved);
    }
  `;
}

// Only read the ref at the start of a node, after its optional role and name.
// Quoted page text and locator values can themselves contain @N or [ref=N].
export function snapshotRef(line) {
  const match = line?.match(
    /^ *(?:[a-z][\w-]*(?: "(?:[^"\\]|\\.)*")? )?(?:@(\d+)(?= |$)|\[ref=(\d+)(?=, |\]))/,
  );
  return match && "@" + (match[1] ?? match[2]);
}

export function egoSource(body, context) {
  const {
    taskName,
    baseUrl,
    artifactDir,
    tempDir,
    uploadPath,
    uploadPathTwo,
    explicitScreenshotPath,
    environmentScreenshotPath,
    metadataPath,
    keepTaskSpace,
    pluginHome,
    pluginIndexPath,
  } = context;
  return `
    const { readFile, readdir, stat, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { inflateSync } = await import("node:zlib");
    const taskName = ${JSON.stringify(taskName)};
    const baseUrl = ${JSON.stringify(baseUrl)};
    const artifactDir = ${JSON.stringify(artifactDir)};
    const tempDir = ${JSON.stringify(tempDir)};
    const uploadPath = ${JSON.stringify(uploadPath)};
    const uploadPathTwo = ${JSON.stringify(uploadPathTwo)};
    const explicitScreenshotPath = ${JSON.stringify(explicitScreenshotPath)};
    const environmentScreenshotPath = ${JSON.stringify(environmentScreenshotPath)};
    const metadataPath = ${JSON.stringify(metadataPath)};
    const keepTaskSpace = ${JSON.stringify(keepTaskSpace)};
    const pluginHome = ${JSON.stringify(pluginHome)};
    ${saveSdkEnvironmentSource()}

    // Only the site plugin cases call this, so the other cases keep the
    // default plugin setup. The values stay in the shared process until the
    // runner's final reset; the plugin cases run last for that reason.
    function usePluginFixtures() {
      process.env.EGO_BROWSER_PLUGIN_HOME = pluginHome;
      process.env.EGO_BROWSER_PLUGIN_INDEX = ${JSON.stringify(pluginIndexPath)};
    }

    // Budget for a Page action that has to wheel-scroll its target into view
    // first. While the browser window is covered (for example by the terminal
    // running this suite), macOS slows its frames to about one per second,
    // and Chromium holds the next mouse event's acknowledgement for up to a
    // second until the wheel gesture ends. Such an action is still correct
    // but can take more than the 3 s default.
    const scrollingActionTimeout = 10_000;

    // The ego lite launcher does not forward arbitrary environment variables
    // to the SDK Node process. Set isolated test configuration before the first
    // taskSpace() call; page-model reads these values lazily. The runner
    // removes them after the last case (see resetSdkEnvironmentSource).
    process.env.EGO_BROWSER_STATE_DIR = join(tempDir, "runtime-state");
    process.env.EGO_BROWSER_PAGE_BUDGET = "3";
    // A round's end may start plugin maintenance in a background round; the
    // suite turns that off except in the case that tests it, so it never
    // works on the user's plugin directory.
    process.env.EGO_BROWSER_PLUGIN_AUTO_UPDATE = "0";

    // Ledger files are scoped by browser instance (this isolated state
    // directory belongs to the one ego lite instance under test) and
    // versioned: every SDK write creates space-<id>@<instance>.<n>.json and
    // removes the versions before it. The current ledger is the highest
    // version that parses, and a path listed a moment ago may already be
    // gone, so read through readPageLedger instead of holding on to a path.
    async function pageLedgerVersions(spaceId) {
      const stateDir = process.env.EGO_BROWSER_STATE_DIR;
      const prefix = "space-" + spaceId + "@";
      const names = await readdir(stateDir).catch(() => []);
      return names
        .filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
        .map((name) => ({
          name,
          seq: Number(/\\.(\\d+)\\.json$/.exec(name)?.[1] ?? 0),
        }))
        .sort((a, b) => b.seq - a.seq)
        .map((entry) => join(stateDir, entry.name));
    }

    async function pageLedgerPath(spaceId) {
      const [latest] = await pageLedgerVersions(spaceId);
      assert(Boolean(latest), "a page ledger exists for space " + spaceId);
      return latest;
    }

    async function readPageLedger(spaceId) {
      for (let attempt = 0; attempt < 5; attempt++) {
        for (const path of await pageLedgerVersions(spaceId)) {
          try {
            return JSON.parse(await readFile(path, "utf8"));
          } catch {
            // Superseded between listing and reading, or still being written.
          }
        }
      }
      throw new Error("no readable page ledger for space " + spaceId);
    }

    let __assertionCount = 0;

    ${snapshotRef.toString()}

    function namedSnapshotRef(snapshot, name) {
      const quoted = JSON.stringify(name);
      for (const line of snapshot.split("\\n")) {
        if (!line.includes(quoted)) continue;
        const ref = snapshotRef(line);
        if (ref) return ref;
      }
      throw new Error("Missing snapshot ref for " + quoted + ": " + snapshot);
    }

    function assert(condition, message) {
      __assertionCount++;
      if (!condition) throw new Error(message);
    }

    function assertEqual(actual, expected, message) {
      __assertionCount++;
      if (actual !== expected) {
        throw new Error(
          message + ": expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual)
        );
      }
    }

    function assertIncludes(text, expected, message) {
      __assertionCount++;
      assert(
        String(text).includes(expected),
        message + ": expected " + JSON.stringify(String(text).slice(0, 500)) + " to include " + JSON.stringify(expected)
      );
    }

    function countColorfulPngSamples(png) {
      const signature = "89504e470d0a1a0a";
      assertEqual(png.subarray(0, 8).toString("hex"), signature, "artifact is a PNG");
      let width = 0;
      let height = 0;
      let bitDepth = 0;
      let colorType = 0;
      let interlace = 0;
      const imageData = [];
      for (let offset = 8; offset < png.length; ) {
        const length = png.readUInt32BE(offset);
        const type = png.subarray(offset + 4, offset + 8).toString("ascii");
        const data = png.subarray(offset + 8, offset + 8 + length);
        if (type === "IHDR") {
          width = data.readUInt32BE(0);
          height = data.readUInt32BE(4);
          bitDepth = data[8];
          colorType = data[9];
          interlace = data[12];
        } else if (type === "IDAT") {
          imageData.push(data);
        }
        offset += length + 12;
        if (type === "IEND") break;
      }
      assertEqual(bitDepth, 8, "PNG sampler supports 8-bit screenshots");
      assertEqual(interlace, 0, "PNG sampler supports non-interlaced screenshots");
      const channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 })[colorType];
      assert(channels, "PNG sampler supports the screenshot color type");
      const inflated = inflateSync(Buffer.concat(imageData));
      const stride = width * channels;
      const pixels = Buffer.alloc(stride * height);
      let sourceOffset = 0;
      for (let y = 0; y < height; y++) {
        const filter = inflated[sourceOffset++];
        const rowOffset = y * stride;
        const previousOffset = (y - 1) * stride;
        for (let x = 0; x < stride; x++) {
          const raw = inflated[sourceOffset++];
          const left = x >= channels ? pixels[rowOffset + x - channels] : 0;
          const up = y > 0 ? pixels[previousOffset + x] : 0;
          const upperLeft = y > 0 && x >= channels
            ? pixels[previousOffset + x - channels]
            : 0;
          let predictor = 0;
          if (filter === 1) predictor = left;
          else if (filter === 2) predictor = up;
          else if (filter === 3) predictor = Math.floor((left + up) / 2);
          else if (filter === 4) {
            const estimate = left + up - upperLeft;
            const leftDistance = Math.abs(estimate - left);
            const upDistance = Math.abs(estimate - up);
            const upperLeftDistance = Math.abs(estimate - upperLeft);
            predictor = leftDistance <= upDistance && leftDistance <= upperLeftDistance
              ? left
              : upDistance <= upperLeftDistance
                ? up
                : upperLeft;
          } else if (filter !== 0) {
            throw new Error("Unsupported PNG filter " + filter);
          }
          pixels[rowOffset + x] = (raw + predictor) & 255;
        }
      }

      let colorful = 0;
      let sampled = 0;
      for (let row = 1; row <= 5; row++) {
        for (let column = 1; column <= 5; column++) {
          const x = Math.floor((width * column) / 6);
          const y = Math.floor((height * row) / 6);
          const offset = y * stride + x * channels;
          const red = pixels[offset];
          const green = colorType === 0 || colorType === 4 ? red : pixels[offset + 1];
          const blue = colorType === 0 || colorType === 4 ? red : pixels[offset + 2];
          sampled++;
          if (Math.max(red, green, blue) - Math.min(red, green, blue) > 30) colorful++;
        }
      }
      return { colorful, sampled, width, height };
    }

    async function assertRejects(fn, expected, message) {
      __assertionCount++;
      try {
        await fn();
      } catch (error) {
        assertIncludes(error?.message || String(error), expected, message);
        return;
      }
      throw new Error(message + ": expected rejection");
    }

    async function assertRejectsAny(fn, message) {
      __assertionCount++;
      try {
        await fn();
      } catch {
        return;
      }
      throw new Error(message + ": expected rejection");
    }

    async function newPageAt(task, url, options = {}) {
      const page = await task.newPage();
      await page.goto(url, options);
      return page;
    }

    async function waitForJsValue(expression, expected, message, debugExpression = null) {
      const deadline = Date.now() + 2000;
      let last;
      while (Date.now() <= deadline) {
        last = await js(expression);
        if (last === expected) return last;
        await wait(0.05);
      }
      let detail = "";
      if (debugExpression) {
        detail = "; debug=" + JSON.stringify(await js(debugExpression));
      }
      throw new Error(
        message + detail + ": expected " + JSON.stringify(expected) + ", got " + JSON.stringify(last)
      );
    }

    async function waitForJsCondition(expression, message, debugExpression = null) {
      const deadline = Date.now() + 2000;
      let last;
      while (Date.now() <= deadline) {
        last = await js(expression);
        if (last) return last;
        await wait(0.05);
      }
      let detail = "";
      if (debugExpression) {
        detail = "; debug=" + JSON.stringify(await js(debugExpression));
      }
      throw new Error(message + detail + ": condition stayed false, last value " + JSON.stringify(last));
    }

    async function setStableViewport() {
      await cdp("Page.bringToFront").catch(() => {});
      await cdp("Emulation.clearDeviceMetricsOverride").catch(() => {});
      await cdp("Emulation.setDeviceMetricsOverride", {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      }).catch(() => {});
      await wait(0.1);
    }

    async function hitTestClickButton() {
      return js(
        "const el = document.querySelector('#click-button');" +
          "if (!el) return '';" +
          "const r = el.getBoundingClientRect();" +
          "const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);" +
          "return hit?.closest?.('#click-button')?.id || hit?.id || '';"
      ).catch(() => "");
    }

    async function closeFixtureTabs() {
      const tabs = await listTabs({ includeChrome: false }).catch(() => []);
      for (const tab of tabs) {
        if (String(tab.url || "").startsWith(baseUrl)) {
          await closeTab(tab.targetId).catch(() => {});
        }
      }
    }

    async function resetHome() {
      await takeOverTaskSpace(taskName).catch(() => {});
      await waitForAgentControl(taskName, { interval: 0.1, timeout: 5 });
      await closeFixtureTabs();
      const tab = await openOrReuseTab(baseUrl + "/?e2e-reset=" + Date.now(), { wait: true, timeout: 10 });
      await switchTab(tab.targetId);
      await setStableViewport();
      const nav = await gotoAndWait(baseUrl + "/", { timeout: 10 });
      assert(nav.loaded, "home page loaded");
      await setStableViewport();
      assert(
        await waitForElement("#click-button", { timeout: 3, visible: true }),
        "home fixture click button is visible"
      );
      for (let i = 0; i < 10; i += 1) {
        const info = await pageInfo();
        if (info.w > 0 && info.h > 0 && await hitTestClickButton() === "click-button") return tab;
        await setStableViewport();
      }
      const info = await pageInfo();
      assert(info.w > 0 && info.h > 0, "viewport initialized with non-zero size");
      assertEqual(await hitTestClickButton(), "click-button", "viewport hit-testing reaches the click fixture");
      return tab;
    }

    // Page ledgers persist across cases and the budget is three Pages. Record
    // the Pages each space already had so a failed case can close only the
    // Pages it opened instead of exhausting the budget for every later case.
    // Read the ledger file: task.pages() would turn every tab into a Page.
    const __pagesBeforeCase = new Map();
    async function __recordSpacePages(task) {
      if (!__pagesBeforeCase.has(task.spaceId)) {
        __pagesBeforeCase.set(task.spaceId, {
          task,
          targetIds: await ledgerTargetIds(task.spaceId),
        });
      }
      return task;
    }
    const __taskSpace = taskSpace;
    taskSpace = async (...args) => __recordSpacePages(await __taskSpace(...args));
    const __createTaskSpace = createTaskSpace;
    createTaskSpace = async (...args) => __recordSpacePages(await __createTaskSpace(...args));
    const __useTaskSpace = useTaskSpace;
    useTaskSpace = async (...args) => __recordSpacePages(await __useTaskSpace(...args));

    async function ledgerTargetIds(spaceId) {
      const ledger = await readPageLedger(spaceId).catch(() => ({}));
      return new Set(
        Object.values(ledger.pages || {}).map((page) => page.targetId)
      );
    }

    async function closePagesOpenedByCase() {
      for (const { task, targetIds } of __pagesBeforeCase.values()) {
        const pages = await task.pages().catch(() => []);
        for (const page of pages) {
          // Tabs that existed before the case are unknown-origin Pages once
          // listed; only the Pages the case opened are its to close.
          if (!targetIds.has(page.targetId) && page.openedBy === "agent") {
            await page.close().catch(() => {});
          }
        }
      }
    }

    try {
      ${body}
      cliLog(JSON.stringify({ ok: true, assertions: __assertionCount }));
    } catch (error) {
      cliLog(JSON.stringify({ ok: false, assertions: __assertionCount, error: error.message }));
      await closePagesOpenedByCase().catch(() => {});
      error.message = ${JSON.stringify("real browser e2e")} + ": " + error.message;
      throw error;
    }
  `;
}
