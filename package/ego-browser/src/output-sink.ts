import { writeSync } from "node:fs";
import { Writable } from "node:stream";

import { formatCliLogValue } from "./format.js";
import {
  closeTurn,
  installMcpRequestAdapter,
  scriptSettled,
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

type BufferedChunk = { chunk: string; error: boolean; audience?: "cli" };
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
export function bufferOutput(chunk: string, audience?: "cli"): void {
  if (acceptsOutput()) buffer.push({ chunk, error: false, audience });
}

/** Buffer one chunk for stderr; it keeps its place among the stdout chunks. */
export function bufferErrorOutput(chunk: string): void {
  if (acceptsOutput()) buffer.push({ chunk, error: true });
}

function acceptsOutput(): boolean {
  return ownsSink() && !currentScript?.turn.signal.aborted;
}

function ownsSink(): boolean {
  const origin = sessionTurn.getStore();
  return !flushed && (origin === undefined || origin === currentScript?.turn);
}

// Until native task instance IDs exist, reject space IDs from another browser process.
function controlRecord(type: "handoff" | "user_control", spaceId: number) {
  return { type, spaceId, browserPid: process.ppid };
}

class Handoff extends Error {
  readonly error_code = "EGO_HANDOFF";
  constructor(readonly spaceId: number) {
    super("Handing the workspace to the user ended this round.");
  }

  get record() {
    return controlRecord("handoff", this.spaceId);
  }
}

// Seal the output while the native gate is still held. Unlike a takeover,
// a successful handoff keeps everything produced before this point.
export function endTurnAfterHandoff(spaceId: number): void {
  const turn = sessionTurn.getStore();
  if (!turn?.mcpRequestId) return;
  turn.signal.throwIfAborted();
  if (ownsSink()) {
    const raw = host.__egoNodeOutputCapture?.take();
    if (raw?.stdout) buffer.unshift({ chunk: raw.stdout, error: false });
    if (raw?.stderr) buffer.unshift({ chunk: raw.stderr, error: true });
  }
  turn.abort(Object.freeze(new Handoff(spaceId)));
  turn.signal.throwIfAborted();
}

// Reserve in call order. A late capture only holds its own round's slot.
export function reserveScreenshot(spaceId: number, page: string) {
  const shot: Screenshot = { spaceId, page };
  if (acceptsOutput()) screenshots.push(shot);
  return (data: string) => {
    if (acceptsOutput()) shot.data = data;
  };
}

function flushFrame(
  stream: WritableLike,
  errorStream: WritableLike,
  thrown: boolean,
  handoff?: Handoff,
) {
  const requestId = currentScript?.turn.mcpRequestId;
  if (!requestId) return;
  const ready = screenshots.filter((shot) => shot.data);
  // Even a thrown string can exactly mimic a native deadline on stderr.
  // An empty frame proves the original script reached its end listener.
  if (!ready.length && !thrown && !handoff) return;

  // Frame only the start of stdout, even if the script wrote to it directly.
  // Keep CDP's Base64 out of JSON so it can pass through without re-encoding.
  if (handoff) host.__egoNodeOutputCapture?.clear();
  const raw = host.__egoNodeOutputCapture?.take();
  const records: { type: string; spaceId: number; page?: string }[] = ready.map(
    ({ spaceId, page }) => ({
      type: "image",
      spaceId,
      page,
    }),
  );
  if (handoff) records.push(handoff.record);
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
  if (!ownsSink()) return;
  flushed = true;
  const pageNotices = consumeUnhandledPageNotices();
  const reason = currentScript?.turn.signal.reason;
  const handoff = reason instanceof Handoff ? reason : undefined;
  // An earlier hard stop protects business output, never a confirmed handoff.
  if (
    currentScript?.turn.signal.aborted &&
    (!handoff || hardStopMessage !== null)
  ) {
    // A raw stream write can precede the buffered console output. Discard
    // both streams before reporting the stop, even if the script caught it.
    host.__egoNodeOutputCapture?.clear();
    const { signal, mcpRequestId, deadline } = currentScript.turn;
    if (!mcpRequestId) {
      errorStream.write("[ego-browser:stopped] USER_CONTROL\n");
    } else if (!deadline) {
      // Only script-end confirms that the original script settled.
      const record = interruptRecord(signal.reason);
      stream.write(`EGO1 ${mcpRequestId} ${JSON.stringify([record])}\n`);
    }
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
    flushFrame(stream, errorStream, thrown, handoff);
    if (!thrown) for (const chunk of preface) stream.write(chunk);
    for (const { chunk, error, audience } of buffer) {
      // The update probe can finish before script-start identifies the first turn.
      if (audience === "cli" && currentScript?.turn.mcpRequestId) continue;
      (error ? errorStream : stream).write(chunk);
    }
    if (!handoff) {
      const status = formatRoundStatus(pageNotices);
      if (status.remainingNotices.length > 0) {
        stream.write(formatPageNotices(status.remainingNotices));
      }
      if (status.line) stream.write(status.line);
    }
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

function interruptRecord(reason: { error_code: string; spaceId?: number }) {
  if (reason instanceof Handoff) return reason.record;
  if (reason.error_code === "EGO_TASK_SPACE_INACTIVE")
    return { type: "task_ended", spaceId: reason.spaceId };
  if (reason.error_code === "EGO_TURN_TIMEOUT") return { type: "turn_timeout" };
  return reason.spaceId === undefined
    ? { type: "user_control" }
    : controlRecord("user_control", reason.spaceId);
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
  const beginTurn = installMcpRequestAdapter();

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
    const previous = currentScript;
    if (previous) closeTurn(previous.turn);
    const turn = beginTurn();
    currentScript = { id, turn };
    sessionTurn.enterWith(turn);
    // Preload already prepared the first round, including any update notice.
    if (previous) {
      stream.write = write;
      errorStream.write = writeError;
      startRound();
    }
  });
  lifecycle.on("ego:script-end", async ({ id, thrown }) => {
    if (currentScript?.id !== id) return;
    const turn = scriptSettled(currentScript.turn);
    currentScript.turn = turn;
    await sessionTurn.run(turn, async () => {
      if (!ownsSink()) return;
      stream.write = mute;
      try {
        await finalizeRoundStatus({
          thrown,
          deadline: Date.now() + SESSION_FINALIZE_MS,
        });
      } finally {
        flushSink(sessionOut, thrown, sessionErr);
        // Only script-end confirms settlement. An early process.exit(0) also
        // flushes the sink. Prepend the receipt so stderr limits cannot hide it.
        if (
          turn.mcpRequestId &&
          currentScript?.turn === turn &&
          host.__egoNodeOutputCapture
        ) {
          const { stdout, stderr } = host.__egoNodeOutputCapture.take();
          sessionErr.write(`EGO_DONE ${turn.mcpRequestId} ${process.pid}\n`);
          if (stdout) sessionOut.write(stdout);
          if (stderr) sessionErr.write(stderr);
        }
        // The native host may still append an uncaught exception.
        if (turn.signal.aborted && currentScript?.turn === turn)
          errorStream.write = mute;
        closeTurn(turn);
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
