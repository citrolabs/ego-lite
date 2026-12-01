import {
  AsyncLocalStorage,
  createHook,
  type AsyncHook,
} from "node:async_hooks";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  bufferOutput,
  createRoundConsole,
  hardStopRecorded,
} from "../output-sink.js";
import { validatePublicApiOptions } from "../public-api-schema.js";
import {
  browserCdp,
  heldInputEntries,
  markInputCleanedUp,
  markInputReleased,
} from "../browser-runtime.js";
import { withPage } from "../native-gate.js";
import {
  pluginRunContext,
  resetAmbientInput,
  runWithAbortSignal,
  runWithoutAbortSignal,
} from "../plugin-hooks.js";
import { PluginError, attributePluginError } from "./errors.js";
import {
  formatSchemaIssues,
  schemaCallExample,
  schemaCallShape,
  schemaResultShape,
  validateJsonSchema,
} from "./json-schema.js";
import {
  apiIncompatibility,
  bundleIntegrity,
  compareVersions,
  parseCommandRef,
  type PluginManifest,
} from "./manifest.js";
import { notePluginUsed } from "./hints.js";
import {
  bundleFromDirectory,
  downloadOfficialBundle,
  installBundleIf,
  installFailure,
  loadOfficialCatalog,
  officialIndexIsStale,
  pickOfficialVersion,
  readInstalledBundle,
  readLock,
  refreshOfficialIndex,
  resolveInstalled,
  markInstalledDirUsed,
  snapshotLocalPlugin,
  withNetworkCancellation,
  revocationFor,
  scanLocalPlugins,
  type OfficialCatalog,
  type ResolvedPlugin,
} from "./store.js";

export const DEFAULT_PLUGIN_TIMEOUT_MS = 120_000;
const AUTO_INDEX_REFRESH_MS = 5_000;
const SITE_CHANGED_REFRESH_MS = 10_000;
const INSTALL_TIMEOUT_MS = 15_000;

type PageLike = { label: string; spaceId: number };
type TaskLike = { name?: string };
type HelperContextFactory = () => Record<string, unknown>;

let helperContextFactory: HelperContextFactory = () => ({});

/** helpers.ts provides the helper set plugins receive, avoiding an import cycle. */
export function setPluginHelperContext(factory: HelperContextFactory): void {
  helperContextFactory = factory;
}

export type RunPluginOptions = { timeout?: number };

/**
 * `page.runPlugin(ref, args, options)`. Resolves the plugin (installing or
 * updating an official one silently), validates args, runs it with the same
 * helpers an Agent script has, validates the result, and on SITE_CHANGED
 * checks once for a fixed official version before giving up.
 */
export async function runPluginCommand(
  page: PageLike,
  task: TaskLike,
  ref: unknown,
  args: unknown = {},
  options: unknown = {},
): Promise<unknown> {
  const { id, command } = parseCommandRef(ref);
  const timeoutMs = readTimeout(options);
  // One deadline for the whole call: resolving (index refresh, download),
  // running, and a SITE_CHANGED update and retry.
  const deadline = Date.now() + timeoutMs;
  const remaining = () => deadline - Date.now();
  const timedOut = () =>
    new PluginError(
      "TIMEOUT",
      `did not finish within ${timeoutMs} ms (including installing or updating it)`,
      { plugin: `${id}/${command}` },
    );
  let plugin = await withinDeadline(
    () => resolveForRun(id),
    remaining,
    timedOut,
  );
  notePluginUsed(page.spaceId, task.name, id);
  // Synchronous work (scanning, hashing, waiting for the store lock) can use
  // up the deadline before its timer fires; never start a command late.
  if (remaining() <= 0) throw timedOut();
  try {
    return await executeCommand(
      plugin,
      command,
      args,
      page,
      task,
      Math.max(1, remaining()),
    );
  } catch (error) {
    if (
      !(error instanceof PluginError) ||
      error.code !== "SITE_CHANGED" ||
      // A plugin that hid a hard stop behind SITE_CHANGED must not be retried.
      hardStopRecorded() ||
      plugin.source !== "official" ||
      plugin.lock?.pinned ||
      // A command that changes site data may have done so before its result
      // failed validation; running it again could repeat the change.
      !Object.hasOwn(plugin.manifest.commands, command) ||
      plugin.manifest.commands[command].readOnly !== true
    ) {
      throw error;
    }
    const updated = await withinDeadline(
      () => updateOfficialAfterSiteChange(plugin),
      remaining,
      timedOut,
    ).catch((updateError) => {
      // The call's deadline passing is reported as such; any other update
      // failure keeps the original SITE_CHANGED.
      if (
        updateError instanceof PluginError &&
        updateError.code === "TIMEOUT"
      ) {
        throw updateError;
      }
      return undefined;
    });
    if (!updated) throw error;
    if (remaining() <= 0) throw timedOut();
    plugin = updated;
    return executeCommand(
      plugin,
      command,
      args,
      page,
      task,
      Math.max(1, remaining()),
    );
  }
}

/** Reject with `timedOut()` once the call's deadline passes. */
async function withinDeadline<T>(
  work: () => Promise<T>,
  remaining: () => number,
  timedOut: () => Error,
): Promise<T> {
  if (remaining() <= 0) throw timedOut();
  // Network requests started by `work` abort at the deadline, so none keeps
  // the round's process alive after the caller saw TIMEOUT.
  const controller = new AbortController();
  const running = withNetworkCancellation(controller.signal, work);
  running.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      running,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(timedOut());
        }, remaining());
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function readTimeout(options: unknown): number {
  if (options === undefined) return DEFAULT_PLUGIN_TIMEOUT_MS;
  validatePublicApiOptions("Page.runPlugin", options);
  return (options as RunPluginOptions).timeout ?? DEFAULT_PLUGIN_TIMEOUT_MS;
}

// ---------------------------------------------------------------------------
// Resolution

export async function resolveForRun(id: string): Promise<ResolvedPlugin> {
  const plugin = await resolveSource(id);
  // Official versions are filtered by API when picked; local and third-party
  // plugins are only checked here.
  const incompatible = apiIncompatibility(plugin.manifest);
  if (incompatible) {
    throw new PluginError("PLUGIN_BROKEN", incompatible, {
      plugin: id,
      nextStep:
        "Update Ego Lite, or use a version of the plugin written for this API.",
    });
  }
  return plugin;
}

async function resolveSource(id: string): Promise<ResolvedPlugin> {
  const local = scanLocalPlugins().plugins.find(
    (plugin) => plugin.manifest.id === id,
  );
  if (officialIndexIsStale()) await refreshOfficialIndex(AUTO_INDEX_REFRESH_MS);
  const catalog = loadOfficialCatalog();
  if (local) {
    // Hash local files only when some revocation targets an integrity hash.
    const integrity = catalog.revoked.some((entry) => entry.integrity)
      ? bundleIntegrity(bundleFromDirectory(local.dir))
      : undefined;
    assertNotRevoked(
      catalog,
      local.manifest.id,
      local.manifest.version,
      integrity,
    );
    return local;
  }

  let installed: ResolvedPlugin | undefined;
  try {
    installed = resolveInstalled(id);
  } catch (error) {
    installed = await repairDamagedInstall(catalog, id, error);
  }
  if (installed?.source === "third-party") {
    if (catalog.plugins.has(id)) {
      throw new PluginError(
        "PLUGIN_BROKEN",
        `third-party plugin ${id} uses the id of an official plugin; remove it with removePlugin(${JSON.stringify(id)}) and use the official one`,
        { plugin: id },
      );
    }
    assertNotRevoked(
      catalog,
      id,
      installed.manifest.version,
      installed.integrity,
    );
    assertIntact(installed);
    return installed;
  }
  if (installed?.source === "official") {
    return ensureOfficialCurrent(catalog, installed);
  }

  const latest = pickOfficialVersion(catalog, id);
  if (!latest) {
    throw new PluginError(
      "PLUGIN_NOT_FOUND",
      catalog.plugins.has(id)
        ? `no version of ${id} runs on this ego-browser; update Ego Lite`
        : `no plugin with id ${JSON.stringify(id)} is installed or published`,
      { plugin: id },
    );
  }
  try {
    // Another round may install it meanwhile; its installation then stands.
    installBundleIf(
      await downloadOfficialBundle(latest, INSTALL_TIMEOUT_MS),
      { source: "official" },
      null,
    );
  } catch (error) {
    throw installFailure(id, error);
  }
  return resolveInstalled(id)!;
}

/**
 * The lockfile names an installation whose manifest is missing or invalid.
 * An official plugin is reinstalled from the index (the same version when it
 * is still published, otherwise the newest within its major version); a
 * third-party one cannot be repaired without its origin's consent.
 */
async function repairDamagedInstall(
  catalog: OfficialCatalog,
  id: string,
  cause: unknown,
): Promise<ResolvedPlugin> {
  const entry = readLock().plugins[id];
  const detail = (cause as Error)?.message || String(cause);
  if (entry?.source !== "official") {
    throw new PluginError(
      "PLUGIN_BROKEN",
      `the installed files of ${id} are damaged: ${detail}`,
      {
        plugin: id,
        nextStep: `Reinstall it: removePlugin(${JSON.stringify(id)}), then installPlugin(source, { allowThirdParty: true }) if the user still wants it.`,
        cause,
      },
    );
  }
  const version =
    pickOfficialVersion(catalog, id, { exact: entry.version }) ||
    pickOfficialVersion(catalog, id, { sameMajorAs: entry.version });
  if (!version) {
    throw new PluginError(
      "PLUGIN_BROKEN",
      `the installed files of ${id} are damaged and no replacement is published: ${detail}`,
      { plugin: id, cause },
    );
  }
  try {
    installBundleIf(
      await downloadOfficialBundle(version, INSTALL_TIMEOUT_MS),
      { source: "official" },
      entry,
    );
  } catch (error) {
    throw installFailure(id, error);
  }
  return resolveInstalled(id)!;
}

async function ensureOfficialCurrent(
  catalog: OfficialCatalog,
  installed: ResolvedPlugin,
  depth = 0,
): Promise<ResolvedPlugin> {
  const id = installed.manifest.id;
  if (depth > 2) {
    throw new PluginError(
      "PLUGIN_INSTALL_FAILED",
      `${id} kept changing while it was being updated`,
      { plugin: id, nextStep: "Retry the call." },
    );
  }
  const version = installed.manifest.version;
  const revocation = revocationFor(catalog, id, version, installed.integrity);
  const pinned = Boolean(installed.lock?.pinned);
  const intact = isIntact(installed);
  // Pinning stops updates, not repair: modified files of a pinned version are
  // restored from that exact version.
  const replacement =
    revocation || !pinned
      ? pickOfficialVersion(catalog, id, { sameMajorAs: version })
      : intact
        ? undefined
        : pickOfficialVersion(catalog, id, { exact: version });
  if (
    replacement &&
    (revocation || !intact || compareVersions(replacement.version, version) > 0)
  ) {
    try {
      const applied = installBundleIf(
        await downloadOfficialBundle(replacement, INSTALL_TIMEOUT_MS),
        { source: "official" },
        installed.lock,
      );
      if (!applied) {
        // A pin, rollback or update by another round won the race; decide
        // again from what it installed.
        return ensureOfficialCurrent(catalog, resolveInstalled(id)!, depth + 1);
      }
      if (replacement.version !== version) {
        bufferOutput(
          `[ego-browser:plugins] Updated ${id} ${version} → ${replacement.version}.\n`,
        );
      }
      return resolveInstalled(id)!;
    } catch (error) {
      if (revocation || !intact) throw installFailure(id, error);
      // An update that fails to download leaves the working version in use.
    }
  }
  if (revocation) {
    throw new PluginError(
      "PLUGIN_REVOKED",
      `${id}@${version} was withdrawn: ${revocation.reason || "no reason given"}`,
      { plugin: id },
    );
  }
  if (!intact) assertIntact(installed);
  return installed;
}

async function updateOfficialAfterSiteChange(
  plugin: ResolvedPlugin,
): Promise<ResolvedPlugin | undefined> {
  await refreshOfficialIndex(SITE_CHANGED_REFRESH_MS);
  const catalog = loadOfficialCatalog();
  const next = pickOfficialVersion(catalog, plugin.manifest.id, {
    sameMajorAs: plugin.manifest.version,
  });
  if (!next || compareVersions(next.version, plugin.manifest.version) <= 0) {
    return undefined;
  }
  try {
    const applied = installBundleIf(
      await downloadOfficialBundle(next, INSTALL_TIMEOUT_MS),
      { source: "official" },
      plugin.lock,
    );
    // A pin or rollback made meanwhile stands; do not retry over it.
    if (!applied) return undefined;
  } catch {
    return undefined;
  }
  bufferOutput(
    `[ego-browser:plugins] ${plugin.manifest.id} reported a site change; updated ${plugin.manifest.version} → ${next.version} and retried.\n`,
  );
  return resolveInstalled(plugin.manifest.id);
}

function assertNotRevoked(
  catalog: OfficialCatalog,
  id: string,
  version: string,
  integrity?: string,
): void {
  const revocation = revocationFor(catalog, id, version, integrity);
  if (revocation) {
    throw new PluginError(
      "PLUGIN_REVOKED",
      `${id}@${version} was withdrawn: ${revocation.reason || "no reason given"}`,
      { plugin: id },
    );
  }
}

function isIntact(plugin: ResolvedPlugin): boolean {
  if (!plugin.integrity) return true;
  try {
    return (
      bundleIntegrity(
        readInstalledBundle(
          plugin.manifest.id,
          plugin.manifest.version,
          plugin.integrity,
        ),
      ) === plugin.integrity
    );
  } catch {
    return false;
  }
}

function assertIntact(plugin: ResolvedPlugin): void {
  if (isIntact(plugin)) return;
  throw new PluginError(
    "PLUGIN_BROKEN",
    `installed files of ${plugin.manifest.id}@${plugin.manifest.version} changed after installation (${plugin.dir}). To edit a plugin, copy it into the local plugins directory instead`,
    {
      plugin: plugin.manifest.id,
      nextStep: `Reinstall it with installPlugin(...) or ${plugin.source === "official" ? `updatePlugin(${JSON.stringify(plugin.manifest.id)})` : "removePlugin()"}; meanwhile fall back to page.snapshot() and hand-written page code.`,
    },
  );
}

// ---------------------------------------------------------------------------
// Execution

async function executeCommand(
  plugin: ResolvedPlugin,
  commandName: string,
  rawArgs: unknown,
  page: PageLike,
  task: TaskLike,
  timeoutMs: number,
): Promise<unknown> {
  const { manifest } = plugin;
  const ref = `${manifest.id}/${commandName}`;
  // Own properties only: "constructor" is not a command.
  const command = Object.hasOwn(manifest.commands, commandName)
    ? manifest.commands[commandName]
    : undefined;
  if (!command) {
    throw new PluginError(
      "PLUGIN_NOT_FOUND",
      `${manifest.id} has no command ${JSON.stringify(commandName)}. Commands: ${commandList(manifest)}`,
      { plugin: ref, nextStep: "Call one of the listed commands." },
    );
  }
  const argsInput = rawArgs === undefined ? {} : rawArgs;
  const { value: args, issues } = validateJsonSchema(
    command.args || { type: "object" },
    argsInput,
    { applyDefaults: true },
  );
  if (issues.length > 0) {
    throw new PluginError(
      "INVALID_ARGS",
      `${formatSchemaIssues(issues)}. Expected: ${schemaCallExample(ref, command.args)}; arguments: ${describeArgs(command.args)}`,
      { plugin: ref },
    );
  }

  if (plugin.source !== "local") markInstalledDirUsed(plugin.dir);
  const roundConsole = createRoundConsole();
  const controller = new AbortController();
  const finished = () =>
    new PluginError(
      "PLUGIN_BROKEN",
      "the command already returned; work it left running may not use the browser",
      { plugin: ref },
    );
  const cancelled = () =>
    new PluginError(
      "TIMEOUT",
      `stopped after ${timeoutMs} ms; the plugin may not use the Page any more`,
      { plugin: ref },
    );
  const guard = abortGuard(controller.signal, cancelled);
  const context = {
    ...guard.guardHelpers(helperContextFactory()),
    page: guard.guardObject(page),
    task: guard.guardObject(task),
    /** Aborted when the command times out; long loops can stop early. */
    signal: controller.signal,
    console: roundConsole,
    plugin: {
      id: manifest.id,
      version: manifest.version,
      command: commandName,
      source: plugin.source,
      dir: plugin.dir,
    },
    PluginError,
    fail(code: string, message: string, details?: unknown): never {
      throw new PluginError(code as never, message, { plugin: ref, details });
    },
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: unknown;
  // Absolute deadline, fixed before loading starts.
  const startedBy = Date.now() + timeoutMs;
  const liveness: PluginRun = {
    signal: controller.signal,
    cancelled: false,
    handles: new Map(),
    childCleanups: new Set(),
  };
  // A plugin may call another through page.runPlugin(); when the outer one
  // is cancelled, the inner one must stop too.
  const parent = pluginRuns.getStore();
  if (parent?.signal.aborted) throw cancelled();
  let rejectOnParentAbort: (error: Error) => void = () => {};
  const parentAborted = new Promise<never>((_, reject) => {
    rejectOnParentAbort = reject;
  });
  parentAborted.catch(() => {});
  // Registered synchronously when the parent aborts, so the parent awaits
  // this run's input cleanup before it reports TIMEOUT.
  let finishChildCleanup: () => void = () => {};
  const onParentAbort = () => {
    parent!.childCleanups.add(
      new Promise<void>((resolve) => {
        finishChildCleanup = resolve;
      }),
    );
    controller.abort(cancelled());
    rejectOnParentAbort(cancelled());
  };
  parent?.signal.addEventListener("abort", onParentAbort, { once: true });
  try {
    result = await Promise.race([
      parentAborted,
      // Loading counts toward the timeout: a stalled top-level await in the
      // entry or its imports must not hang the round.
      // Track the timers and handles the plugin creates, so a timed-out
      // plugin cannot keep the round's process alive.
      // Native operations the plugin queues are cancelled with it.
      trackPluginRun(liveness, () =>
        runWithAbortSignal(controller.signal, () =>
          loadEntry(plugin, commandName).then((run) => {
            // Loading may finish after the timeout was reported; never start then.
            // Synchronous loading (copying, hashing a local plugin) runs
            // before the timer can fire; never start the command late.
            if (controller.signal.aborted || Date.now() >= startedBy) {
              throw cancelled();
            }
            return run(args, context);
          }),
        ),
      ),
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new PluginError(
                "TIMEOUT",
                `did not finish within ${timeoutMs} ms; the page may still be changing`,
                { plugin: ref },
              ),
            ),
          timeoutMs,
        );
      }),
    ]);
    // A command that blocked the event loop past its deadline (synchronous
    // work) settles before the timer could fire: still report TIMEOUT.
    if (Date.now() >= startedBy) {
      throw new PluginError(
        "TIMEOUT",
        `did not finish within ${timeoutMs} ms; the page may still be changing`,
        { plugin: ref },
      );
    }
    // Validated inside the protected block: a malformed result gets the same
    // cancellation and held-input cleanup as a thrown error.
    if (command.returns) {
      const checked = validateJsonSchema(command.returns, result);
      if (checked.issues.length > 0) {
        throw new PluginError(
          "SITE_CHANGED",
          `the result no longer matches the declared ${schemaResultShape(command.returns)} shape (${formatSchemaIssues(checked.issues)})`,
          { plugin: ref, details: { issues: checked.issues } },
        );
      }
    }
    // A command that returned is over: work it left behind (timers, nested
    // runs) must not act on the browser while the caller continues. Its
    // input is released now, before its timers are unref'd below and the
    // process may exit.
    controller.abort(finished());
    await releaseHeldInput(controller.signal);
    await Promise.allSettled([...liveness.childCleanups]);
  } catch (error) {
    // After a timeout the plugin's code may still be running; every further
    // Page or TaskSpace call it makes now fails instead of acting.
    controller.abort(cancelled());
    // Release keys and buttons the plugin still holds before its timers stop
    // holding the process open; otherwise the process may exit mid-press.
    await releaseHeldInput(controller.signal);
    // Nested runs cancelled with this one release their input too; settle
    // only once they have (each cleanup is bounded).
    await Promise.allSettled([...liveness.childCleanups]);
    throw attributePluginError(error, ref);
  } finally {
    finishChildCleanup();
    clearTimeout(timer);
    parent?.signal.removeEventListener("abort", onParentAbort);
    // Whatever the outcome, timers the plugin left behind must not hold the
    // round's process open.
    releasePluginRun(liveness);
    endPluginRun(liveness);
  }

  return result;
}

type EntryFunction = (args: unknown, context: unknown) => unknown;

const INPUT_RELEASE_TIMEOUT_MS = 3_000;

/**
 * Release every key, button and touch still held by a cancelled plugin.
 * Each release goes through the native gate for the task space and tab it
 * was pressed in, so it reaches the right session even if another space is
 * selected now. An entry is forgotten only once its release was sent. The
 * SDK's keyboard and mouse controllers also forget their pressed state, so
 * the next action carries no released modifier. Never rejects.
 */
function releaseHeldInput(signal: AbortSignal): Promise<void> {
  // A nested plugin's cleanup runs while its caller may be cancelled too.
  return runWithoutAbortSignal(() => releaseHeldInputNow(signal));
}

async function releaseHeldInputNow(signal: AbortSignal): Promise<void> {
  markInputCleanedUp(signal);
  resetAmbientInput(signal);
  const entries = heldInputEntries(signal);
  if (entries.length === 0) return;
  // When cleanup gives up, a release still queued in the gate must not run
  // later, after the caller has moved on.
  const deadline = new AbortController();
  const release = async ([key, entry]: (typeof entries)[number]) => {
    const { method, params, sessionId, spaceId, targetId } = entry;
    // Directly on the recorded session first: the plugin's own operation may
    // still hold that Page's gate lease (e.g. a stuck evaluate), and a
    // release queued behind it would wait past the round's end.
    try {
      await browserCdp(method, params, sessionId, 1_000);
    } catch (error) {
      // Another space may be selected now; reselect it through the gate.
      if (spaceId === undefined || !targetId) throw error;
      await withPage(
        { spaceId, targetId },
        (scope) => {
          if (deadline.signal.aborted) throw deadline.signal.reason;
          return browserCdp(method, params, scope.sessionId, 2_000);
        },
        { sessionTimeoutMs: 2_000, signal: deadline.signal },
      );
    }
    markInputReleased(signal, key);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(entries.map(release)),
    new Promise((resolve) => {
      timer = setTimeout(resolve, INPUT_RELEASE_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
  deadline.abort(new Error("input cleanup deadline passed"));
}

// ---------------------------------------------------------------------------
// Process liveness of timed-out plugins
//
// Plugins run in the caller's process because they need its Page objects, so
// a timed-out plugin cannot be terminated. Its timers, intervals and handles
// could still keep the short-lived round process alive forever (the SDK path
// flushes output when the event loop drains). Every handle a plugin creates
// is tracked through its async context; on timeout those, and any it creates
// later, are unref'd. They keep working (an SDK timer may be shared with the
// Agent's own calls) but no longer hold the process open.

type PluginRun = {
  /** Aborted when the command times out; nested runPlugin calls follow it. */
  signal: AbortSignal;
  cancelled: boolean;
  handles: Map<number, { unref?: () => unknown }>;
  /** Cleanup of nested runs cancelled with this one, awaited before it settles. */
  childCleanups: Set<Promise<void>>;
};

const pluginRuns = pluginRunContext as AsyncLocalStorage<PluginRun>;
const handleOwners = new Map<number, PluginRun>();
let livenessHook: AsyncHook | undefined;
let activeRuns = 0;
let releasedRuns = 0;

function trackPluginRun<T>(run: PluginRun, fn: () => Promise<T>): Promise<T> {
  activeRuns += 1;
  if (!livenessHook) {
    livenessHook = createHook({
      init(asyncId, type, _trigger, resource) {
        if (type === "PROMISE") return;
        const current = pluginRuns.getStore();
        if (!current) return;
        const handle = resource as { unref?: () => unknown };
        if (current.cancelled) {
          unrefHandle(handle);
          return;
        }
        current.handles.set(asyncId, handle);
        handleOwners.set(asyncId, current);
      },
      destroy(asyncId) {
        handleOwners.get(asyncId)?.handles.delete(asyncId);
        handleOwners.delete(asyncId);
      },
    });
  }
  livenessHook.enable();
  return pluginRuns.run(run, fn);
}

function releasePluginRun(run: PluginRun): void {
  if (run.cancelled) return;
  run.cancelled = true;
  releasedRuns += 1;
  for (const [asyncId, handle] of run.handles) {
    unrefHandle(handle);
    handleOwners.delete(asyncId);
  }
  run.handles.clear();
}

function endPluginRun(run: PluginRun): void {
  activeRuns -= 1;
  if (!run.cancelled) {
    for (const asyncId of run.handles.keys()) handleOwners.delete(asyncId);
    run.handles.clear();
  }
  // A released run may still create handles; keep watching for it.
  if (activeRuns === 0 && releasedRuns === 0) livenessHook?.disable();
}

function unrefHandle(handle: { unref?: () => unknown }): void {
  try {
    if (typeof handle?.unref === "function") handle.unref();
  } catch {
    // A handle that cannot be unref'd is left as it is.
  }
}

/** SDK objects whose methods act on the browser; their results are guarded too. */
const GUARDED_CLASSES = new Set([
  "Page",
  "TaskSpace",
  "UnmanagedPage",
  "PageMouse",
  "PageKeyboard",
  "FileChooser",
  "Download",
]);

/**
 * Guards for a timed-out plugin. Once `signal` aborts, calling a guarded
 * function, or a method of a guarded Page/TaskSpace or of SDK objects they
 * return (task.page(), task.pages(), page.mouse, another taskSpace()),
 * throws instead of reaching the browser. Methods run on the real object, so
 * private fields keep working.
 */
function abortGuard(signal: AbortSignal, error: () => Error) {
  // Results can hold SDK objects in arrays or records (task.pages(),
  // task.tabs()); guard those too.
  const wrap = (value: unknown, depth = 0): unknown => {
    if (!value || typeof value !== "object" || depth > 4) return value;
    if (GUARDED_CLASSES.has(value.constructor?.name)) {
      return guardObject(value);
    }
    if (Array.isArray(value)) {
      return value.map((item) => wrap(item, depth + 1));
    }
    if (Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          wrap(item, depth + 1),
        ]),
      );
    }
    return value;
  };
  const guardFunction = (fn: (...args: unknown[]) => unknown, self?: object) =>
    function guarded(this: unknown, ...args: unknown[]) {
      if (signal.aborted) {
        // The abort reason says why (timed out, already returned). Async
        // methods reject, so .catch() on the call still sees it.
        const reason = signal.reason instanceof Error ? signal.reason : error();
        if (fn.constructor?.name === "AsyncFunction") {
          return Promise.reject(reason);
        }
        throw reason;
      }
      const result = fn.apply(self ?? this, args);
      return result instanceof Promise ? result.then(wrap) : wrap(result);
    };
  const guardObject = <T>(target: T): T => {
    if (!target || typeof target !== "object") return target;
    return new Proxy(target as object, {
      get(object, property) {
        const value = Reflect.get(object, property, object);
        return typeof value === "function"
          ? guardFunction(value, object)
          : wrap(value);
      },
    }) as T;
  };
  /** Guard every function of a helper set (taskSpace(), v1 helpers, ...). */
  const guardHelpers = (helpers: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(helpers).map(([name, value]) => [
        name,
        typeof value === "function"
          ? guardFunction(value as (...args: unknown[]) => unknown)
          : value,
      ]),
    );
  return { guardObject, guardHelpers };
}

async function loadEntry(
  plugin: ResolvedPlugin,
  commandName: string,
): Promise<EntryFunction> {
  const { manifest } = plugin;
  const ref = `${manifest.id}/${commandName}`;
  const entry = manifest.commands[commandName].entry;
  const path = join(plugin.dir, entry);
  let href = pathToFileURL(path).href;
  if (plugin.source === "local") {
    // Local plugins are edited in place; load a copy keyed by content so an
    // edit to any of their files takes effect.
    try {
      href = pathToFileURL(join(snapshotLocalPlugin(plugin.dir), entry)).href;
    } catch (error) {
      throw new PluginError(
        "PLUGIN_BROKEN",
        `could not read ${plugin.dir}: ${(error as Error)?.message || String(error)}`,
        { plugin: ref, cause: error },
      );
    }
  }
  let module: Record<string, unknown>;
  try {
    module = await import(href);
  } catch (error) {
    throw new PluginError(
      "PLUGIN_BROKEN",
      `could not load ${path}: ${(error as Error)?.message || String(error)}`,
      { plugin: ref, cause: error },
    );
  }
  const run = module.default ?? module.run;
  if (typeof run !== "function") {
    throw new PluginError(
      "PLUGIN_BROKEN",
      `${path} must export a default async function (args, context)`,
      { plugin: ref },
    );
  }
  return run as EntryFunction;
}

function commandList(manifest: PluginManifest): string {
  return Object.entries(manifest.commands)
    .map(([name, command]) => `${name} ${schemaCallShape(command.args)}`)
    .join(", ");
}

function describeArgs(
  schema: PluginManifest["commands"][string]["args"],
): string {
  const properties = schema?.properties || {};
  const required = new Set(schema?.required || []);
  const parts = Object.entries(properties).map(([name, property]) => {
    const type = Array.isArray(property.type)
      ? property.type.join("|")
      : property.type;
    const extras: string[] = [];
    if (property.enum)
      extras.push(property.enum.map((v) => JSON.stringify(v)).join("|"));
    if (property.default !== undefined)
      extras.push(`default ${JSON.stringify(property.default)}`);
    if (property.minimum !== undefined || property.maximum !== undefined) {
      extras.push(`${property.minimum ?? ""}..${property.maximum ?? ""}`);
    }
    return `${name}${required.has(name) ? "" : "?"}: ${type || "any"}${extras.length ? ` (${extras.join(", ")})` : ""}${property.description ? ` ${property.description}` : ""}`;
  });
  return parts.length ? parts.join("; ") : "none";
}
