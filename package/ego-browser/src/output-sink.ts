import { writeSync } from "node:fs";
import { Writable } from "node:stream";

import { formatCliLogValue } from "./format.js";
import {
  installMcpRequestAdapter,
  sessionTurn,
  type SessionTurn,
} from "./session-turn.js";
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
 * then emits its owned guidance once. A named session runs one script at a
 * time and reuses the same console across rounds.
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
  on(
    event: "ego:script-start",
    listener: (event: { id: number }) => void,
  ): unknown;
  on(
    event: "ego:script-end",
    listener: (event: { id: number; thrown: boolean }) => Promise<void>,
  ): unknown;
};

export type RoundConsole = Pick<Console, "log" | "info" | "warn" | "error">;

type BufferedChunk = { chunk: string; error: boolean };
type Screenshot = { spaceId: number; page: string; data?: string };
const host = globalThis as {
  __egoNodeOutputCapture?: {
    clear(): void;
    take(): { stdout: string; stderr: string };
  };
};

// A callback scheduled by a finished script may run during the next one.
// Track the caller, so even a saved console.log works in the new script.
let currentScript: { id: number; turn: SessionTurn } | undefined;
let buffer: BufferedChunk[] = [];
let screenshots: Screenshot[] = [];
let hardStopMessage: string | null = null;
let flushed = false;
let lifecycleHooked = false;
let finalizing = false;
let finalizers: RoundFinalizer[] = [];
let finalizersRun: Promise<void> | null = null;
let preface: string[] = [];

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
// The session host collects the streams after at most 2 s. Leave room for
// writing them even if the status refresh (up to 1.5 s) or a plugin is slow.
const SESSION_FINALIZE_MS = 1_800;

/** Buffer one already-formatted cliLog chunk (the trailing newline is included). */
export function bufferOutput(chunk: string): void {
  if (acceptsOutput()) buffer.push({ chunk, error: false });
}

/** Buffer one chunk for stderr; it keeps its place among the stdout chunks. */
export function bufferErrorOutput(chunk: string): void {
  if (acceptsOutput()) buffer.push({ chunk, error: true });
}

function acceptsOutput(): boolean {
  const origin = sessionTurn.getStore();
  return !flushed && (origin === undefined || origin === currentScript?.turn);
}

// Reserve in call order. A late capture only holds its own round's slot.
export function reserveScreenshot(spaceId: number, page: string) {
  const shot: Screenshot = { spaceId, page };
  if (acceptsOutput()) screenshots.push(shot);
  return (data: string) => {
    if (acceptsOutput()) shot.data = data;
  };
}

function flushScreenshots(stream: WritableLike, errorStream: WritableLike) {
  const requestId = currentScript?.turn.mcpRequestId;
  if (!requestId || !screenshots.length) return;
  const ready = screenshots.filter((shot) => shot.data);
  if (!ready.length) return;

  // Frame only the start of stdout, even if the script wrote to it directly.
  // Keep CDP's Base64 out of JSON so it can pass through without re-encoding.
  const raw = host.__egoNodeOutputCapture?.take();
  const records = ready.map(({ spaceId, page }) => ({
    type: "image",
    spaceId,
    page,
  }));
  stream.write(`EGO1 ${requestId} ${JSON.stringify(records)}\n`);
  for (const shot of ready) {
    stream.write(shot.data);
    stream.write("\n");
  }
  if (raw?.stdout) stream.write(raw.stdout);
  if (raw?.stderr) errorStream.write(raw.stderr);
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

/**
 * Record the owned message of the first hard-stop error seen this run. Later hard stops
 * — the same error re-reported on each loop iteration — are ignored so the agent sees
 * the guidance exactly once.
 */
export function markHardStop(message: string): void {
  if (finalizing || !acceptsOutput()) return;
  if (hardStopMessage === null) {
    hardStopMessage = message;
  }
}

/** Register a finalizer for the current round; see RoundFinalizer. */
export function registerRoundFinalizer(finalizer: RoundFinalizer): void {
  if (acceptsOutput()) finalizers.push(finalizer);
}

/** Run registered finalizers once, each bounded by a short timeout. */
export function runRoundFinalizers(deadline = Infinity): Promise<void> {
  if (finalizersRun) return finalizersRun;
  const pending = finalizers;
  finalizers = [];
  finalizersRun = (async () => {
    if (hardStopMessage !== null || currentScript?.turn.signal.aborted) return;
    finalizing = true;
    for (const finalizer of pending) {
      const timeoutMs = Math.min(FINALIZER_TIMEOUT_MS, deadline - Date.now());
      if (timeoutMs <= 0 || !acceptsOutput()) break;
      await runFinalizer(finalizer, timeoutMs);
    }
  })();
  return finalizersRun;
}

async function runFinalizer(
  finalizer: RoundFinalizer,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      finalizer(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, timeoutMs, undefined);
      }),
    ]);
    if (result?.text && acceptsOutput()) {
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

/**
 * Emit the run's output exactly once.
 *
 * `thrown` separates a completed script from one ending on an uncaught error. On a clean
 * finish we are the only writer, so a hard stop must print its message here. On an
 * uncaught error the propagating Error already surfaces the message (the host prints it),
 * so we stay silent and only drop the buffer. Non-hard-stop output is flushed either way,
 * so an ordinary failure still shows what the script logged before it threw.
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
  if (!acceptsOutput()) return;
  flushed = true;
  const pageNotices = consumeUnhandledPageNotices();
  if (currentScript?.turn.signal.aborted) {
    // A raw stream write can precede the buffered console output. Discard
    // both streams before reporting the stop, even if the script caught it.
    host.__egoNodeOutputCapture?.clear();
    errorStream.write("[ego-browser:stopped] USER_CONTROL\n");
  } else if (hardStopMessage !== null) {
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
    flushScreenshots(stream, errorStream);
    if (!thrown) for (const chunk of preface) stream.write(chunk);
    for (const { chunk, error } of buffer) {
      (error ? errorStream : stream).write(chunk);
    }
    const status = formatRoundStatus(pageNotices);
    if (status.remainingNotices.length > 0) {
      stream.write(formatPageNotices(status.remainingNotices));
    }
    if (status.line) stream.write(status.line);
  }
  buffer = [];
  screenshots = [];
  preface = [];
}

/**
 * Re-read the task spaces this round operated before the status line is
 * printed. In a session a confirmed takeover still protects undelivered
 * output. Other refresh failures only mark that space `unknown`.
 */
export async function finalizeRoundStatus({
  thrown = false,
  deadline,
}: { thrown?: boolean; deadline?: number } = {}): Promise<void> {
  if (hardStopMessage !== null || currentScript?.turn.signal.aborted) return;
  finalizing = true;
  await refreshRoundStatus();
  // The host may have given up waiting and started another script.
  if (!thrown && acceptsOutput()) await runRoundFinalizers(deadline);
}

/** Clear the previous script's output without replacing the session console. */
export function resetSink(): void {
  buffer = [];
  screenshots = [];
  hardStopMessage = null;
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
 * The embedded host runs scripts directly, outside the CLI execute() wrapper.
 * Named sessions await the end listener for each script. One-shot scripts
 * drain the event loop or reach exit directly on an uncaught error.
 */
export function installLifecycleFlush(
  stream: WritableLike,
  lifecycle: LifecycleLike = process,
  errorStream: WritableLike = stream,
  startRound: () => void = resetSink,
): void {
  if (lifecycleHooked) return;
  lifecycleHooked = true;
  const getRequestId = installMcpRequestAdapter();

  // Temporary until ego lite's nodejs --session awaits the last expression
  // without printing it. The host writes its echo after the end listeners
  // settle or time out. Only the SDK flush needs stdout during that interval.
  const write = stream.write;
  const writeError = errorStream.write;
  const sessionOut = { write: write.bind(stream) };
  const sessionErr = errorStream === stream ? sessionOut : errorStream;
  const discard = new Writable({
    decodeStrings: false,
    write: (_chunk, _encoding, done) => done(),
  });
  const mute = discard.write.bind(discard);

  lifecycle.on("ego:script-start", ({ id }) => {
    // Preload already prepared the first round, including any update notice.
    if (currentScript !== undefined) {
      stream.write = write;
      errorStream.write = writeError;
      startRound();
    }
    const turn = Object.assign(new AbortController(), {
      mcpRequestId: getRequestId(),
    });
    currentScript = { id, turn };
    sessionTurn.enterWith(currentScript.turn);
  });
  lifecycle.on("ego:script-end", async ({ id, thrown }) => {
    if (currentScript?.id !== id) return;
    const { turn } = currentScript;
    await sessionTurn.run(turn, async () => {
      if (!acceptsOutput()) return;
      stream.write = mute;
      try {
        await finalizeRoundStatus({
          thrown,
          deadline: Date.now() + SESSION_FINALIZE_MS,
        });
      } finally {
        flushSink(sessionOut, thrown, sessionErr);
        // The native host may still append an uncaught exception.
        if (turn.signal.aborted && currentScript?.turn === turn)
          errorStream.write = mute;
      }
    });
  });

  const writer = syncWriter(stream);
  const errorWriter = errorStream === stream ? writer : syncWriter(errorStream);
  lifecycle.on("beforeExit", () => {
    if (flushed || finalizing) return;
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
    void finalizeRoundStatus().then(() =>
      flushSink(writer, false, errorWriter),
    );
  });
  lifecycle.on("exit", () => flushSink(writer, true, errorWriter));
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
