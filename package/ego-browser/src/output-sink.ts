import { writeSync } from "node:fs";

import {
  isCurrentRound,
  isMcpMode,
  isStaleRound,
  mcpUserInControl,
} from "./mcp-context.js";
import { ambientAbortSignal } from "./plugin-hooks.js";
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
 * then emits its owned guidance once. The embedded MCP runtime also resets
 * these buffers at each native script-start event.
 *
 * The round has two streams. `console.log`, `console.info`, `cliLog`, plugin
 * hints and the status line are the round's result and go to stdout.
 * `console.warn`, `console.error` and the hard-stop guidance go to stderr,
 * where the host also reports the error that ended a script, so a caller that
 * reads only stdout gets the result without the diagnostics.
 */

type WritableLike = { write(chunk: string): unknown; fd?: number };
type LifecycleLike = {
  on(event: "beforeExit" | "exit", listener: () => void): unknown;
};

export type RoundConsole = Pick<Console, "log" | "info" | "warn" | "error">;

type BufferedChunk = { chunk: string; error: boolean };

let buffer: BufferedChunk[] = [];
let beforeHandoff: { stdout: string; stderr: string } | undefined;
let hardStopCode: string | undefined;
let hardStopReason: string | undefined;
let hardStopMessage: string | null = null;
let flushed = false;
let lifecycleHooked = false;
let finalizing = false;
let hardStopsSuppressed = 0;
let finalizers: RoundFinalizer[] = [];
let finalizersRun: Promise<void> | null = null;
let preface: string[] = [];
let downloadWarning = false;
let cliCapture: { clear(): void } | undefined;

/** Only the single-script CLI retains the preload's fatal error handlers. */
export function setCliCapture(capture?: { clear(): void }): void {
  cliCapture = capture;
}

/** A fixed safety warning survives a hard stop. Never include script data. */
export function warnDownloadRestore(): void {
  downloadWarning = true;
}

/**
 * Async work that runs once after the script settled and before output is
 * flushed, such as site plugin hints. It may return text, which is written
 * before the round's own output: hosts that cut long tool output keep its
 * start, so a hint after a large snapshot would never reach the Agent. A hard
 * stop or a thrown script skips it.
 */
export type RoundFinalizer = () => Promise<RoundFinalizerResult | undefined>;

/**
 * Text to put before the round's output, and an optional `commit` that runs only once the sink has
 * accepted the text (a finalizer past its deadline is dropped and never
 * committed), for example to record a hint as shown.
 */
export type RoundFinalizerResult = { text: string; commit?: () => void };
const FINALIZER_TIMEOUT_MS = 5_000;

// Direct process.stdout/stderr writes bypass the SDK console buffer. The
// embedded runtime already captures them per program, including its marker.
export function pauseMcpStreams(): void {
  beforeHandoff ??= globalThis.__egoNodeOutputCapture?.take?.();
}

export function resumeMcpStreams(): void {
  if (!beforeHandoff) return;
  const { stdout, stderr } = beforeHandoff;
  beforeHandoff = undefined;
  globalThis.__egoNodeOutputCapture.clear();
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
}

export function discardMcpStreams(marker: string): void {
  beforeHandoff = undefined;
  const capture = globalThis.__egoNodeOutputCapture;
  if (capture?.clear) {
    capture.clear();
    process.stdout.write(marker);
  }
}

function acceptingOutput(): boolean {
  return (
    isCurrentRound() &&
    (!isMcpMode() || (!mcpUserInControl() && !ambientAbortSignal()?.aborted))
  );
}

/** Buffer one already-formatted cliLog chunk (the trailing newline is included). */
export function bufferOutput(chunk: string): void {
  if (!acceptingOutput()) return;
  buffer.push({ chunk, error: false });
}

/** Buffer one chunk for stderr; it keeps its place among the stdout chunks. */
export function bufferErrorOutput(chunk: string): void {
  if (!acceptingOutput()) return;
  buffer.push({ chunk, error: true });
}

/**
 * Create the console object injected into one agent round. `log` and `info`
 * go to stdout, `warn` and `error` to stderr. A host that passes its own
 * `writeLine` has one output channel, so it receives all four.
 */
export function createRoundConsole(
  writeLine?: (line: string) => void,
): RoundConsole {
  const out = writeLine ?? bufferOutput;
  const err = writeLine ?? bufferErrorOutput;
  const line = (prefix: string, args: unknown[]) =>
    `${prefix}${args.map(formatCliLogValue).join(" ")}\n`;
  return Object.freeze({
    log: (...args: unknown[]) => out(line("", args)),
    info: (...args: unknown[]) => out(line("", args)),
    warn: (...args: unknown[]) => err(line("[warn] ", args)),
    error: (...args: unknown[]) => err(line("[error] ", args)),
  });
}

/** The original stop remains binding even if the script caught the exception. */
export function hardStop() {
  return hardStopMessage === null
    ? undefined
    : { code: hardStopCode, message: hardStopMessage, reason: hardStopReason };
}

/** Preserve the first hard stop so later cleanup errors do not override it. */
export function markHardStop(
  message: string,
  code?: string,
  reason?: string,
): void {
  if (hardStopsSuppressed > 0 || isStaleRound()) return;
  if (hardStopMessage === null) {
    hardStopMessage = message;
    hardStopCode = code;
    hardStopReason = reason;
  }
}

/** Register a finalizer for the current round; see RoundFinalizer. */
export function registerRoundFinalizer(finalizer: RoundFinalizer): void {
  if (isCurrentRound() && !mcpUserInControl()) finalizers.push(finalizer);
}

/** Run registered finalizers once, each bounded by a short timeout. */
export function runRoundFinalizers(deadline = Infinity): Promise<void> {
  if (finalizersRun) return finalizersRun;
  const pending = finalizers;
  finalizers = [];
  finalizersRun = (async () => {
    if (hardStopMessage !== null) return;
    // A finalizer only decorates a finished round. An ego call it makes can
    // hit a space the round just finished or handed off; that must not mark
    // the round as hard-stopped and discard its output.
    hardStopsSuppressed += 1;
    try {
      for (const finalizer of pending) {
        const budget = Math.min(FINALIZER_TIMEOUT_MS, deadline - Date.now());
        if (budget <= 0 || !isCurrentRound()) break;
        await runFinalizer(finalizer, budget);
      }
    } finally {
      hardStopsSuppressed -= 1;
    }
  })();
  return finalizersRun;
}

async function runFinalizer(
  finalizer: RoundFinalizer,
  budget: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      finalizer(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, budget, undefined);
      }),
    ]);
    if (result?.text && isCurrentRound()) {
      preface.push(
        result.text.endsWith("\n") ? result.text : `${result.text}\n`,
      );
      result.commit?.();
    }
  } catch {
    // Finalizers add hints; their failures must not change the round.
  } finally {
    clearTimeout(timer);
  }
}

/** MCP returns SDK notices outside of the script's own stdout. */
export function roundNotices(): string[] {
  return preface.map((notice) => notice.trimEnd());
}

/**
 * Emit the run's output exactly once.
 *
 * `thrown` separates a completed script from one ending on an uncaught error. On a clean
 * finish we are the only writer, so a hard stop must print its message here. Usually
 * the host prints an uncaught error. For a confirmed takeover in the embedded CLI
 * we replace that captured error with the original guidance. Ordinary failures
 * still show what the script logged before it threw.
 *
 * `errorStream` takes what `console.warn` and `console.error` logged and the hard-stop
 * message. It defaults to `stream` for a caller that has one channel; the chunks then
 * keep the order they were logged in.
 */
export function flushSink(
  stream: WritableLike,
  thrown: boolean,
  errorStream: WritableLike = stream,
): void {
  if (flushed) return;
  flushed = true;
  const pageNotices = consumeUnhandledPageNotices();
  if (hardStopMessage !== null) {
    // The host captures the last uncaught error before exit. It can be a
    // replacement thrown by the script, so only forward the recorded stop.
    if (
      hardStopCode === "EGO_TASK_SPACE_USER_IN_CONTROL" &&
      cliCapture?.clear &&
      !isMcpMode()
    ) {
      cliCapture.clear();
      thrown = false;
    }
    // Drop every buffered line — business logs, success rows, and the repeated error
    // echoes — so the owned guidance is all that remains.
    if (!thrown) {
      errorStream.write(
        hardStopMessage.endsWith("\n")
          ? hardStopMessage
          : `${hardStopMessage}\n`,
      );
    }
  } else {
    if (!thrown && !isMcpMode())
      for (const chunk of preface) stream.write(chunk);
    for (const { chunk, error } of buffer) {
      (error ? errorStream : stream).write(chunk);
    }
    if (!isMcpMode()) {
      const status = formatRoundStatus(pageNotices);
      if (status.remainingNotices.length > 0) {
        stream.write(formatPageNotices(status.remainingNotices));
      }
      if (status.line) stream.write(status.line);
    }
  }
  if (downloadWarning && !isMcpMode())
    errorStream.write(
      "[warn] Could not confirm that the default download location was restored. The next download may go to the wrong folder. Ask the user to check their download settings. Do not repeat the action.\n",
    );
  buffer = [];
  preface = [];
}

/**
 * Re-read the task spaces this round operated before the status line is
 * printed. The script has already settled, so a space the user took back in
 * the meantime must not turn its output into a hard stop: errors from this
 * read only mark that space `unknown`. Never rejects.
 */
export async function finalizeRoundStatus({
  thrown = false,
}: { thrown?: boolean } = {}): Promise<void> {
  if (hardStopMessage !== null) return;
  hardStopsSuppressed += 1;
  try {
    await refreshRoundStatus();
    // A thrown round drops its preface, so its finalizers (plugin hints,
    // which record what they showed) must not run.
    if (!thrown) await runRoundFinalizers();
  } finally {
    hardStopsSuppressed -= 1;
  }
}

/** Clear all output and decorations before the next script. */
export function resetSink(): void {
  downloadWarning = false;
  buffer = [];
  beforeHandoff = undefined;
  hardStopMessage = null;
  hardStopCode = undefined;
  hardStopReason = undefined;
  flushed = false;
  finalizers = [];
  finalizersRun = null;
  preface = [];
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
 * rejection skips `beforeExit` but still reaches `exit` (`thrown: true`). The stream still
 * accepts writes in both events, so the same `stream` serves both. Registered once.
 */
export function installLifecycleFlush(
  stream: WritableLike,
  lifecycle: LifecycleLike = process,
  errorStream: WritableLike = stream,
): void {
  if (lifecycleHooked) return;
  lifecycleHooked = true;
  const writer = syncWriter(stream);
  const errorWriter = errorStream === stream ? writer : syncWriter(errorStream);
  lifecycle.on("beforeExit", () => {
    if (isMcpMode() || flushed || finalizing) return;
    if (
      hardStopMessage !== null ||
      (!roundStatusNeedsRefresh() && finalizers.length === 0)
    ) {
      flushSink(writer, false, errorWriter);
      return;
    }
    // `beforeExit` may schedule more work: the refresh keeps the loop alive,
    // and the flush runs once it settles. An `exit` in the meantime still
    // flushes with the last cached status.
    finalizing = true;
    void finalizeRoundStatus().then(() =>
      flushSink(writer, false, errorWriter),
    );
  });
  lifecycle.on("exit", () => {
    if (!isMcpMode()) flushSink(writer, true, errorWriter);
  });
}

function syncWriter(stream: WritableLike): WritableLike {
  if (!Number.isInteger(stream.fd)) return stream;
  return {
    write(chunk: string) {
      // `exit` cannot wait for a piped Writable to drain. A synchronous fd
      // write preserves the final buffered lines on both lifecycle paths.
      writeSync(stream.fd!, chunk);
    },
  };
}
