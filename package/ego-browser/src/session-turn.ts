import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";

// Timers and promise continuations keep the turn that scheduled them. A saved
// helper, in contrast, runs in the turn that calls it.
export type SessionTurn = AbortController & {
  mcpRequestId?: string;
  deadline?: { at: number; timer: ReturnType<typeof setTimeout> };
  observedTasks?: Map<number, "listed" | "used" | "finished">;
};
export const sessionTurn = new AsyncLocalStorage<SessionTurn>();

/** The native gate reports the task space the current operation runs in. */
export let gateSpaceProvider: () => number | undefined = () => undefined;
export function setGateSpaceProvider(provider: () => number | undefined) {
  gateSpaceProvider = provider;
}

export function isMcpTurn(): boolean {
  return sessionTurn.getStore()?.mcpRequestId !== undefined;
}

// Workspaces this persistent MCP session itself finished with kept agent Pages
// (createdBy !== "user" and closedSpace === false). Distinct from user-created
// workspaces and workspaces stopped by the user, which share ownership === "user".
const mcpFinishedWithKeptSpaces = new Set<number>();

export function recordMcpFinishedWithKept(spaceId: number): void {
  const turn = sessionTurn.getStore();
  if (!turn?.mcpRequestId || turn.signal.aborted) return;
  mcpFinishedWithKeptSpaces.add(spaceId);
}

export function clearMcpFinishedWithKept(spaceId: number): void {
  mcpFinishedWithKeptSpaces.delete(spaceId);
}

export function isMcpFinishedWithKept(spaceId: number): boolean {
  return mcpFinishedWithKeptSpaces.has(spaceId);
}

export function pruneMcpFinishedWithKept(
  spaces: { id: number; ownership?: string; createdBy?: string }[],
): void {
  if (mcpFinishedWithKeptSpaces.size === 0) return;
  if (!spaces.every((space) => Number.isSafeInteger(space?.id))) return;
  const byId = new Map(spaces.map((space) => [space.id, space]));
  for (const id of mcpFinishedWithKeptSpaces) {
    const space = byId.get(id);
    if (!space || space.ownership !== "user" || space.createdBy === "user") {
      mcpFinishedWithKeptSpaces.delete(id);
    }
  }
}

// Native deadlines destroy the runtime. Once the host passes request IDs
// and can interrupt one turn and report its outcome, drop the private header
// and SDK timer. Keep the turn signal for control checks and late callbacks.
export function installMcpRequestAdapter(): () => SessionTurn {
  const host = globalThis as {
    __egoEvaluateProgram?: (file: string, source: string) => unknown;
    EGO_DEVICE_DIR?: string;
  };
  const evaluate = host.__egoEvaluateProgram;
  let request: RegExpExecArray | undefined;
  if (evaluate) {
    // The native session installs one reporter for both errors just before
    // script-start. Until it attributes errors to the originating script,
    // keep detached failures out of its next result. Leave other listeners alone.
    const existing = new Set(process.rawListeners("unhandledRejection"));
    process.once("ego:script-start", () => {
      if (!request) return;
      const report = process
        .listeners("unhandledRejection")
        .find(
          (fn) =>
            !existing.has(fn) &&
            process.rawListeners("uncaughtException").includes(fn),
        );
      if (!report) return;
      const forward: typeof report = (...args) => {
        const turn = sessionTurn.getStore();
        if (!turn?.mcpRequestId || !turn.signal.aborted) report(...args);
      };
      for (const event of ["unhandledRejection", "uncaughtException"]) {
        process.off(event, report).on(event, forward);
      }
    });
    host.__egoEvaluateProgram = (file, source) => {
      ensureWritableSessionGlobals(host);
      const header =
        /^#!ego-js-repl-v1 ([0-9a-f]{32})(?: (\d{1,6}))?(?: (\{[^\n]*\}))?\n/.exec(
          source,
        );
      if (!header) return evaluate(file, source);
      request = header;
      try {
        if (header[3]) {
          try {
            const meta = JSON.parse(header[3]) as { deviceDir?: unknown };
            if (
              typeof meta?.deviceDir === "string" &&
              meta.deviceDir.length > 0
            ) {
              host.EGO_DEVICE_DIR = meta.deviceDir;
            }
          } catch {
            // Ignore malformed optional metadata rather than aborting evaluation.
          }
        }
        return evaluate(file, source.slice(header[0].length));
      } finally {
        request = undefined;
      }
    };
  }
  // The host emits script-start synchronously, after any queueing.
  return () => {
    const turn: SessionTurn = new AbortController();
    if (request) turn.mcpRequestId = request[1];
    if (request?.[2]) {
      const ms = Number(request[2]);
      turn.deadline = {
        at: performance.now() + ms,
        timer: setTimeout(expireTurn, ms, turn),
      };
    }
    return turn;
  };
}

const writableSessionGlobals = new WeakSet<object>();

// Node 20+ defines globals such as `crypto` and `navigator` as configurable
// getter-only accessors. In sloppy-mode vm.runInThisContext(), top-level
// `var crypto = require("crypto")` silently no-ops against a getter-only
// global. Adding a setter keeps the original getter lazy until first write.
function ensureWritableSessionGlobals(target: object): void {
  if (writableSessionGlobals.has(target)) return;
  writableSessionGlobals.add(target);
  for (const key of Reflect.ownKeys(target)) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (
      !descriptor?.configurable ||
      typeof descriptor.get !== "function" ||
      descriptor.set !== undefined
    ) {
      continue;
    }
    const originalGet = descriptor.get;
    let hasOverride = false;
    let overrideValue: unknown;
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() {
        return hasOverride ? overrideValue : originalGet.call(target);
      },
      set(value: unknown) {
        hasOverride = true;
        overrideValue = value;
      },
    });
  }
}

function expireTurn(turn: SessionTurn) {
  if (!turn.deadline || turn.signal.aborted) return;
  turn.abort(
    Object.assign(new Error("The script timed out."), {
      error_code: "EGO_TURN_TIMEOUT",
    }),
  );
}

class RoundEnded extends Error {}

export function closeTurn(turn: SessionTurn): void {
  if (turn.mcpRequestId && !turn.signal.aborted)
    turn.abort(new RoundEnded("This round has ended."));
}

export function scriptSettled(turn: SessionTurn): SessionTurn {
  if (turn.deadline) {
    // Synchronous JS can outlast its budget without yielding to the timer.
    clearTimeout(turn.deadline.timer);
    if (performance.now() >= turn.deadline.at) expireTurn(turn);
    turn.deadline = undefined;
  }
  if (!turn.mcpRequestId || turn.signal.aborted) return turn;
  // Only SDK finalizers may still access the browser. Detached script
  // branches keep their original signal, including after a Promise.all failure.
  closeTurn(turn);
  return Object.assign(new AbortController(), {
    mcpRequestId: turn.mcpRequestId,
    observedTasks: turn.observedTasks,
  });
}

// Only for restoring SDK-owned settings while a timed-out script unwinds.
// A takeover, an ended task or a late callback never gets this exception.
export function restoreAfterTimeout<T>(restore: () => T): T {
  const turn = sessionTurn.getStore();
  return turn?.deadline && turn.signal.reason?.error_code === "EGO_TURN_TIMEOUT"
    ? sessionTurn.exit(restore)
    : restore();
}

// The last download waiter can unwind after script-end. Only its SDK
// cleanup may restore the shared setting, never an interrupted user task.
export function restoreDownloadSettings<T>(restore: () => T): T {
  return sessionTurn.getStore()?.signal.reason instanceof RoundEnded
    ? sessionTurn.exit(restore)
    : restoreAfterTimeout(restore);
}

const TASK_ENDED_MESSAGE =
  "This task has ended. Do not retry, reclaim the workspace, or create another workspace to continue. Starting a new task requires fresh, explicit user authorization.";

// A user-owned window alone says nothing about a previous task. Only a
// known task can end, and our own finish() is a normal completion.
export function stopIfTaskEnded(
  spaceId: number | undefined,
  turn = sessionTurn.getStore(),
): Error | undefined {
  if (spaceId === undefined || !turn?.mcpRequestId) return;
  const task = turn.observedTasks?.get(spaceId);
  if (!task || task === "finished") return;
  clearMcpFinishedWithKept(spaceId);
  turn.abort(
    Object.assign(new Error(TASK_ENDED_MESSAGE), {
      error_code: "EGO_TASK_SPACE_INACTIVE",
      spaceId,
    }),
  );
  return turn.signal.reason;
}

export function stopTurn(
  spaceId?: number,
  turn = sessionTurn.getStore(),
): void {
  if (!turn || turn.signal.aborted) return;
  const reason = Object.assign(
    new Error("Turn stopped. The user controls a task space."),
    {
      error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
    },
  );
  // A script can catch the same error that identifies the interrupted workspace.
  turn.abort(
    turn.mcpRequestId
      ? Object.freeze(Object.assign(reason, { spaceId }))
      : reason,
  );
}

export function checkTurn(): void {
  const turn = sessionTurn.getStore();
  if (turn?.deadline && performance.now() >= turn.deadline.at) expireTurn(turn);
  turn?.signal.throwIfAborted();
}
