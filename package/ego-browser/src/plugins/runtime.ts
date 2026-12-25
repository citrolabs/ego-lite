import {
  AsyncLocalStorage,
  createHook,
  type AsyncHook,
} from "node:async_hooks";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  assertMcpOperation,
  isMcpMode,
  markMcpCleanupFailure,
} from "../mcp-context.js";
import { createRoundConsole } from "../output-sink.js";
import { validatePublicApiOptions } from "../public-api-schema.js";
import {
  browserCdp,
  deferDialogRelease,
  heldInputEntries,
  markInputCleanedUp,
  markInputReleased,
} from "../browser-runtime.js";
import { withPage } from "../native-gate.js";
import {
  pluginRunContext,
  ambientAbortSignal,
  onAmbientCleanup,
  resetAmbientInput,
  roundAbortReason,
  runAmbientCleanups,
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
  entryFile,
  parseCommandRef,
  type PluginManifest,
} from "./manifest.js";
import { notePluginUsed } from "./hints.js";
import {
  installedBundleIntact,
  isDelisted,
  loadOfficialCatalog,
  officialIndexUnavailable,
  readLock,
  resolveInstalled,
  markInstalledDirUsed,
  snapshotLocalPlugin,
  scanLocalPlugins,
  type ResolvedPlugin,
} from "./store.js";
import { maintenanceLaunched, requestPluginMaintenance } from "./background.js";

export const DEFAULT_PLUGIN_TIMEOUT_MS = 120_000;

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
 * `page.runPlugin(ref, args, options)`. Runs an installed or local plugin
 * with the same helpers an Agent script has, validating its args and result.
 * Nothing is downloaded here: missing, outdated or damaged official plugins
 * are handled by background maintenance, which this call asks for.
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
  const deadline = Date.now() + timeoutMs;
  try {
    const plugin = resolveForRun(id);
    notePluginUsed(page.spaceId, task.name, id);
    try {
      return await executeCommand(
        plugin,
        command,
        args,
        page,
        task,
        timeoutMs,
        deadline,
      );
    } catch (error) {
      if (
        error instanceof PluginError &&
        error.code === "SITE_CHANGED" &&
        plugin.source === "official"
      ) {
        // A fixed version may be published already; fetch it in the
        // background for a later round.
        requestPluginMaintenance();
      }
      throw error;
    }
  } catch (error) {
    // The Agent's script may not catch this error, and a round that throws
    // can end (and lose its context) before a requested launch starts.
    await maintenanceLaunched();
    throw error;
  }
}

function readTimeout(options: unknown): number {
  if (options === undefined) return DEFAULT_PLUGIN_TIMEOUT_MS;
  validatePublicApiOptions("Page.runPlugin", options);
  return (options as RunPluginOptions).timeout ?? DEFAULT_PLUGIN_TIMEOUT_MS;
}

// ---------------------------------------------------------------------------
// Resolution

export function resolveForRun(id: string): ResolvedPlugin {
  const plugin = resolveSource(id);
  // Official versions are filtered by API when installed; local and
  // third-party plugins are only checked here.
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

const DELISTED_NEXT_STEP =
  "Fall back to page.snapshot() and hand-written page code for this task.";

function delistedError(id: string): PluginError {
  // Maintenance uninstalls it; the round's end may not run if this throws.
  requestPluginMaintenance();
  return new PluginError(
    "PLUGIN_NOT_FOUND",
    `official plugin ${id} was removed from the official plugin index`,
    { plugin: id, nextStep: DELISTED_NEXT_STEP },
  );
}

const BACKGROUND_NEXT_STEP =
  "Ego downloads official plugins in the background; fall back to page.snapshot() and hand-written page code for this task, and use the plugin in a later round.";

function resolveSource(id: string): ResolvedPlugin {
  const local = scanLocalPlugins().plugins.find(
    (plugin) => plugin.manifest.id === id,
  );
  const catalog = loadOfficialCatalog();
  if (local) return local;

  if (isDelisted(catalog, id, readLock().plugins[id])) {
    throw delistedError(id);
  }
  let installed: ResolvedPlugin | undefined;
  try {
    installed = resolveInstalled(id);
  } catch (error) {
    const detail = (error as Error)?.message || String(error);
    if (readLock().plugins[id]?.source === "official") {
      requestPluginMaintenance();
      throw new PluginError(
        "PLUGIN_BROKEN",
        `the installed files of ${id} are damaged and will be reinstalled: ${detail}`,
        { plugin: id, nextStep: BACKGROUND_NEXT_STEP, cause: error },
      );
    }
    throw new PluginError(
      "PLUGIN_BROKEN",
      `the installed files of ${id} are damaged: ${detail}`,
      {
        plugin: id,
        nextStep: `Reinstall it: removePlugin(${JSON.stringify(id)}), then installPlugin(source, { allowThirdParty: true }) if the user still wants it.`,
        cause: error,
      },
    );
  }
  if (installed?.source === "third-party") {
    if (catalog.plugins.has(id)) {
      throw new PluginError(
        "PLUGIN_BROKEN",
        `third-party plugin ${id} uses the id of an official plugin; remove it with removePlugin(${JSON.stringify(id)}) and use the official one`,
        { plugin: id },
      );
    }
    assertIntact(installed);
    return installed;
  }
  if (installed) return checkOfficial(installed);

  const known = catalog.plugins.has(id);
  const unavailable = officialIndexUnavailable();
  if (known || unavailable) {
    requestPluginMaintenance();
    throw new PluginError(
      "PLUGIN_NOT_FOUND",
      known
        ? `official plugin ${id} is not downloaded yet`
        : `no plugin ${JSON.stringify(id)} is installed, and ${unavailable}`,
      { plugin: id, nextStep: BACKGROUND_NEXT_STEP },
    );
  }
  throw new PluginError(
    "PLUGIN_NOT_FOUND",
    `no plugin with id ${JSON.stringify(id)} is installed or published`,
    { plugin: id },
  );
}

/**
 * An installed official plugin runs as long as it is intact; updates and
 * repairs happen in the background.
 */
function checkOfficial(installed: ResolvedPlugin): ResolvedPlugin {
  const id = installed.manifest.id;
  const version = installed.manifest.version;
  if (!isIntact(installed)) {
    requestPluginMaintenance();
    throw new PluginError(
      "PLUGIN_BROKEN",
      `installed files of ${id}@${version} changed after installation and will be reinstalled (${installed.dir}). To edit a plugin, copy it into the local plugins directory instead`,
      { plugin: id, nextStep: BACKGROUND_NEXT_STEP },
    );
  }
  return installed;
}

function isIntact(plugin: ResolvedPlugin): boolean {
  if (!plugin.integrity) return true;
  return installedBundleIntact(plugin.manifest.id, {
    version: plugin.manifest.version,
    integrity: plugin.integrity,
  });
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
  /** Absolute; set before resolving, so all work before the command counts. */
  deadline: number,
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

  // Synchronous work (scanning, hashing, waiting for the store lock,
  // validating large arguments) can use up the deadline; never start a
  // command late.
  if (Date.now() >= deadline) {
    throw new PluginError("TIMEOUT", `did not finish within ${timeoutMs} ms`, {
      plugin: ref,
    });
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
  const liveness: PluginRun = {
    signal: controller.signal,
    cancelled: false,
    handles: new Map(),
    childCleanups: new Set(),
  };
  // A plugin may call another through page.runPlugin(); when the outer one
  // is cancelled, the inner one must stop too.
  const parent = pluginRuns.getStore();
  const parentSignal = parent?.signal ?? ambientAbortSignal();
  const parentError = () => roundAbortReason(parentSignal) ?? cancelled();
  if (parentSignal?.aborted) throw parentError();
  let rejectOnParentAbort: (error: Error) => void = () => {};
  const parentAborted = new Promise<never>((_, reject) => {
    rejectOnParentAbort = reject;
  });
  parentAborted.catch(() => {});
  // Registered synchronously when the parent aborts, so the parent awaits
  // this run's input cleanup before it reports TIMEOUT.
  let finishChildCleanup: () => void;
  const cleanup = new Promise<void>((resolve) => {
    finishChildCleanup = resolve;
  });
  const unregister =
    !parent && parentSignal ? onAmbientCleanup(() => cleanup) : undefined;
  const onParentAbort = () => {
    parent?.childCleanups.add(cleanup);
    const error = parentError();
    controller.abort(error);
    rejectOnParentAbort(error);
  };
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });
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
            if (controller.signal.aborted || Date.now() >= deadline) {
              throw cancelled();
            }
            assertMcpOperation();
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
          Math.max(0, deadline - Date.now()),
        );
      }),
    ]);
    // Validated inside the protected block: a malformed result gets the same
    // cancellation and held-input cleanup as a thrown error.
    const checked = command.returns
      ? validateJsonSchema(command.returns, result)
      : undefined;
    // A command that blocked the event loop past its deadline (synchronous
    // work, or validating a huge result) settles before the timer could
    // fire: still report TIMEOUT.
    if (Date.now() >= deadline) {
      throw new PluginError(
        "TIMEOUT",
        `did not finish within ${timeoutMs} ms; the page may still be changing`,
        { plugin: ref },
      );
    }
    if (command.returns && checked && checked.issues.length > 0) {
      throw new PluginError(
        "SITE_CHANGED",
        `the result no longer matches the declared ${schemaResultShape(command.returns)} shape (${formatSchemaIssues(checked.issues)})`,
        { plugin: ref, details: { issues: checked.issues } },
      );
    }
    // A command that returned is over: work it left behind (timers, nested
    // runs) must not act on the browser while the caller continues. Its
    // input is released now, before its timers are unref'd below and the
    // process may exit.
    controller.abort(finished());
    await releaseHeldInput(controller.signal);
    await runAmbientCleanups(controller.signal);
    await Promise.allSettled([...liveness.childCleanups]);
  } catch (error) {
    // After a timeout the plugin's code may still be running; every further
    // Page or TaskSpace call it makes now fails instead of acting.
    controller.abort(cancelled());
    // Release keys and buttons the plugin still holds before its timers stop
    // holding the process open; otherwise the process may exit mid-press.
    await releaseHeldInput(controller.signal);
    // Waiters it armed (file chooser, download) are disposed before the
    // caller's next wait and before the round may end.
    await runAmbientCleanups(controller.signal);
    // Nested runs cancelled with this one release their input too; settle
    // only once they have (each cleanup is bounded).
    await Promise.allSettled([...liveness.childCleanups]);
    // MCP distinguishes a cancelled round from a plugin's own timeout.
    // Only propagate the original reason, not an error with a matching code.
    if (error && error === roundAbortReason(parentSignal)) throw error;
    throw attributePluginError(error, ref);
  } finally {
    finishChildCleanup();
    unregister?.();
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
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
export function releaseHeldInput(
  signal: AbortSignal,
  timeoutMs = INPUT_RELEASE_TIMEOUT_MS,
): Promise<void> {
  // A nested plugin's cleanup runs while its caller may be cancelled too.
  return runWithoutAbortSignal(() => releaseHeldInputNow(signal, timeoutMs));
}

async function releaseHeldInputNow(
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  markInputCleanedUp(signal);
  resetAmbientInput(signal);
  const entries = heldInputEntries(signal);
  if (entries.length === 0) return;
  // When cleanup gives up, a release still queued in the gate must not run
  // later, after the caller has moved on.
  const deadline = new AbortController();
  const release = async ([key, entry]: (typeof entries)[number]) => {
    if (deferDialogRelease(signal, key)) return;
    const { method, params, sessionId, spaceId, targetId } = entry;
    // Directly on the recorded session first: the plugin's own operation may
    // still hold that Page's gate lease (e.g. a stuck evaluate), and a
    // release queued behind it would wait past the round's end.
    try {
      await browserCdp(method, params, sessionId, 1_000);
    } catch (error) {
      if (deferDialogRelease(signal, key)) return;
      // MCP binds one space. Its receipt check owns any release sent above,
      // even if the local wait timed out before the browser's reply.
      if (isMcpMode()) throw error;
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
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  deadline.abort(new Error("input cleanup deadline passed"));
  if (heldInputEntries(signal).length) markMcpCleanupFailure();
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
 * The few methods of guarded classes that return a value rather than a
 * promise. Every other method rejects once a plugin is cancelled, so a
 * `.catch()` on the call still sees the error; that includes methods that
 * return a promise without being declared async, such as
 * Page.waitForEvent().
 */
const SYNC_METHODS = new Set([
  "TaskSpace.page",
  "TaskSpace.userPage",
  "PageKeyboard.modifierMask",
  "FileChooser.isMultiple",
  "Download.page",
  "Download.url",
  "Download.suggestedFilename",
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
  const guardFunction = (
    fn: (...args: unknown[]) => unknown,
    self: object | undefined,
    sync: boolean,
  ) =>
    function guarded(this: unknown, ...args: unknown[]) {
      if (signal.aborted) {
        // The abort reason says why (timed out, already returned).
        const reason = signal.reason instanceof Error ? signal.reason : error();
        if (sync) throw reason;
        return Promise.reject(reason);
      }
      const result = fn.apply(self ?? this, args);
      if (!(result instanceof Promise)) return wrap(result);
      const guarded = result.then(wrap);
      // A plugin may never await a waiter that its cleanup rejects, such as
      // a popup waiter armed before a click that timed out. Mark the new
      // promise handled so that rejection cannot end the round; whoever
      // awaits it still receives the error.
      guarded.catch(() => {});
      return guarded;
    };
  const guardObject = <T>(target: T): T => {
    if (!target || typeof target !== "object") return target;
    return new Proxy(target as object, {
      get(object, property) {
        const value = Reflect.get(object, property, object);
        return typeof value === "function"
          ? guardFunction(
              value,
              object,
              SYNC_METHODS.has(
                `${object.constructor?.name}.${String(property)}`,
              ),
            )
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
          ? guardFunction(
              value as (...args: unknown[]) => unknown,
              undefined,
              // Helpers are async except the few that only read state.
              (value as () => unknown).constructor?.name !== "AsyncFunction",
            )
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
  const entry = entryFile(manifest.commands[commandName].entry);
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
