import { cp, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { e2eCases } from "./cases/index.mjs";
import { resolveEgoBrowserCli } from "./ego-browser-cli.mjs";
import {
  browserFeaturesSource,
  egoSource,
  resetSdkEnvironmentSource,
} from "./ego-source.mjs";
import {
  computeE2eFingerprint,
  isTruthyFlag,
  readLastPass,
  writeLastPass,
} from "./fingerprint.mjs";
import { closeFixtureServer, startFixtureServer } from "./fixture.mjs";
import { runCommand } from "./run-command.mjs";

const runnerDir = dirname(fileURLToPath(import.meta.url));
const packageDir = join(runnerDir, "..", "..");
const egoBrowserSdkPath = join(packageDir, "dist", "out", "index.js");
const egoBrowserArgs = ["nodejs", "--sdk-path", egoBrowserSdkPath];
const sdkOutDir = join(packageDir, "dist", "out");
// Last full pass, keyed by the inputs' fingerprint. Lives under node_modules so
// `npm ci` and `npm run clean` never leave a stale record behind.
const lastPassRecordPath = join(
  packageDir,
  "node_modules",
  ".cache",
  "ego-browser-real-e2e",
  "last-pass.json",
);

export function parseOnlyCases(configured, availableCaseNames) {
  const raw = typeof configured === "string" ? configured.trim() : "";
  if (!raw) return new Set();

  const available = [...availableCaseNames];
  const availableSet = new Set(available);
  let requested;
  if (raw.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new TypeError(
        `EGO_BROWSER_REAL_E2E_ONLY must be a valid JSON array: ${error.message}`,
      );
    }
    if (
      !Array.isArray(parsed) ||
      parsed.some((name) => typeof name !== "string" || !name.trim())
    ) {
      throw new TypeError(
        "EGO_BROWSER_REAL_E2E_ONLY must be a JSON array of non-empty case names",
      );
    }
    requested = parsed.map((name) => name.trim());
  } else if (availableSet.has(raw)) {
    // Exact matching comes first because a case name may itself contain commas.
    requested = [raw];
  } else {
    requested = raw
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
  }

  if (requested.length === 0) {
    throw new TypeError(
      "EGO_BROWSER_REAL_E2E_ONLY must select at least one case",
    );
  }
  const unknown = [...new Set(requested)].filter(
    (name) => !availableSet.has(name),
  );
  if (unknown.length > 0) {
    throw new Error(
      `Unknown real-browser E2E case: ${unknown.join(", ")}. Available cases: ${available.join(", ")}`,
    );
  }
  return new Set(requested);
}

export async function runRealBrowserE2e() {
  const egoBrowserCli = resolveEgoBrowserCli();
  const keepTaskSpace = isTruthyFlag(process.env.EGO_BROWSER_REAL_E2E_KEEP);
  const forceRun = isTruthyFlag(process.env.EGO_BROWSER_REAL_E2E_FORCE);
  const onlyCases = parseOnlyCases(
    process.env.EGO_BROWSER_REAL_E2E_ONLY,
    e2eCases.map((testCase) => testCase.name),
  );

  let server;
  let tempDir;
  let passed = false;
  const context = {};
  const caseResults = [];
  let browserFeatures = {};

  function recordResult(name, status, durationMs, assertionCount, message) {
    caseResults.push({ name, status, durationMs, assertionCount, message });
  }

  async function runEgoCase(
    name,
    body,
    timeoutMs = 45000,
    { expectedOutput, forbiddenOutput } = {},
  ) {
    console.log(`-- ${name}`);
    const source = egoSource(body, {
      ...context,
      keepTaskSpace: keepTaskSpace && passed,
    });
    const startedAt = Date.now();
    try {
      const { stdout, stderr } = await runCommand(
        egoBrowserCli,
        egoBrowserArgs,
        {
          cwd: packageDir,
          egoBrowserSdkPath,
          input: source,
          timeoutMs,
        },
      );
      const durationMs = Date.now() - startedAt;
      const output = [stdout, stderr].filter(Boolean).join("\n");
      for (const expected of [expectedOutput].flat().filter(Boolean)) {
        if (!output.includes(expected)) {
          throw new Error(`output did not include ${JSON.stringify(expected)}`);
        }
      }
      if (forbiddenOutput && output.includes(forbiddenOutput)) {
        throw new Error(
          `output unexpectedly included ${JSON.stringify(forbiddenOutput)}`,
        );
      }
      const assertions = extractAssertionCount(stdout, stderr);
      if (assertions === null) {
        throw new Error(`${name} produced no assertion summary`);
      }
      recordResult(name, "pass", durationMs, assertions);
      console.log(
        `-- ${name} passed (${formatDuration(durationMs)}, ${assertions} assertions)`,
      );
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const message =
        extractCaseError(error?.stdout, error?.stderr) ??
        (error?.message || String(error));
      const assertions =
        extractAssertionCount(error?.stdout, error?.stderr) ?? 0;
      recordResult(name, "fail", durationMs, assertions, message);
      console.error(
        `[FAIL] ${name} (${formatDuration(durationMs)}): ${message}`,
      );
    }
  }

  async function runExpectedTerminationCase(
    name,
    body,
    markerName,
    timeoutMs = 45000,
    expectedOutput,
  ) {
    console.log(`-- ${name}`);
    const source = egoSource(body, {
      ...context,
      keepTaskSpace: keepTaskSpace && passed,
    });
    const startedAt = Date.now();
    let commandError;
    let commandResult;
    try {
      commandResult = await runCommand(egoBrowserCli, egoBrowserArgs, {
        cwd: packageDir,
        egoBrowserSdkPath,
        input: source,
        timeoutMs,
      });
    } catch (error) {
      commandError = error;
    }

    const durationMs = Date.now() - startedAt;
    try {
      const output = [
        commandResult?.stdout,
        commandResult?.stderr,
        commandError?.stdout,
        commandError?.stderr,
        commandError?.message,
      ]
        .filter(Boolean)
        .join("\n");
      const reportedExpectedTermination =
        expectedOutput && output.includes(expectedOutput);
      if (!commandError && !reportedExpectedTermination) {
        throw new Error("the browser script completed instead of terminating");
      }
      if (commandError && expectedOutput && !reportedExpectedTermination) {
        throw new Error(
          `the browser script did not report the expected hard stop: ${expectedOutput}`,
        );
      }
      // The marker is written only after newPage() and goto() have returned. Its presence
      // distinguishes the intended hard stop from an unrelated startup error.
      await stat(join(tempDir, markerName));
      recordResult(name, "pass", durationMs, 1);
      console.log(
        `-- ${name} passed (${formatDuration(durationMs)}, expected termination)`,
      );
    } catch (error) {
      const message = error?.message || String(error);
      recordResult(name, "fail", durationMs, 0, message);
      console.error(
        `[FAIL] ${name} (${formatDuration(durationMs)}): ${message}`,
      );
    }
  }

  async function maybeRunTestCase(testCase) {
    if (onlyCases.size > 0 && !onlyCases.has(testCase.name)) {
      console.log(`-- ${testCase.name} (skipped)`);
      recordResult(testCase.name, "skip", 0, 0);
      return;
    }
    const feature = testCase.requiresFeature;
    if (feature && browserFeatures[feature.name] !== true) {
      console.log(`-- ${testCase.name} (skipped: ${feature.skipReason})`);
      recordResult(testCase.name, "skip", 0, 0, feature.skipReason);
      return;
    }
    if (testCase.expectedTermination) {
      await runExpectedTerminationCase(
        testCase.name,
        testCase.body(),
        testCase.markerName,
        testCase.timeoutMs,
        testCase.expectedOutput,
      );
      return;
    }
    await runEgoCase(
      testCase.name,
      testCase.body(),
      testCase.timeoutMs,
      testCase,
    );
  }

  async function cleanupTaskSpace() {
    await runEgoCase(
      "cleanup",
      `
        try {
          const result = await completeTaskSpace(taskName, { keep: keepTaskSpace });
          cliLog(JSON.stringify({ cleanup: result }));
        } catch (error) {
          if (!String(error?.message || error).includes("task space not found")) {
            throw error;
          }
        }
      `,
      20000,
    );
    // Remove cleanup result and any failures it produced
    const cleanupResults = caseResults.filter((r) => r.name === "cleanup");
    for (const r of cleanupResults) {
      caseResults.splice(caseResults.indexOf(r), 1);
    }
  }

  /** The browser's feature switches; {} when it reports none. */
  async function readBrowserFeatures() {
    const { stdout } = await runCommand(egoBrowserCli, egoBrowserArgs, {
      cwd: packageDir,
      egoBrowserSdkPath,
      input: browserFeaturesSource(),
      timeoutMs: 20000,
    });
    for (const line of String(stdout).split("\n").reverse()) {
      try {
        const parsed = JSON.parse(line.trim());
        if (parsed?.browserFeatures) return parsed.browserFeatures;
      } catch {
        // not the report line
      }
    }
    throw new Error(`could not read the browser's features: ${stdout}`);
  }

  async function resetSdkEnvironment() {
    try {
      await runCommand(egoBrowserCli, egoBrowserArgs, {
        cwd: packageDir,
        egoBrowserSdkPath,
        input: resetSdkEnvironmentSource(),
        timeoutMs: 20000,
      });
    } catch (error) {
      // The suite's limits would now apply to every ego-browser call on this
      // machine, so a failed reset must not pass unnoticed.
      console.error(
        `[cleanup] could not reset the SDK environment: ${error?.message || error}`,
      );
      console.error(
        "[cleanup] restart ego lite before running other ego-browser scripts",
      );
      process.exitCode = 1;
    }
  }

  const totalStartedAt = Date.now();

  try {
    console.log("== build ==");
    // Same as `npm run build`, without spawning npm: on Windows npm is a .cmd
    // shim that spawn() cannot start without a shell.
    await runCommand(process.execPath, ["scripts/build.mjs"], {
      cwd: packageDir,
    });
    await stat(egoBrowserSdkPath);

    const fingerprint = await computeE2eFingerprint({
      inputDirs: [sdkOutDir, runnerDir],
      cliPath: egoBrowserCli,
    });
    const isFullRun = onlyCases.size === 0;
    if (isFullRun && !forceRun) {
      const lastPass = await readLastPass(lastPassRecordPath);
      if (lastPass?.fingerprint === fingerprint) {
        console.log(
          `== E2E skipped: the build, the suite, and the CLI are unchanged since the full pass at ${lastPass.passedAt} ==`,
        );
        console.log("set EGO_BROWSER_REAL_E2E_FORCE=1 to run it anyway");
        return;
      }
    }

    tempDir = await mkdtemp(join(tmpdir(), "ego-browser-real-e2e-"));
    const artifactDir = join(tempDir, "artifacts");
    const uploadPath = join(tempDir, "fixture-upload.txt");
    const uploadPathTwo = join(tempDir, "fixture-upload-two.txt");
    const explicitScreenshotPath = join(artifactDir, "explicit-shot.png");
    const environmentScreenshotPath = join(artifactDir, "environment-shot.png");
    const metadataPath = join(tempDir, "metadata.json");
    const taskName = `ego-lite real browser e2e ${Date.now()}-${Math.random()
      .toString(16)
      .slice(2)}`;

    Object.assign(context, {
      artifactDir,
      explicitScreenshotPath,
      environmentScreenshotPath,
      metadataPath,
      taskName,
      tempDir,
      uploadPath,
      uploadPathTwo,
    });

    await mkdir(artifactDir, { recursive: true });
    await preparePluginFixtures(context);
    await writeFile(uploadPath, "ego-browser upload fixture\n", "utf8");
    await writeFile(uploadPathTwo, "second upload fixture\n", "utf8");

    const fixture = await startFixtureServer(taskName);
    server = fixture.server;
    Object.assign(context, { baseUrl: fixture.baseUrl });
    await initializeE2eEnvironment(context, tempDir);

    console.log("== E2E (real browser helpers) ==");
    console.log(`fixture: ${context.baseUrl}`);
    console.log(`task: ${taskName}`);
    console.log(`cli: ${egoBrowserCli}`);
    console.log(`sdk: ${egoBrowserSdkPath}`);

    browserFeatures = await readBrowserFeatures();
    console.log(`browser features: ${JSON.stringify(browserFeatures)}`);

    for (const testCase of e2eCases) await maybeRunTestCase(testCase);

    passed = caseResults.every((r) => r.status !== "fail");
    // A run that skipped cases for a browser setting is not a full pass: the
    // same build must run them once the setting is on.
    const complete = caseResults.every((r) => r.status !== "skip");
    printSummary(caseResults, Date.now() - totalStartedAt);

    if (!passed) {
      process.exitCode = 1;
    } else if (isFullRun && complete) {
      await writeLastPass(lastPassRecordPath, {
        fingerprint,
        passedAt: new Date().toISOString(),
        cli: egoBrowserCli,
      });
    }
  } catch (error) {
    console.error(error?.stack || error?.message || String(error));
    process.exitCode = error?.code === "ENOENT" ? 127 : 1;
  } finally {
    if (context.taskName) {
      await cleanupTaskSpace().catch((error) => {
        console.error(`[cleanup] ${error?.message || error}`);
      });
      // After the cleanup case, which sets the environment once more.
      await resetSdkEnvironment();
    }
    if (server) {
      await closeFixtureServer(server);
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}

/**
 * An isolated plugin home with one local plugin, and an official-style index
 * built from fixtures (scripts/plugin-index.mjs). The site plugin cases point the
 * SDK at both, with the network index off, so they never touch the user's
 * plugins or the network.
 */
async function preparePluginFixtures(context) {
  const fixtures = join(runnerDir, "fixtures", "plugins");
  const pluginHome = join(context.tempDir, "plugin-home");
  const pluginIndexDir = join(context.tempDir, "official-index");
  await cp(join(fixtures, "local"), join(pluginHome, "local"), {
    recursive: true,
  });
  // Imported here: the builder reads the SDK build, which the runner makes.
  const { buildPluginIndex } = await import("../plugin-index.mjs");
  buildPluginIndex({
    sourceDir: join(fixtures, "official"),
    outDir: pluginIndexDir,
  });
  Object.assign(context, {
    pluginHome,
    pluginIndexPath: join(pluginIndexDir, "index.json"),
  });
}

async function initializeE2eEnvironment(context, tempDir) {
  const {
    artifactDir,
    baseUrl,
    metadataPath,
    taskName,
    uploadPath,
    uploadPathTwo,
  } = context;
  const healthUrl = `${baseUrl}/healthz`;
  const response = await fetch(healthUrl, {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    throw new Error(`fixture health check failed: HTTP ${response.status}`);
  }
  const health = await response.json();
  if (health.taskName !== taskName || health.ok !== true) {
    throw new Error(
      `fixture health payload mismatch: ${JSON.stringify(health)}`,
    );
  }
  await stat(uploadPath);
  await stat(uploadPathTwo);
  await stat(artifactDir);
  await writeFile(
    metadataPath,
    JSON.stringify(
      {
        baseUrl,
        taskName,
        tempDir,
        artifactDir,
        startedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
    "utf8",
  );
}

/** The last JSON line with an assertion count from a case's cliLog output. */
function lastCaseReport(outputs) {
  const lines = outputs.filter(Boolean).join("\n").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith("{") && line.includes("assertions")) {
      try {
        const parsed = JSON.parse(line);
        if (typeof parsed.assertions === "number") return parsed;
      } catch {
        // not valid JSON, keep looking
      }
    }
  }
  return null;
}

function extractAssertionCount(...outputs) {
  return lastCaseReport(outputs)?.assertions ?? null;
}

/**
 * The reason a case reported for failing, or null. The process error only says
 * which command exited non-zero, which does not tell one case from another.
 */
export function extractCaseError(...outputs) {
  const error = lastCaseReport(outputs)?.error;
  return typeof error === "string" && error ? error : null;
}

function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function printSummary(results, totalMs) {
  const total = results.length;
  const passed = results.filter((r) => r.status === "pass").length;
  const failed = results.filter((r) => r.status === "fail").length;
  const skipped = results.filter((r) => r.status === "skip").length;
  const totalAssertions = results.reduce((sum, r) => sum + r.assertionCount, 0);

  console.log("");
  console.log("== E2E Summary ==");
  console.log(
    `  Passed:   ${passed}/${total}${total > 0 ? `  (${Math.round((passed / total) * 100)}%)` : ""}`,
  );
  if (failed > 0) console.log(`  Failed:   ${failed}/${total}`);
  if (skipped > 0) console.log(`  Skipped:  ${skipped}/${total}`);
  console.log(`  Total time: ${formatDuration(totalMs)}`);
  console.log(`  Assertions: ${totalAssertions}`);
  console.log("");

  // Per-case detail table
  const nameWidth = Math.max(...results.map((r) => r.name.length), 4);
  console.log("  Cases:");
  for (const result of results) {
    const statusLabel =
      result.status === "pass"
        ? "PASS"
        : result.status === "fail"
          ? "FAIL"
          : "SKIP";
    const timing =
      result.status === "skip"
        ? "       "
        : formatDuration(result.durationMs).padStart(7);
    const assertions =
      result.status === "skip"
        ? "  -"
        : `  ${result.assertionCount} assertions`;
    console.log(
      `    ${result.name.padEnd(nameWidth)}  ${timing}  ${assertions}  ${statusLabel}`,
    );
  }

  // Failure details
  const failedResults = results.filter((r) => r.status === "fail");
  if (failedResults.length > 0) {
    console.log("");
    console.log("  Failures:");
    for (const result of failedResults) {
      console.log(`    - ${result.name}: ${result.message}`);
    }
  }

  console.log("");
}
