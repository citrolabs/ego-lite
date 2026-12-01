#!/usr/bin/env node
import { pathToFileURL } from "node:url";

import * as helpers from "./helpers.js";
import {
  clearPreferredTarget,
  disposeBrowserRuntime,
  invalidateSession,
  setPreferredTarget,
  traceCdp,
} from "./browser-runtime.js";
import { formatCliLogValue } from "./format.js";
import {
  bufferOutput,
  createRoundConsole,
  finalizeRoundStatus,
  flushRound,
  installLifecycleFlush,
  resetSink,
} from "./output-sink.js";
import { runMain } from "./run.js";
import { installStaleEgoBrowserGuard } from "./skill-migration.js";
import { emitUpdateNotice } from "./update-notice.js";
import { installPageContextGuard } from "./page-context-guard.js";
import {
  beginProgram,
  endProgram,
  releaseProgramInterceptions,
} from "./page-model.js";
import { disposeDownloadArtifacts } from "./driver/downloads.js";

const HOST_PROGRAM_LISTENERS = Symbol.for("ego-browser.hostProgramListeners");

/**
 * A host that keeps this context alive across programs (Ego Lite 0.6.3.5+
 * runs `ego-browser nodejs --session` scripts this way) announces each one on
 * `process`: `ego:script-start` before a program runs and `ego:script-end`
 * after it settled, whose listeners it awaits (2 s cap) before taking the
 * program's output. A direct run emits neither and keeps the beforeExit path.
 */
/**
 * End a program for a host that keeps the context alive: release the program
 * scope, then re-read the task spaces the program used so the status line the
 * flush prints is current (run.ts does the same for a one-shot script).
 */
/**
 * Begin a program for a host that keeps the context alive. Output written
 * since the previous program ended (a timer it left running) belongs to no
 * program and is dropped, as the lifecycle listeners do.
 */
function beginHostProgram(): void {
  hostProgramGeneration += 1;
  resetSink();
  beginProgram();
}

// Advanced by every program a hook-driven host begins. The host stops
// waiting for the end hook after two seconds, so the hook may still be
// running when the next program starts and must then leave it alone.
let hostProgramGeneration = 0;

async function endHostProgram(): Promise<void> {
  const ended = hostProgramGeneration;
  await endProgram();
  if (ended !== hostProgramGeneration) return;
  await finalizeRoundStatus();
}

const ACTIVE_RELEASE = Symbol.for("ego-browser.releaseProgramInterceptions");

/** Release the interceptions of the SDK copy the scripts are using. */
function releaseActiveProgramInterceptions(): Promise<void> | null {
  const release = (globalThis as unknown as Record<symbol, unknown>)[
    ACTIVE_RELEASE
  ] as (() => Promise<void> | null) | undefined;
  return (release ?? releaseProgramInterceptions)();
}

const HOST_END_BUDGET_MS = 1_500;

type HostProgramHooks = {
  start(): void;
  end(thrown: boolean): Promise<void>;
};

function installHostProgramListeners(): void {
  const host = process as unknown as Record<
    symbol,
    HostProgramHooks | undefined
  >;
  const installed = host[HOST_PROGRAM_LISTENERS] !== undefined;
  // The listeners are process-wide, but each SDK copy has its own output sink
  // and program scope. They delegate to the copy installed last, which is the
  // one whose helpers and console the scripts use (a `--sdk-path` copy loads
  // after the bundled one).
  // The host stops waiting for an end hook after two seconds and may start
  // the next program while the hook is still running. A hook that resumes
  // then must not print into, or reset, the newer program's output.
  let generation = 0;
  host[HOST_PROGRAM_LISTENERS] = {
    start() {
      generation += 1;
      // Output written between programs (a timer the last one left) belongs
      // to no program; the host drops its own capture of it the same way.
      resetSink();
      beginProgram();
    },
    async end(thrown) {
      const ended = generation;
      // The host waits two seconds for this hook. Teardown and the status
      // refresh share a shorter budget, so the program's output is flushed
      // while the host is still listening even when a command to a Page that
      // no longer answers is waiting out its timeout; the teardown itself
      // keeps running.
      const cleanup = (async () => {
        await endProgram();
        if (ended === generation) await finalizeRoundStatus();
      })().catch(() => {});
      let budget: NodeJS.Timeout | undefined;
      await Promise.race([
        cleanup,
        new Promise<void>((resolve) => {
          budget = setTimeout(resolve, HOST_END_BUDGET_MS);
        }),
      ]);
      clearTimeout(budget);
      if (ended !== generation) return;
      flushRound(process.stdout, thrown);
    },
  };
  if (installed) return;
  process.on("ego:script-start", () => host[HOST_PROGRAM_LISTENERS]?.start());
  process.on("ego:script-end", (event?: { thrown?: boolean }) =>
    host[HOST_PROGRAM_LISTENERS]?.end(Boolean(event?.thrown)),
  );
}

type HelperFunction = (...args: unknown[]) => unknown;
type EgoRuntime = Record<string, unknown> & {
  helpers?: Record<string, HelperFunction>;
  learnings?: Record<string, unknown>;
  getBrowserVersion?: () => unknown | Promise<unknown>;
  onCDPMessage?: (payload: string) => void;
  onSendCDPMessageError?: (message: unknown, errorCode?: string) => void;
};
type InstallTarget = Record<string, unknown> & {
  ego?: EgoRuntime;
};
type InstallEgoSdkOptions = {
  context?: Record<string, unknown>;
  ready?: unknown;
  cliLog?: HelperFunction;
};

export * from "./helpers.js";
export { runMain } from "./run.js";

/** Release native callbacks before the host discards an embedded Node context. */
export async function disposeEgoSdk(target: InstallTarget = globalThis) {
  // While the CDP sessions still work: release what the current program
  // armed in live pages (file chooser interception, the file-input probe).
  // Bounded, because a Page that no longer answers must not hold disposal.
  let budget: NodeJS.Timeout | undefined;
  await Promise.race([
    endProgram().catch(() => {}),
    new Promise<void>((resolve) => {
      budget = setTimeout(resolve, HOST_END_BUDGET_MS);
      budget.unref?.();
    }),
  ]);
  clearTimeout(budget);
  disposeDownloadArtifacts();
  disposeBrowserRuntime(target.ego);
}

const SYNC_HELPERS = new Set(["help"]);
// Marks an ego runtime whose mutating methods have already been wrapped, so a
// second installEgoSdk call cannot double-wrap createTab / task-space methods.
const EGO_WRAPPED = Symbol.for("egoBrowser.sdkWrapped");

export function installEgoSdk(
  target: InstallTarget = globalThis,
  options: InstallEgoSdkOptions = {},
) {
  if (!target || typeof target !== "object") {
    return target;
  }
  if (target === globalThis) installPageContextGuard(target);
  const usingDefaultCliLog = !options.cliLog;
  const cliLogFn = options.cliLog || createCliLog();
  const context =
    options.context ||
    helpers.helperContext({}, { printHelp: (text) => cliLogFn(text) });
  const readySignal = Promise.resolve(options.ready);
  // The host may reject readiness before a helper is called. Mark the promise
  // as observed while preserving the same rejection for every helper await.
  void readySignal.catch(() => {});
  const installed: Record<string, HelperFunction> = {};
  for (const [name, value] of Object.entries(context)) {
    if (typeof value !== "function") {
      continue;
    }
    const exposed = SYNC_HELPERS.has(name)
      ? value
      : async (...args: unknown[]) => {
          await readySignal;
          return value(...args);
        };
    Object.defineProperty(target, name, {
      value: exposed,
      writable: true,
      configurable: true,
      enumerable: false,
    });
    installed[name] = exposed as HelperFunction;
  }
  // Non-function values are intentionally absent from the normal helper loop.
  // Install the 1.3 migration guard explicitly so embedded SDK execution and
  // the direct CLI produce the same actionable error.
  installStaleEgoBrowserGuard(target);
  // Diagnostics for measuring the CDP cost of actions; not part of the API.
  Object.defineProperty(target, "__egoBrowserTraceCdp", {
    value: traceCdp,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  // Program boundaries. The SDK path runs one script per process, so the
  // program starts here; a host that keeps the context alive (the ego-run
  // daemon) calls these around every program it runs.
  for (const [name, value] of [
    ["__egoBeginProgram", beginHostProgram],
    ["__egoEndProgram", endHostProgram],
  ] as const) {
    Object.defineProperty(target, name, {
      value,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  beginProgram();
  Object.defineProperty(target, "cliLog", {
    value: cliLogFn,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  installed.cliLog = cliLogFn;
  Object.defineProperty(target, "console", {
    value: createRoundConsole(
      usingDefaultCliLog
        ? undefined
        : (line) => cliLogFn(line.endsWith("\n") ? line.slice(0, -1) : line),
    ),
    writable: true,
    configurable: true,
    enumerable: false,
  });
  if (usingDefaultCliLog) {
    // SDK path: the host runs each heredoc in a fresh short-lived process and never
    // calls execute(), so reset the per-run sink and flush it on process teardown.
    resetSink();
    installLifecycleFlush(process.stdout);
    // Best effort: the connection drop at exit releases interceptions anyway.
    process.once("beforeExit", () => void endProgram().catch(() => {}));
    installHostProgramListeners();
    // A persistent context (the ego-run daemon's REPL session) drains the sink
    // after each program instead of waiting for process teardown.
    Object.defineProperty(target, "__egoBrowserFlushRound", {
      value: flushRound,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  if (target.ego && typeof target.ego === "object") {
    void emitUpdateNotice(target.ego, (line) => {
      if (usingDefaultCliLog) bufferOutput(`${line}\n`);
      else cliLogFn(line);
    });
    target.ego.helpers = installed;
    target.ego.learnings = {};
    // The wrappers below are installed once per `ego` object, by whichever
    // SDK copy loads first; the program scope they must clean up belongs to
    // the copy loaded last.
    (globalThis as unknown as Record<symbol, unknown>)[ACTIVE_RELEASE] =
      releaseProgramInterceptions;
    if (!(target.ego as Record<symbol, unknown>)[EGO_WRAPPED]) {
      const taskSelection: { spaceId?: unknown } = {};
      wrapCreateTab(target.ego);
      wrapUseTaskSpace(target.ego, taskSelection);
      wrapInvalidating(
        target.ego,
        ["closeTaskSpace", "createTaskSpace", "claimTaskSpace"],
        () => {
          taskSelection.spaceId = undefined;
        },
      );
      Object.defineProperty(target.ego, EGO_WRAPPED, {
        value: true,
        enumerable: false,
      });
    }
    exposeEgoMethods(target, target.ego);
  }
  return target;
}

if (isDirectCli()) {
  try {
    process.exitCode = await runMain();
  } catch (error) {
    console.error(error?.stack || error?.message || String(error));
    process.exitCode = 1;
  } finally {
    disposeDownloadArtifacts();
  }
} else {
  installEgoSdk();
  // The host runs each heredoc in a short-lived process and does not have to
  // call disposeEgoSdk(), so process exit is the only reliable end of the SDK
  // round. Cleanup is synchronous and idempotent, which `exit` requires.
  process.once("exit", disposeDownloadArtifacts);
}

function createCliLog() {
  return (...args: unknown[]) => {
    // Buffer instead of writing through: a hard stop later in the run must be able to
    // discard everything logged so far. The buffer is flushed on process teardown.
    bufferOutput(`${args.map(formatCliLogValue).join(" ")}\n`);
  };
}

function isDirectCli() {
  return (
    process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
  );
}

function wrapInvalidating(
  ego: EgoRuntime,
  methodNames: string[],
  resetSelection: () => void = () => {},
) {
  for (const name of methodNames) {
    const original = ego[name];
    if (typeof original !== "function") continue;
    const after = () => {
      resetSelection();
      invalidateSession();
      clearPreferredTarget();
    };
    ego[name] = function (...args: unknown[]) {
      // As in wrapUseTaskSpace: the sessions are about to be forgotten, so
      // the program's file chooser guards are released while reachable.
      const releasing = releaseActiveProgramInterceptions();
      if (releasing) {
        return releasing
          .then(() => original.apply(this, args))
          .then((value) => {
            after();
            return value;
          });
      }
      const result = original.apply(this, args);
      if (result && typeof result.then === "function") {
        return result.then((value) => {
          after();
          return value;
        });
      }
      after();
      return result;
    };
  }
}

function wrapUseTaskSpace(ego: EgoRuntime, selection: { spaceId?: unknown }) {
  // File chooser waits and other event subscriptions span multiple Page calls.
  // Re-selecting the same space must preserve their CDP session; changing the
  // space still invalidates every session because native routing is global.
  const original = ego.useTaskSpace;
  if (typeof original !== "function") return;
  const after = (spaceId: unknown, value: unknown) => {
    if (value && typeof value === "object" && Object.hasOwn(value, "error")) {
      return value;
    }
    if (selection.spaceId !== spaceId) {
      invalidateSession();
      clearPreferredTarget();
      selection.spaceId = spaceId;
    }
    return value;
  };
  ego.useTaskSpace = function (...args: unknown[]) {
    // The program's file chooser guards live on sessions the switch is about
    // to forget; release them first, while they can still be disabled.
    const releasing =
      selection.spaceId !== args[0]
        ? releaseActiveProgramInterceptions()
        : null;
    if (releasing) {
      return releasing
        .then(() => original.apply(this, args))
        .then((value) => after(args[0], value));
    }
    const result = original.apply(this, args);
    if (result && typeof result.then === "function") {
      return result.then((value) => after(args[0], value));
    }
    return after(args[0], result);
  };
}

function wrapCreateTab(ego: EgoRuntime) {
  const original = ego.createTab;
  if (typeof original !== "function") return;
  ego.createTab = function (...args: unknown[]) {
    const result = original.apply(this, args);
    if (result && typeof result.then === "function") {
      return result.then((value) => {
        const id = value?.targetId || value?.result?.targetId;
        if (id) setPreferredTarget(id);
        return value;
      });
    }
    return result;
  };
}

function exposeEgoMethods(target: InstallTarget, ego: EgoRuntime) {
  const skip = new Set([
    "helpers",
    "learnings",
    "useTaskSpace",
    "createTaskSpace",
    "claimTaskSpace",
    "closeTaskSpace",
  ]);
  for (const key of Object.keys(ego)) {
    if (skip.has(key)) continue;
    if (key in target) continue;
    const value = ego[key];
    if (typeof value !== "function") continue;
    const bound = value.bind(ego);
    Object.defineProperty(target, key, {
      value: bound,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
}
