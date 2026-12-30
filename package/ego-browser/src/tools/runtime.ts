import {
  AsyncLocalStorage,
  createHook,
  type AsyncHook,
} from "node:async_hooks";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { createRoundConsole } from "../output-sink.js";
import {
  browserCdp,
  heldInputEntries,
  markInputCleanedUp,
  markInputReleased,
} from "../browser-runtime.js";
import { withPage } from "../native-gate.js";
import {
  toolRunContext,
  resetAmbientInput,
  runAmbientCleanups,
  runWithAbortSignal,
  runWithoutAbortSignal,
} from "../tool-hooks.js";
import { ToolError, attributeToolError } from "./errors.js";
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
  toolName,
  type ToolsetManifest,
} from "./manifest.js";
import {
  installedBundleIntact,
  isDelisted,
  loadOfficialCatalog,
  officialIndexUnavailable,
  readLock,
  resolveInstalled,
  markInstalledDirUsed,
  snapshotLocalToolset,
  scanLocalToolsets,
  type ResolvedToolset,
} from "./store.js";
import { maintenanceLaunched, requestToolMaintenance } from "./background.js";

export const DEFAULT_TOOL_TIMEOUT_MS = 120_000;

type PageLike = { label: string; spaceId: number };
type TaskLike = { name?: string };
type HelperContextFactory = () => Record<string, unknown>;

let helperContextFactory: HelperContextFactory = () => ({});

/** helpers.ts provides the helper set toolsets receive, avoiding an import cycle. */
export function setToolHelperContext(factory: HelperContextFactory): void {
  helperContextFactory = factory;
}

/**
 * Run a tool of an installed or local toolset with the same helpers an Agent
 * script has, validating its input and result. `deadline` is absolute and set
 * by the caller, so everything done before the tool starts counts toward the
 * timeout. Nothing is downloaded here: missing, outdated or damaged official
 * toolsets are handled by background maintenance, which this call asks for.
 */
export async function runToolsetTool(
  page: PageLike,
  task: TaskLike,
  id: string,
  tool: string,
  input: unknown,
  timeoutMs: number = DEFAULT_TOOL_TIMEOUT_MS,
  deadline: number = Date.now() + timeoutMs,
): Promise<unknown> {
  try {
    const toolset = resolveForRun(id);
    try {
      return await executeTool(
        toolset,
        tool,
        input,
        page,
        task,
        timeoutMs,
        deadline,
      );
    } catch (error) {
      if (
        error instanceof ToolError &&
        error.code === "SITE_CHANGED" &&
        toolset.source === "official"
      ) {
        // A fixed version may be published already; fetch it in the
        // background for a later round.
        requestToolMaintenance();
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

// ---------------------------------------------------------------------------
// Resolution

export function resolveForRun(id: string): ResolvedToolset {
  const toolset = resolveSource(id);
  // Official versions are filtered by API when installed; local and
  // third-party toolsets are only checked here.
  const incompatible = apiIncompatibility(toolset.manifest);
  if (incompatible) {
    throw new ToolError("TOOL_BROKEN", incompatible, {
      tool: id,
      nextStep:
        "Update Ego Lite, or use a version of the toolset written for this API.",
    });
  }
  return toolset;
}

const DELISTED_NEXT_STEP =
  "Fall back to page.snapshot() and hand-written page code for this task.";

function delistedError(id: string): ToolError {
  // Maintenance uninstalls it; the round's end may not run if this throws.
  requestToolMaintenance();
  return new ToolError(
    "TOOL_NOT_FOUND",
    `official toolset ${id} was removed from the official toolset index`,
    { tool: id, nextStep: DELISTED_NEXT_STEP },
  );
}

const BACKGROUND_NEXT_STEP =
  "Ego downloads official toolsets in the background; fall back to page.snapshot() and hand-written page code for this task, and use the toolset in a later round.";

function resolveSource(id: string): ResolvedToolset {
  const local = scanLocalToolsets().toolsets.find(
    (toolset) => toolset.manifest.id === id,
  );
  const catalog = loadOfficialCatalog();
  if (local) return local;

  if (isDelisted(catalog, id, readLock().toolsets[id])) {
    throw delistedError(id);
  }
  let installed: ResolvedToolset | undefined;
  try {
    installed = resolveInstalled(id);
  } catch (error) {
    const detail = (error as Error)?.message || String(error);
    if (readLock().toolsets[id]?.source === "official") {
      requestToolMaintenance();
      throw new ToolError(
        "TOOL_BROKEN",
        `the installed files of ${id} are damaged and will be reinstalled: ${detail}`,
        { tool: id, nextStep: BACKGROUND_NEXT_STEP, cause: error },
      );
    }
    throw new ToolError(
      "TOOL_BROKEN",
      `the installed files of ${id} are damaged: ${detail}`,
      {
        tool: id,
        nextStep: `Reinstall it: removeTools(${JSON.stringify(id)}), then installTools(source, { allowThirdParty: true }) if the user still wants it.`,
        cause: error,
      },
    );
  }
  if (installed?.source === "third-party") {
    if (catalog.toolsets.has(id)) {
      throw new ToolError(
        "TOOL_BROKEN",
        `third-party toolset ${id} uses the id of an official toolset; remove it with removeTools(${JSON.stringify(id)}) and use the official one`,
        { tool: id },
      );
    }
    assertIntact(installed);
    return installed;
  }
  if (installed) return checkOfficial(installed);

  const known = catalog.toolsets.has(id);
  const unavailable = officialIndexUnavailable();
  if (known || unavailable) {
    requestToolMaintenance();
    throw new ToolError(
      "TOOL_NOT_FOUND",
      known
        ? `official toolset ${id} is not downloaded yet`
        : `no toolset ${JSON.stringify(id)} is installed, and ${unavailable}`,
      { tool: id, nextStep: BACKGROUND_NEXT_STEP },
    );
  }
  throw new ToolError(
    "TOOL_NOT_FOUND",
    `no toolset with id ${JSON.stringify(id)} is installed or published`,
    { tool: id },
  );
}

/**
 * An installed official toolset runs as long as it is intact; updates and
 * repairs happen in the background.
 */
function checkOfficial(installed: ResolvedToolset): ResolvedToolset {
  const id = installed.manifest.id;
  const version = installed.manifest.version;
  if (!isIntact(installed)) {
    requestToolMaintenance();
    throw new ToolError(
      "TOOL_BROKEN",
      `installed files of ${id}@${version} changed after installation and will be reinstalled (${installed.dir}). To edit a toolset, copy it into the local toolsets directory instead`,
      { tool: id, nextStep: BACKGROUND_NEXT_STEP },
    );
  }
  return installed;
}

function isIntact(toolset: ResolvedToolset): boolean {
  if (!toolset.integrity) return true;
  return installedBundleIntact(toolset.manifest.id, {
    version: toolset.manifest.version,
    integrity: toolset.integrity,
  });
}

function assertIntact(toolset: ResolvedToolset): void {
  if (isIntact(toolset)) return;
  throw new ToolError(
    "TOOL_BROKEN",
    `installed files of ${toolset.manifest.id}@${toolset.manifest.version} changed after installation (${toolset.dir}). To edit a toolset, copy it into the local toolsets directory instead`,
    {
      tool: toolset.manifest.id,
      nextStep: `Reinstall it with installTools(...) or ${toolset.source === "official" ? `updateTools(${JSON.stringify(toolset.manifest.id)})` : "removeTools()"}; meanwhile fall back to page.snapshot() and hand-written page code.`,
    },
  );
}

// ---------------------------------------------------------------------------
// Execution

async function executeTool(
  toolset: ResolvedToolset,
  tool: string,
  rawInput: unknown,
  page: PageLike,
  task: TaskLike,
  timeoutMs: number,
  /** Absolute; set before resolving, so all work before the tool counts. */
  deadline: number,
): Promise<unknown> {
  const { manifest } = toolset;
  const ref = toolName(manifest.id, tool);
  // Own properties only: "constructor" is not a tool.
  const declared = Object.hasOwn(manifest.tools, tool)
    ? manifest.tools[tool]
    : undefined;
  if (!declared) {
    throw new ToolError(
      "TOOL_NOT_FOUND",
      `toolset ${manifest.id} has no tool ${JSON.stringify(tool)}. Its tools: ${toolList(manifest)}`,
      { tool: ref, nextStep: "Call one of the listed tools." },
    );
  }
  const given = rawInput === undefined ? {} : rawInput;
  const { value: input, issues } = validateJsonSchema(
    declared.inputSchema || { type: "object" },
    given,
    { applyDefaults: true },
  );
  if (issues.length > 0) {
    throw new ToolError(
      "INVALID_ARGS",
      `${formatSchemaIssues(issues)}. Expected: ${schemaCallExample(ref, declared.inputSchema)}; input: ${describeArgs(declared.inputSchema)}`,
      { tool: ref },
    );
  }

  // Synchronous work (scanning, hashing, waiting for the store lock,
  // validating large arguments) can use up the deadline; never start a
  // tool late.
  if (Date.now() >= deadline) {
    throw new ToolError("TIMEOUT", `did not finish within ${timeoutMs} ms`, {
      tool: ref,
    });
  }
  if (toolset.source !== "local") markInstalledDirUsed(toolset.dir);
  const roundConsole = createRoundConsole();
  const controller = new AbortController();
  const finished = () =>
    new ToolError(
      "TOOL_BROKEN",
      "the tool already returned; work it left running may not use the browser",
      { tool: ref },
    );
  const cancelled = () =>
    new ToolError(
      "TIMEOUT",
      `stopped after ${timeoutMs} ms; the tool may not use the Page any more`,
      { tool: ref },
    );
  const guard = abortGuard(controller.signal, cancelled);
  const context = {
    ...guard.guardHelpers(helperContextFactory()),
    page: guard.guardObject(page),
    task: guard.guardObject(task),
    /** Aborted when the tool times out; long loops can stop early. */
    signal: controller.signal,
    console: roundConsole,
    toolset: {
      id: manifest.id,
      version: manifest.version,
      tool,
      name: ref,
      source: toolset.source,
      dir: toolset.dir,
    },
    ToolError,
    fail(code: string, message: string, details?: unknown): never {
      throw new ToolError(code as never, message, { tool: ref, details });
    },
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: unknown;
  const liveness: ToolRun = {
    signal: controller.signal,
    cancelled: false,
    handles: new Map(),
    childCleanups: new Set(),
  };
  // A tool may call another through page.webmcp.callTool(); when the outer one
  // is cancelled, the inner one must stop too.
  const parent = toolRuns.getStore();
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
      // Track the timers and handles the tool creates, so a timed-out
      // tool cannot keep the round's process alive.
      // Native operations the tool queues are cancelled with it.
      trackToolRun(liveness, () =>
        runWithAbortSignal(controller.signal, () =>
          loadEntry(toolset, tool).then((run) => {
            // Loading may finish after the timeout was reported; never start then.
            // Synchronous loading (copying, hashing a local toolset) runs
            // before the timer can fire; never start the tool late.
            if (controller.signal.aborted || Date.now() >= deadline) {
              throw cancelled();
            }
            return run(input, context);
          }),
        ),
      ),
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new ToolError(
                "TIMEOUT",
                `did not finish within ${timeoutMs} ms; the page may still be changing`,
                { tool: ref },
              ),
            ),
          Math.max(0, deadline - Date.now()),
        );
      }),
    ]);
    // Validated inside the protected block: a malformed result gets the same
    // cancellation and held-input cleanup as a thrown error.
    const checked = declared.outputSchema
      ? validateJsonSchema(declared.outputSchema, result)
      : undefined;
    // A tool that blocked the event loop past its deadline (synchronous
    // work, or validating a huge result) settles before the timer could
    // fire: still report TIMEOUT.
    if (Date.now() >= deadline) {
      throw new ToolError(
        "TIMEOUT",
        `did not finish within ${timeoutMs} ms; the page may still be changing`,
        { tool: ref },
      );
    }
    if (declared.outputSchema && checked && checked.issues.length > 0) {
      throw new ToolError(
        "SITE_CHANGED",
        `the result no longer matches the declared ${schemaResultShape(declared.outputSchema)} shape (${formatSchemaIssues(checked.issues)})`,
        { tool: ref, details: { issues: checked.issues } },
      );
    }
    // A tool that returned is over: work it left behind (timers, nested
    // runs) must not act on the browser while the caller continues. Its
    // input is released now, before its timers are unref'd below and the
    // process may exit.
    controller.abort(finished());
    await releaseHeldInput(controller.signal);
    await runAmbientCleanups(controller.signal);
    await Promise.allSettled([...liveness.childCleanups]);
  } catch (error) {
    // After a timeout the tool's code may still be running; every further
    // Page or TaskSpace call it makes now fails instead of acting.
    controller.abort(cancelled());
    // Release keys and buttons the tool still holds before its timers stop
    // holding the process open; otherwise the process may exit mid-press.
    await releaseHeldInput(controller.signal);
    // Waiters it armed (file chooser, download) are disposed before the
    // caller's next wait and before the round may end.
    await runAmbientCleanups(controller.signal);
    // Nested runs cancelled with this one release their input too; settle
    // only once they have (each cleanup is bounded).
    await Promise.allSettled([...liveness.childCleanups]);
    throw attributeToolError(error, ref);
  } finally {
    finishChildCleanup();
    clearTimeout(timer);
    parent?.signal.removeEventListener("abort", onParentAbort);
    // Whatever the outcome, timers the tool left behind must not hold the
    // round's process open.
    releaseToolRun(liveness);
    endToolRun(liveness);
  }

  return result;
}

type EntryFunction = (input: unknown, context: unknown) => unknown;

const INPUT_RELEASE_TIMEOUT_MS = 3_000;

/**
 * Release every key, button and touch still held by a cancelled tool.
 * Each release goes through the native gate for the task space and tab it
 * was pressed in, so it reaches the right session even if another space is
 * selected now. An entry is forgotten only once its release was sent. The
 * SDK's keyboard and mouse controllers also forget their pressed state, so
 * the next action carries no released modifier. Never rejects.
 */
function releaseHeldInput(signal: AbortSignal): Promise<void> {
  // A nested tool's cleanup runs while its caller may be cancelled too.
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
    // Directly on the recorded session first: the tool's own operation may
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
// Process liveness of timed-out tools
//
// Tools run in the caller's process because they need its Page objects, so
// a timed-out tool cannot be terminated. Its timers, intervals and handles
// could still keep the short-lived round process alive forever (the SDK path
// flushes output when the event loop drains). Every handle a tool creates
// is tracked through its async context; on timeout those, and any it creates
// later, are unref'd. They keep working (an SDK timer may be shared with the
// Agent's own calls) but no longer hold the process open.

type ToolRun = {
  /** Aborted when the tool times out; nested callTool calls follow it. */
  signal: AbortSignal;
  cancelled: boolean;
  handles: Map<number, { unref?: () => unknown }>;
  /** Cleanup of nested runs cancelled with this one, awaited before it settles. */
  childCleanups: Set<Promise<void>>;
};

const toolRuns = toolRunContext as AsyncLocalStorage<ToolRun>;
const handleOwners = new Map<number, ToolRun>();
let livenessHook: AsyncHook | undefined;
let activeRuns = 0;
let releasedRuns = 0;

function trackToolRun<T>(run: ToolRun, fn: () => Promise<T>): Promise<T> {
  activeRuns += 1;
  if (!livenessHook) {
    livenessHook = createHook({
      init(asyncId, type, _trigger, resource) {
        if (type === "PROMISE") return;
        const current = toolRuns.getStore();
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
  return toolRuns.run(run, fn);
}

function releaseToolRun(run: ToolRun): void {
  if (run.cancelled) return;
  run.cancelled = true;
  releasedRuns += 1;
  for (const [asyncId, handle] of run.handles) {
    unrefHandle(handle);
    handleOwners.delete(asyncId);
  }
  run.handles.clear();
}

function endToolRun(run: ToolRun): void {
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
  "PageWebMcp",
  "TaskSpace",
  "UnmanagedPage",
  "PageMouse",
  "PageKeyboard",
  "FileChooser",
  "Download",
]);

/**
 * The few methods of guarded classes that return a value rather than a
 * promise. Every other method rejects once a tool is cancelled, so a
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
 * Guards for a timed-out tool. Once `signal` aborts, calling a guarded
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
      // A tool may never await a waiter that its cleanup rejects, such as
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
  toolset: ResolvedToolset,
  tool: string,
): Promise<EntryFunction> {
  const { manifest } = toolset;
  const ref = toolName(manifest.id, tool);
  const entry = entryFile(manifest.tools[tool].entry);
  const path = join(toolset.dir, entry);
  let href = pathToFileURL(path).href;
  if (toolset.source === "local") {
    // Local toolsets are edited in place; load a copy keyed by content so an
    // edit to any of their files takes effect.
    try {
      href = pathToFileURL(join(snapshotLocalToolset(toolset.dir), entry)).href;
    } catch (error) {
      throw new ToolError(
        "TOOL_BROKEN",
        `could not read ${toolset.dir}: ${(error as Error)?.message || String(error)}`,
        { tool: ref, cause: error },
      );
    }
  }
  let module: Record<string, unknown>;
  try {
    module = await import(href);
  } catch (error) {
    throw new ToolError(
      "TOOL_BROKEN",
      `could not load ${path}: ${(error as Error)?.message || String(error)}`,
      { tool: ref, cause: error },
    );
  }
  const run = module.default ?? module.run;
  if (typeof run !== "function") {
    throw new ToolError(
      "TOOL_BROKEN",
      `${path} must export a default async function (input, context)`,
      { tool: ref },
    );
  }
  return run as EntryFunction;
}

function toolList(manifest: ToolsetManifest): string {
  return Object.entries(manifest.tools)
    .map(
      ([name, tool]) =>
        `${toolName(manifest.id, name)} ${schemaCallShape(tool.inputSchema)}`,
    )
    .join(", ");
}

function describeArgs(
  schema: ToolsetManifest["tools"][string]["inputSchema"],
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
