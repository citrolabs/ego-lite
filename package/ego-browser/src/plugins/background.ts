import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { registerRoundFinalizer } from "../output-sink.js";
import { sitePluginsEnabled } from "./feature.js";
import { readMaintenanceState, writeMaintenanceState } from "./maintenance.js";
import {
  INDEX_RETRY_MS,
  officialIndexIsStale,
  officialIndexUrl,
  pluginPaths,
  withStoreLock,
} from "./store.js";

/**
 * Starts plugin maintenance (maintenance.ts) in the background, so no Agent
 * round waits for a download.
 *
 * ego lite runs every `ego-browser nodejs` script in one long-lived Node
 * process, but discards a script's context, timers included, when the script
 * ends, and its Node helper cannot be started on its own. So at the end of a
 * round that finds maintenance due, the SDK starts the ego lite CLI detached
 * with a script that calls the runPluginMaintenance() helper; ego lite runs
 * that script as a round of its own, with its bundled SDK, next to the
 * Agent's rounds and without delaying them.
 */

/** A run that started this long ago and did not finish is presumed dead. */
const RUN_EXPIRES_MS = 10 * 60 * 1000;
/** Earliest restart after a run started, also when a round asks for one. */
const MIN_INTERVAL_MS = 60 * 1000;
const VERSION_PROBE_MS = 500;
const SERVER_NAME = /^[A-Za-z0-9._-]{1,64}$/;

let requested = false;
let runtime: BrowserVersionRuntime | undefined;
let launching: Promise<unknown> = Promise.resolve();
let launchOverrides: {
  findLaunch?: typeof hostLaunch;
  start?: typeof startDetached;
} = {};

/** Tests replace the host CLI lookup and the detached start. */
export const __testing = {
  setLaunch(overrides: typeof launchOverrides = {}): void {
    launchOverrides = overrides;
  },
};

/**
 * Check for due maintenance at the end of every round, and let
 * requestPluginMaintenance() start it at once. Call after the round's output
 * sink was reset, from both startup paths.
 */
export function installBackgroundMaintenance(
  ego: BrowserVersionRuntime | undefined,
): void {
  runtime = ego;
  if (!ego) return;
  registerRoundFinalizer(async () => {
    await scheduleBackgroundMaintenance(ego);
    return undefined;
  });
}

/**
 * Start maintenance now even if the index is fresh, for example after a
 * plugin reported SITE_CHANGED or a missing plugin. It starts at once rather
 * than at the round's end: a round whose script throws skips its finalizers.
 * Await maintenanceLaunched() before throwing, so the round does not end
 * while the launch is still being prepared.
 */
export function requestPluginMaintenance(): void {
  requested = true;
  if (runtime) launching = scheduleBackgroundMaintenance(runtime);
}

/**
 * Settles once a requested launch has started or been skipped. Bounded by
 * the host lookup (VERSION_PROBE_MS, the `ps` timeout); never rejects.
 */
export function maintenanceLaunched(): Promise<unknown> {
  return launching;
}

export function pluginMaintenanceRequested(): boolean {
  return requested;
}

/** Forget this round's request. Real rounds get a fresh module; tests reuse one. */
export function resetPluginMaintenanceRequest(): void {
  requested = false;
  runtime = undefined;
  launching = Promise.resolve();
}

export function backgroundMaintenanceEnabled(): boolean {
  const value = process.env.EGO_BROWSER_PLUGIN_AUTO_UPDATE;
  if (value && ["0", "off", "false"].includes(value.toLowerCase())) {
    return false;
  }
  return officialIndexUrl() !== undefined;
}

type BrowserVersionRuntime = {
  getBrowserVersion?: () => unknown | Promise<unknown>;
  getFeatures?: () => unknown | Promise<unknown>;
};

/**
 * Start background maintenance when it is due and none ran in the last
 * minute, and only while the browser's site plugins switch is on
 * (feature.ts). Returns whether it started one. Never throws.
 */
export async function scheduleBackgroundMaintenance(
  ego: BrowserVersionRuntime | undefined,
  {
    now = Date.now(),
    findLaunch = launchOverrides.findLaunch ?? hostLaunch,
    start = launchOverrides.start ?? startDetached,
  }: {
    now?: number;
    findLaunch?: (
      ego: BrowserVersionRuntime | undefined,
    ) => Promise<Launch | undefined>;
    start?: (launch: Launch) => void;
  } = {},
): Promise<boolean> {
  try {
    if (!backgroundMaintenanceEnabled()) return false;
    if (!(await sitePluginsEnabled(ego))) return false;
    if (!requested && !officialIndexIsStale(now) && !retryDue(now)) {
      return false;
    }
    if (!mayStart(now)) return false;
    const launch = await findLaunch(ego);
    if (!launch) return false;
    // Claim the run under the store lock: rounds ending together start one.
    // Never wait for it: waiting blocks the event loop, and so the round's
    // output. A busy store (another process installing) defers maintenance
    // to a later round.
    const claimed = withStoreLock(
      () => {
        if (!mayStart(now)) return false;
        writeMaintenanceState({ ...readMaintenanceState(), startedAt: now });
        return true;
      },
      { waitMs: 0 },
    );
    if (!claimed) return false;
    start(launch);
    requested = false;
    return true;
  } catch {
    // Maintenance is an optimisation; a round must never fail because of it.
    return false;
  }
}

/**
 * A run whose index fetch or a download failed is retried after the same
 * cooldown as a failed index fetch, not only when the index expires. So is
 * a run that never finished (the browser quit, or the CLI did not start)
 * once it is presumed dead: it may have refreshed the index first.
 */
function retryDue(now: number): boolean {
  const { startedAt = 0, finishedAt, results, error } = readMaintenanceState();
  if (startedAt > (finishedAt ?? 0) && now - startedAt >= RUN_EXPIRES_MS) {
    return true;
  }
  const failed =
    error !== undefined ||
    (results || []).some((result) => result.status === "failed");
  return (
    failed && finishedAt !== undefined && now - finishedAt >= INDEX_RETRY_MS
  );
}

function mayStart(now: number): boolean {
  const { startedAt = 0, finishedAt = 0 } = readMaintenanceState();
  const running = startedAt > finishedAt && now - startedAt < RUN_EXPIRES_MS;
  return !running && now - startedAt >= MIN_INTERVAL_MS;
}

export type Launch = { cli: string; globalArgs: string[] };

/**
 * The CLI of the running ego lite and the option that connects it to this
 * browser instance. Undefined when this is not ego lite's Node runtime or
 * the CLI could not reach a running instance: without a reachable instance
 * the CLI would start the browser itself.
 */
async function hostLaunch(
  ego: BrowserVersionRuntime | undefined,
): Promise<Launch | undefined> {
  const exe = process.execPath;
  if (process.platform === "win32") {
    // Installed: Application\ego.exe runs Node, and the CLI of the running
    // version is Application\<version>\ego-browser.exe. The active_version_dir
    // junction on PATH can name an older version, whose CLI cannot connect:
    // the service name includes the version. Development builds place the
    // CLI beside ego.exe.
    const version = await browserVersion(ego);
    if (!version) return undefined;
    const cli = [
      join(dirname(exe), version, "ego-browser.exe"),
      join(dirname(exe), "ego-browser.exe"),
    ].find((path) => existsSync(path));
    if (!cli) return undefined;
    const server = windowsServer(version, exe);
    return server && { cli, globalArgs: server };
  }
  // macOS: the CLI and "ego Helper (Node).app" are both in the framework's
  // Helpers directory; exe is Helpers/<helper>.app/Contents/MacOS/<helper>.
  // Linux: the CLI sits beside the browser executable.
  const cli =
    process.platform === "darwin"
      ? join(dirname(dirname(dirname(dirname(exe)))), "ego-browser")
      : join(dirname(exe), "ego-browser");
  if (!existsSync(cli)) return undefined;
  // The Node runtime's parent is the browser, started with
  // --ego-server-name=<name> when it is a named instance.
  const parent = execFileSync(
    "ps",
    ["-o", "args=", "-p", String(process.ppid)],
    { encoding: "utf8", timeout: 2_000 },
  );
  const name = /(?:^|\s)--ego-server-name[= ](\S+)/.exec(parent)?.[1];
  if (name !== undefined && !SERVER_NAME.test(name)) return undefined;
  return { cli, globalArgs: name ? [`--ego-server-name=${name}`] : [] };
}

function windowsServer(version: string, exe: string): string[] | undefined {
  const product = /ego lite/i.test(exe) ? "egolite" : "ego";
  return windowsServerArgs(readdirSync("\\\\.\\pipe\\"), product, version);
}

/**
 * Windows: the CLI services are named pipes mojo.<company>.<product>.<version>
 * with a ".<name>" suffix for a named instance. The maintenance script runs
 * in the Node runtime of the instance it connects to, with that instance's
 * plugin settings (EGO_BROWSER_PLUGIN_HOME, EGO_BROWSER_PLUGIN_INDEX), so it
 * must be this instance. Unlike macOS, Windows does not tell this runtime
 * its instance name, so connect only when one instance is running: with
 * several, maintenance waits for a call that can run it in this process.
 */
export function windowsServerArgs(
  pipes: string[],
  product: string,
  version: string,
): string[] | undefined {
  const pattern = new RegExp(
    `^mojo\\.[^.]+\\.${product}\\.${version.replace(/\./g, "\\.")}(?:\\.(.+))?$`,
  );
  const instances = pipes
    .map((pipe) => pattern.exec(pipe))
    .filter((match) => match !== null)
    .map((match) => match[1]);
  if (instances.length !== 1) return undefined;
  const [name] = instances;
  if (name === undefined) return [];
  return SERVER_NAME.test(name) ? [`--ego-server-name=${name}`] : undefined;
}

async function browserVersion(
  ego: BrowserVersionRuntime | undefined,
): Promise<string | undefined> {
  if (typeof ego?.getBrowserVersion !== "function") return undefined;
  const info = (await Promise.race([
    ego.getBrowserVersion(),
    delay(VERSION_PROBE_MS, undefined, { ref: false }),
  ])) as { currentVersion?: unknown } | undefined;
  const version = info?.currentVersion;
  return typeof version === "string" && /^\d+(?:\.\d+){3}$/.test(version)
    ? version
    : undefined;
}

function startDetached({ cli, globalArgs }: Launch): void {
  const paths = pluginPaths();
  mkdirSync(paths.home, { recursive: true });
  const job = join(paths.home, "maintenance-job.js");
  writeFileSync(job, "await runPluginMaintenance();\n");
  const input = openSync(job, "r");
  const output = openSync(join(paths.home, "maintenance.log"), "w");
  try {
    const child = spawn(cli, [...globalArgs, "nodejs"], {
      detached: true,
      windowsHide: true,
      stdio: [input, output, output],
    });
    child.on("error", () => {});
    child.unref();
  } finally {
    closeSync(input);
    closeSync(output);
  }
}
