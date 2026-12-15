import { AsyncLocalStorage } from "node:async_hooks";
import { writeSync } from "node:fs";

import { formatCliLogValue } from "./format.js";
import {
  consumeUnhandledPageNotices,
  resetPageNotices,
  type UnhandledPageNotice,
} from "./page-discovery.js";
import {
  formatRoundStatus,
  refreshRoundStatus,
  resetRoundStatus,
  roundStatusNeedsRefresh,
} from "./round-status.js";

/**
 * Round output stays buffered until completion because bytes written before a hard
 * stop cannot be recalled. A hard stop discards business output and Page notices,
 * then emits its owned guidance once. A round is one script or one host REPL cell.
 */

type WritableLike = { write(chunk: string): unknown; fd?: number };
type LifecycleLike = {
  on(event: "beforeExit" | "exit", listener: () => void): unknown;
};

export type RoundConsole = Pick<Console, "log" | "info" | "warn" | "error">;

let buffer: string[] = [];
let hardStopMessage: string | null = null;
let flushed = false;
let lifecycleHooked = false;
let finalizing = false;
let hardStopsSuppressed = 0;

// undefined for one-shot scripts, null between REPL cells. A callback created
// by an earlier cell may run while the next cell is still evaluating.
let activeCell: symbol | null | undefined;
const cellContext = new AsyncLocalStorage<symbol>();
const wrappedEvaluators = new WeakSet<Function>();

function outsideReplCell(): boolean {
  if (activeCell === undefined) return false;
  const origin = cellContext.getStore();
  return activeCell === null || (origin !== undefined && origin !== activeCell);
}

export function installReplOutput(target: Record<string, unknown>): boolean {
  const evaluate = target.__egoEvaluateReplScript;
  const complete = target.__egoCompleteReplEvaluation;
  if (typeof evaluate !== "function" || typeof complete !== "function")
    return false;
  if (wrappedEvaluators.has(evaluate)) return true;

  // Some hosts expose configurable but read-only globals. Check both before
  // replacing either so a locked hook cannot leave a half-installed wrapper.
  for (const key of [
    "__egoEvaluateReplScript",
    "__egoCompleteReplEvaluation",
  ]) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (descriptor && !descriptor.configurable && !descriptor.writable)
      return false;
  }
  activeCell = null;
  function finish(cell: symbol, thrown: boolean) {
    if (cell !== activeCell) return;
    activeCell = null;
    // The host collects stdout synchronously in complete(). Leave its capture
    // intact, including any late output from a previous cell.
    flushSink(process.stdout, thrown);
  }

  const wrapped = function (this: unknown, ...args: unknown[]) {
    resetSink();
    const cell = Symbol();
    activeCell = cell;
    try {
      const result = cellContext.run(cell, () =>
        Reflect.apply(evaluate, this, args),
      );
      if (result && typeof result.then === "function") {
        return Promise.resolve(result).catch((error) => {
          finish(cell, true);
          throw error;
        });
      }
      return result;
    } catch (error) {
      finish(cell, true);
      throw error;
    }
  };
  const wrappedComplete = function (this: unknown, ...args: unknown[]) {
    if (activeCell) finish(activeCell, false);
    return Reflect.apply(complete, this, args);
  };
  Object.defineProperties(target, {
    __egoEvaluateReplScript: { value: wrapped },
    __egoCompleteReplEvaluation: { value: wrappedComplete },
  });
  wrappedEvaluators.add(wrapped);
  return true;
}

/** Buffer one already-formatted cliLog chunk (the trailing newline is included). */
export function bufferOutput(chunk: string): void {
  if (outsideReplCell()) {
    process.stdout.write(chunk);
    return;
  }
  buffer.push(chunk);
}

/** Create the console object injected into one agent round. */
export function createRoundConsole(
  writeLine: (line: string) => void = bufferOutput,
): RoundConsole {
  const append = (prefix: string, args: unknown[]) => {
    const body = args.map(formatCliLogValue).join(" ");
    writeLine(`${prefix}${body}\n`);
  };
  return Object.freeze({
    log: (...args: unknown[]) => append("", args),
    info: (...args: unknown[]) => append("", args),
    warn: (...args: unknown[]) => append("[warn] ", args),
    error: (...args: unknown[]) => append("[error] ", args),
  });
}

/**
 * Record the owned message of the first hard-stop error seen this run. Later hard stops
 * — the same error re-reported on each loop iteration — are ignored so the agent sees
 * the guidance exactly once.
 */
export function markHardStop(message: string): void {
  if (hardStopsSuppressed > 0 || outsideReplCell()) return;
  if (hardStopMessage === null) {
    hardStopMessage = message;
  }
}

/**
 * Emit the run's output exactly once.
 *
 * `thrown` separates a completed script from one ending on an uncaught error. On a clean
 * finish we are the only writer, so a hard stop must print its message here. On an
 * uncaught error the propagating Error already surfaces the message (the host prints it),
 * so we stay silent and only drop the buffer. Non-hard-stop output is flushed either way,
 * so an ordinary failure still shows what the script logged before it threw.
 */
export function flushSink(stream: WritableLike, thrown: boolean): void {
  if (flushed) return;
  flushed = true;
  const pageNotices = consumeUnhandledPageNotices();
  if (hardStopMessage !== null) {
    // Drop every buffered line — business logs, success rows, and the repeated error
    // echoes — so the owned guidance is all that remains.
    if (!thrown) {
      stream.write(
        hardStopMessage.endsWith("\n")
          ? hardStopMessage
          : `${hardStopMessage}\n`,
      );
    }
  } else {
    for (const chunk of buffer) stream.write(chunk);
    const status = formatRoundStatus(pageNotices);
    if (status.remainingNotices.length > 0) {
      stream.write(formatPageNotices(status.remainingNotices));
    }
    if (status.line) stream.write(status.line);
  }
  buffer = [];
}

/**
 * Re-read the task spaces this round operated before the status line is
 * printed. The script has already settled, so a space the user took back in
 * the meantime must not turn its output into a hard stop: errors from this
 * read only mark that space `unknown`. Never rejects.
 */
export async function finalizeRoundStatus(): Promise<void> {
  if (hardStopMessage !== null) return;
  hardStopsSuppressed += 1;
  try {
    await refreshRoundStatus();
  } finally {
    hardStopsSuppressed -= 1;
  }
}

/** Clear sink state. Each REPL cell starts with a fresh sink. */
export function resetSink(): void {
  buffer = [];
  hardStopMessage = null;
  flushed = false;
  finalizing = false;
  resetPageNotices();
  resetRoundStatus();
}

function formatPageNotices(notices: UnhandledPageNotice[]): string {
  const lines = notices.map((notice) => {
    const source = notice.openerLabel ? ` from ${notice.openerLabel}` : "";
    const url = oneLine(notice.url || "about:blank");
    return `Unhandled page ${notice.label}${source}: ${url}`;
  });
  return `[ego-browser:pages]\n${lines.join("\n")}\n`;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Flush on process teardown for the SDK path, where the host runs each heredoc directly
 * and never calls the CLI `execute()` wrapper, so lifecycle events are our only hook.
 *
 * A clean finish drains the event loop and reaches `beforeExit`; an uncaught async
 * rejection skips `beforeExit` but still reaches `exit` (`thrown: true`, so a hard stop
 * stays silent and lets the propagating Error surface the message). The stream still
 * accepts writes in both events, so the same `stream` serves both. Registered once.
 */
export function installLifecycleFlush(
  stream: WritableLike,
  lifecycle: LifecycleLike = process,
): void {
  if (lifecycleHooked) return;
  lifecycleHooked = true;
  const writer = Number.isInteger(stream.fd)
    ? {
        write(chunk: string) {
          // `exit` cannot wait for a piped Writable to drain. A synchronous fd
          // write preserves the final buffered lines on both lifecycle paths.
          writeSync(stream.fd!, chunk);
        },
      }
    : stream;
  lifecycle.on("beforeExit", () => {
    if (flushed || finalizing) return;
    if (hardStopMessage !== null || !roundStatusNeedsRefresh()) {
      flushSink(writer, false);
      return;
    }
    // `beforeExit` may schedule more work: the refresh keeps the loop alive,
    // and the flush runs once it settles. An `exit` in the meantime still
    // flushes with the last cached status.
    finalizing = true;
    void finalizeRoundStatus().then(() => flushSink(writer, false));
  });
  lifecycle.on("exit", () => flushSink(writer, true));
}
