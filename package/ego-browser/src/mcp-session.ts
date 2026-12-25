import {
  appendPageMethodHint,
  resetPageMethodHint,
} from "./page-method-hint.js";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  clearRoundCommands,
  heldInputEntries,
  resetUserControlProbe,
  setMcpEventCapture,
  runDialogRecovery,
} from "./browser-runtime.js";
import {
  drainRoundCommands,
  roundCommandsConfirmed,
} from "./round-commands.js";
import {
  disposeDownloadArtifacts,
  downloadRestoreUnconfirmed,
} from "./driver/downloads.js";
import {
  closeRoundWrites,
  discardPrivateCaptures,
  resetRoundFiles,
  roundFileSaves,
  mcpFileHelpers,
  type RoundFiles,
} from "./mcp-artifacts.js";
import {
  enterMcpRound,
  isCurrentRound,
  isMcpMode,
  leaveMcpRound,
  mcpCleanupFailed,
  setMcpMode,
} from "./mcp-context.js";
import {
  beginTaskRound,
  verifySessionTask,
  taskResult,
  type TaskSnapshot,
} from "./mcp-task.js";
import {
  discardMcpStreams,
  flushSink,
  hardStop,
  markHardStop,
  resetSink,
  roundNotices,
  runRoundFinalizers,
} from "./output-sink.js";
import { runtimeInstanceId } from "./page-ledger.js";
import {
  enterRoundAbortSignal,
  onAmbientCleanup,
  runAmbientCleanups,
  runWithoutAbortSignal,
} from "./plugin-hooks.js";
import {
  installBackgroundMaintenance,
  resetPluginMaintenanceRequest,
} from "./plugins/background.js";
import { resetHints } from "./plugins/hints.js";
import { releaseHeldInput } from "./plugins/runtime.js";
import { refreshRoundStatus } from "./round-status.js";

const VERSION = 2;
type Protocol = { version: typeof VERSION; generation: string };
type Init = Protocol & { control_dir: string };
type Begin = Protocol &
  RoundFiles & {
    task: TaskSnapshot | null;
    deadline_ms?: number;
  };
type ScriptEvent = { id: number; thrown?: boolean; error?: unknown };
type Round = {
  id: number;
  phase?: "init" | "probe" | "entered";
  run_id?: string;
  abort?: AbortController;
  cancelTimer?: NodeJS.Timeout;
  deadline?: number;
  cleanup?: Promise<boolean>;
  ending?: boolean;
  verification?: boolean;
};

let session: Init | undefined;
let active: Round | undefined;
let lastCompleted = 0;
let blocked = false;
let idleTimer: NodeJS.Timeout | undefined;
const IDLE_MS = 60 * 60 * 1000;
const FINISHED_MS = 5_000;
const OUTPUT_MARKER = "[ego-mcp-v2]\n";

function armIdleTimer(finished: boolean): void {
  // In the embedded host exit(0) releases this Runtime only. Do not keep the
  // event loop alive, and never retire a script while it is evaluating.
  idleTimer = setTimeout(
    () => {
      if (!active) process.exit(0);
    },
    finished ? FINISHED_MS : IDLE_MS,
  );
  idleTimer.unref();
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function requireDirectory(value: string): string {
  if (
    !nonEmpty(value) ||
    !isAbsolute(value) ||
    !lstatSync(value).isDirectory()
  ) {
    throw new TypeError("MCP requires a managed directory.");
  }
  return resolve(value);
}

function checkRound(input: Protocol): Round {
  if (
    blocked ||
    !active ||
    active.ending ||
    active.phase ||
    active.id !== lastCompleted + 1 ||
    input?.version !== VERSION ||
    !nonEmpty(input.generation) ||
    (session && (input.generation !== session.generation || !isCurrentRound()))
  ) {
    throw new Error("The MCP session or round cannot be verified.");
  }
  return active;
}

// Temporary SDK cooperation protocol until the host provides native run records.
// A partial write must never appear to the reader as a successful operation.
function publish(
  name: string,
  round: Round,
  fields: Record<string, unknown>,
): void {
  const file = join(session.control_dir, name + ".json");
  const temp = file + "." + randomUUID() + ".tmp";
  const record = {
    version: VERSION,
    generation: session.generation,
    round_id: round.id,
    ...fields,
  };
  try {
    writeFileSync(temp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

// All listeners share the host's two-second limit. A short execution budget
// must still leave time to refresh control and publish the atomic end record.
function finishDeadline(round: Round): number {
  const now = Date.now();
  if (round.deadline === undefined) return now + 1_750;
  const left = Math.max(0, round.deadline - now);
  return now + Math.min(1_750, left - Math.ceil(left / 8));
}

function cleanupDeadline(end: number): number {
  return end - Math.min(250, Math.ceil(Math.max(0, end - Date.now()) / 4));
}

// Start immediately on interruption. A script can itself be awaiting a popup,
// chooser or download whose promise settles only when the waiter is disposed.
// If JS catches the interruption, the actual script-end is still required.
function stopSdk(
  round: Round,
  cleanBy: number,
  reason?: Error,
): Promise<boolean> {
  if (round.cleanup) return round.cleanup;
  const { signal } = round.abort;
  round.abort.abort(reason ?? new Error("This SDK round has ended."));
  const budget = Math.max(1, cleanBy - Date.now());
  round.cleanup = Promise.all([
    runAmbientCleanups(signal, budget, reason),
    releaseHeldInput(signal, budget),
  ]).then(([clean]) => clean);
  return round.cleanup;
}

// Temporary until the host supports stopping one native run. A marker requests
// SDK cancellation; it is never evidence that arbitrary JS or a page stopped.
function watchCancellation(round: Round): void {
  const path = join(session.control_dir, round.id + ".cancel");
  const deadline = round.deadline ?? Infinity;
  const remaining = Math.max(0, deadline - Date.now());
  const stopAt = deadline - Math.min(2_000, Math.ceil(remaining / 4));
  let nextCheck = 0;
  const check = () => {
    if (round !== active || round.ending || round.abort.signal.aborted) return;
    const now = Date.now();
    if (now < nextCheck) return;
    clearTimeout(round.cancelTimer);
    const cancelled = existsSync(path);
    if (!cancelled && now < stopAt) {
      nextCheck = Math.min(stopAt, now + 40);
      round.cancelTimer = setTimeout(() => {
        nextCheck = 0;
        check();
      }, nextCheck - now);
      round.cancelTimer.unref();
      return;
    }
    const reason = Object.assign(
      new Error(
        (cancelled
          ? "This round was cancelled."
          : "The round time budget ran out.") +
          (round.phase !== "entered" && !round.verification
            ? " The script did not start."
            : " Earlier actions may have taken effect. Check the page before continuing."),
      ),
      { code: cancelled ? "EGO_MCP_CANCELLED" : "EGO_MCP_TIMEOUT" },
    );
    void stopSdk(round, cleanupDeadline(finishDeadline(round)), reason);
  };
  enterRoundAbortSignal(round.abort.signal, check);
  onAmbientCleanup(closeRoundWrites);
  check();
  // Ordinary scripts must never start after cancellation. Only the fixed
  // verifier handles an early stop itself, before its first native read.
  if (!round.verification) round.abort.signal.throwIfAborted();
}

const control = Object.freeze({
  version: VERSION,
  init(input: Init) {
    const round = checkRound(input);
    if (session || round.id !== 1)
      throw new Error("Expected a fresh MCP session.");
    const control_dir = requireDirectory(input.control_dir);
    // Preloaded CLI helpers are normally wrapped in promises. These two are
    // synchronous and exist only after a successful MCP initialization.
    for (const [name, helper] of Object.entries(mcpFileHelpers)) {
      Object.defineProperty(globalThis, name, {
        value: helper,
        writable: true,
        configurable: true,
      });
      if (globalThis.ego?.helpers) globalThis.ego.helpers[name] = helper;
    }
    session = { version: VERSION, generation: input.generation, control_dir };
    round.phase = "init";
    setMcpMode(true);
    enterMcpRound(round.id);
    resetSink();
  },
  probe(input: Protocol) {
    const round = checkRound(input);
    if (!session || round.id !== 2)
      throw new Error("MCP initialization missing.");
    const init = JSON.parse(
      readFileSync(join(session.control_dir, "init.json"), "utf8"),
    );
    if (
      init.version !== VERSION ||
      init.generation !== session.generation ||
      init.phase !== "init" ||
      init.round_id !== 1 ||
      init.browser_instance !== runtimeInstanceId()
    )
      throw new Error("MCP initialization mismatch.");
    round.phase = "probe";
  },
  begin(input: Begin) {
    const round = checkRound(input);
    if (!session || round.id < 3 || !nonEmpty(input.run_id))
      throw new Error("MCP probe or run id missing.");
    if (
      input.deadline_ms !== undefined &&
      (!Number.isSafeInteger(input.deadline_ms) || input.deadline_ms <= 0)
    )
      throw new TypeError(
        "MCP deadline_ms must be a positive Unix millisecond timestamp.",
      );
    round.deadline = input.deadline_ms;
    round.run_id = input.run_id;
    // Only a fixed host probe omits the file budget and never writes files.
    round.verification = input.task !== null && input.file_limits === undefined;
    try {
      if (!round.verification && !input.directory_ids)
        throw new Error("Missing managed directory identities.");
      const files = {
        upload_dir: requireDirectory(input.upload_dir),
        download_dir: requireDirectory(input.download_dir),
        screenshot_dir: requireDirectory(input.screenshot_dir),
        directory_ids: input.directory_ids,
        file_limits: input.file_limits && { ...input.file_limits },
        run_id: input.run_id,
      };
      if (
        new Set([
          files.upload_dir,
          files.download_dir,
          files.screenshot_dir,
          session.control_dir,
        ]).size !== 4
      )
        throw new Error("MCP directories must be distinct.");
      resetRoundFiles(files);
    } catch (cause) {
      // A path can change after the server's preflight. Confirm this specific
      // refusal before entry without treating arbitrary missing records as safe.
      throw Object.assign(
        new Error(
          "The managed directories could not be verified. Check storage before continuing.",
          { cause },
        ),
        { code: "EGO_MCP_FILE_UNAVAILABLE" },
      );
    }
    beginTaskRound(input.task);
    resetHints();
    resetPluginMaintenanceRequest();
    installBackgroundMaintenance(globalThis.ego);
    round.abort = new AbortController();
    watchCancellation(round);
    // A pre-existing stop can throw synchronously. Only acknowledge entry
    // after that check, immediately before handing off to user statements.
    publish(round.id + ".entered", round, {
      phase: "entered",
      run_id: input.run_id,
    });
    round.phase = "entered";
  },
  async verifyTask(waitMs: number): Promise<void> {
    if (
      !isCurrentRound() ||
      !active?.verification ||
      active.ending ||
      arguments.length !== 1
    )
      throw new Error("Task verification requires a dedicated MCP round.");
    active.verification = false;
    await verifySessionTask(waitMs);
  },
});

function start({ id }: ScriptEvent): void {
  resetPageMethodHint();
  if (!Number.isSafeInteger(id) || id < 1) return;
  clearTimeout(idleTimer);
  if (session && active) blocked = true;
  active = { id };
  if (!isMcpMode()) return;
  enterMcpRound(id);
  resetSink();
  resetRoundFiles();
  resetUserControlProbe();
  // The CLI interprets a bare JSON object containing success:false as failure.
  if (id >= 3) process.stdout.write(OUTPUT_MARKER);
}

// Only descriptive fields may be shortened. Keep identifiers, ownership,
// status and file references intact for the server's 512 KiB receipt check.
function summaryText(value: string, limit: number): string {
  return value.length > limit
    ? value.slice(0, limit).toWellFormed() + "…"
    : value.toWellFormed();
}

function diagnostic(error: unknown, entered: boolean) {
  appendPageMethodHint(error);
  try {
    const value = error as Record<string, unknown>;
    const code =
      [value?.error_code, value?.code, value?.name].find(nonEmpty) ?? "Error";
    const message = nonEmpty(value?.message) ? value.message : String(error);
    return {
      code: summaryText(code, 256),
      message: summaryText(message, 8192),
      // The Node parser can quote a long input line in its error. Verify
      // that diagnostic against stderr without duplicating it in the receipt.
      ...(!entered &&
        message.length > 8192 && {
          message_bytes: Buffer.byteLength(message),
          message_sha256: createHash("sha256").update(message).digest("hex"),
        }),
    };
  } catch {
    return {
      code: "Error",
      message: "The thrown value could not be formatted.",
    };
  }
}

function freezeUnconfirmedRound(): void {
  blocked = true;
  markHardStop(
    "A browser command or SDK cleanup could not be confirmed.",
    "EGO_MCP_OUTCOME_UNKNOWN",
  );
}

async function endRun(round: Round, { thrown, error }: ScriptEvent) {
  const deadline = finishDeadline(round);
  let clean = false;
  if (round.abort) {
    const cleanBy = cleanupDeadline(deadline);
    const repliesBy = Math.min(cleanBy, Date.now() + 1_250);
    clean = await stopSdk(round, cleanBy);
    if (!isCurrentRound()) return;
    disposeDownloadArtifacts();
    // Check every exit, even when JS caught the error, a sibling promise
    // rejected first, or a cancellation arrived between polls. Cleanup may
    // have dispatched commands of its own, so include their receipts too.
    const replied = await drainRoundCommands(repliesBy - Date.now());
    if (!isCurrentRound()) return;
    if (
      !replied ||
      !clean ||
      mcpCleanupFailed() ||
      heldInputEntries(round.abort.signal).length > 0
    ) {
      freezeUnconfirmedRound();
    }
    if (round.phase === "entered" && !hardStop())
      await runDialogRecovery(() =>
        refreshRoundStatus(Math.min(1500, deadline - Date.now())),
      );
  }
  if (!isCurrentRound()) return;
  const entered = round.phase === "entered";
  const result = entered
    ? taskResult(!!thrown)
    : {
        task: null,
        pages: [],
        control: undefined,
        uncertain: false,
        needsReset: false,
      };
  // A takeover can arrive after finish() has already closed some tabs.
  // The first control signal protects output, but cannot certify the action.
  if (result.uncertain) freezeUnconfirmedRound();
  if (entered && !thrown && !hardStop() && !result.needsReset)
    await runRoundFinalizers(deadline);
  if (!isCurrentRound()) return;
  // A prior takeover still suppresses all output, but it cannot turn an
  // unconfirmed stop into a recoverable task by masking cleanup failure.
  if (!roundCommandsConfirmed() || mcpCleanupFailed()) freezeUnconfirmedRound();
  const restoreUnconfirmed = downloadRestoreUnconfirmed();
  if (
    result.needsReset &&
    (restoreUnconfirmed || round.verification || hardStop())
  )
    freezeUnconfirmedRound();
  const stop = blocked
    ? {
        code: "EGO_MCP_OUTCOME_UNKNOWN",
        message: "The previous round could not be confirmed.",
      }
    : hardStop();
  // A confirmed handoff is successful but still hits the output barrier.
  // Never forward logs, finalizers, files or page state after losing control.
  const handedOff = !blocked && result.control?.kind === "handed_off";
  const needsReset = result.needsReset && !stop;
  const withheld = !!stop || needsReset;
  const status = needsReset
    ? "reset_required"
    : stop && !handedOff
      ? "stopped"
      : thrown || !entered
        ? "failed"
        : "completed";
  const notices = withheld || thrown ? [] : roundNotices();
  if (clean) await discardPrivateCaptures(deadline, withheld);
  if (!isCurrentRound()) return;
  if (stop) discardMcpStreams(OUTPUT_MARKER);
  flushSink(process.stdout, !!thrown || handedOff, process.stderr);
  if (needsReset) discardMcpStreams(OUTPUT_MARKER);
  publish(round.id + ".ended", round, {
    phase: "ended",
    run_id: round.run_id ?? null,
    execution: { entered, status },
    task: result.task,
    control:
      blocked && !(restoreUnconfirmed && result.control?.kind === "handed_off")
        ? undefined
        : result.control,
    pages: withheld
      ? []
      : result.pages.map((p) => ({
          ...p,
          title: p.title && summaryText(p.title, 128),
        })),
    notices: notices.slice(0, 8).map((note) => summaryText(note, 512)),
    ...(restoreUnconfirmed && { download_restore_unconfirmed: true }),
    file_saves: withheld ? [] : roundFileSaves(),
    error: handedOff
      ? null
      : (stop ?? (status === "failed" ? diagnostic(error, entered) : null)),
  });
  if (needsReset) blocked = true;
  return !blocked && result.task?.state === "finished";
}

async function end(event: ScriptEvent): Promise<void> {
  const round = active;
  if (!round || round.id !== event.id || round.ending) return;
  round.ending = true;
  clearTimeout(round.cancelTimer);
  if (!session) {
    if (event.thrown && !hardStop()) appendPageMethodHint(event.error);
    active = undefined;
    return;
  }
  let finished = false;
  try {
    if (round.phase === "init" || round.phase === "probe") {
      if (event.thrown) return;
      publish(round.phase, round, {
        phase: round.phase,
        browser_instance: runtimeInstanceId(),
      });
    } else if (round.id >= 3) {
      finished = await runWithoutAbortSignal(() => endRun(round, event));
    } else return;
    lastCompleted = round.id;
  } finally {
    if (active === round) {
      clearRoundCommands();
      setMcpEventCapture(false);
      leaveMcpRound();
      active = undefined;
      resetRoundFiles();
      armIdleTimer(finished);
    }
  }
}

/** Preload once. Manual sessions remain on the normal CLI exit path. */
export function installMcpProtocol(): void {
  if (Object.hasOwn(globalThis, "__egoMcp")) return;
  Object.defineProperty(globalThis, "__egoMcp", { value: control });
  process.on("ego:script-start", start);
  process.on("ego:script-end", end);
}
