import {
  appendPageMethodHint,
  resetPageMethodHint,
} from "./page-method-hint.js";
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  heldInputEntries,
  resetUserControlProbe,
  setMcpEventCapture,
  runDialogRecovery,
} from "./browser-runtime.js";
import { disposeDownloadArtifacts } from "./driver/downloads.js";
import {
  resetRoundFiles,
  roundArtifacts,
  roundFiles,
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
  mcpTask,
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

type Protocol = { version: 1; generation: string };
type Init = Protocol & { control_dir: string };
type Begin = Protocol & RoundFiles & { task: TaskSnapshot | null };
type ScriptEvent = { id: number; thrown?: boolean; error?: unknown };
type Round = {
  id: number;
  phase?: "init" | "probe" | "entered";
  run_id?: string;
  abort?: AbortController;
  ending?: boolean;
};

const capabilities = [
  "session",
  "events",
  "reset",
  "egoRepl",
  "files",
  "screenshot_emit",
];
let session: Init | undefined;
let active: Round | undefined;
let lastCompleted = 0;
let blocked = false;
let idleTimer: NodeJS.Timeout | undefined;
const IDLE_MS = 60 * 60 * 1000;
const FINISHED_MS = 5_000;
const OUTPUT_MARKER = "[ego-mcp-v1]\n";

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
    input?.version !== 1 ||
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
    version: 1,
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

const control = Object.freeze({
  init(input: Init) {
    const round = checkRound(input);
    if (session || round.id !== 1)
      throw new Error("Expected a fresh MCP session.");
    const control_dir = requireDirectory(input.control_dir);
    Object.defineProperty(globalThis, "egoRepl", {
      value: Object.freeze({
        task: mcpTask,
        get uploadDir() {
          return roundFiles().upload_dir;
        },
        get downloadDir() {
          return roundFiles().download_dir;
        },
      }),
    });
    session = { version: 1, generation: input.generation, control_dir };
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
      init.version !== 1 ||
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
    const files = {
      upload_dir: requireDirectory(input.upload_dir),
      download_dir: requireDirectory(input.download_dir),
      screenshot_dir: requireDirectory(input.screenshot_dir),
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
    beginTaskRound(input.task);
    resetRoundFiles(files);
    resetHints();
    resetPluginMaintenanceRequest();
    installBackgroundMaintenance(globalThis.ego);
    round.abort = new AbortController();
    enterRoundAbortSignal(round.abort.signal);
    publish(round.id + ".entered", round, {
      phase: "entered",
      run_id: input.run_id,
    });
    round.phase = "entered";
    round.run_id = input.run_id;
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

function diagnostic(error: unknown) {
  appendPageMethodHint(error);
  try {
    const value = error as Record<string, unknown>;
    const code =
      [value?.error_code, value?.code, value?.name].find(nonEmpty) ?? "Error";
    const message = nonEmpty(value?.message) ? value.message : String(error);
    const operation = nonEmpty(value?.operation) ? value.operation : undefined;
    const details =
      value?.details === undefined
        ? undefined
        : JSON.parse(JSON.stringify(value.details));
    return { code, message, operation, details };
  } catch {
    return {
      code: "Error",
      message: "The thrown value could not be formatted.",
    };
  }
}

async function endRun(round: Round, { thrown, error }: ScriptEvent) {
  // The host stops waiting after two seconds for all listeners combined.
  // Reserve the final 250 ms for the actual output and atomic end record.
  const deadline = Date.now() + 1_750;
  if (round.abort) {
    const signal = round.abort.signal;
    round.abort.abort(new Error("This SDK round has ended."));
    const cleanupBudget = Math.max(1, deadline - Date.now() - 250);
    const [clean] = await Promise.all([
      runAmbientCleanups(signal, cleanupBudget),
      releaseHeldInput(signal, cleanupBudget),
    ]);
    if (!isCurrentRound()) return;
    disposeDownloadArtifacts();
    if (!clean || mcpCleanupFailed() || heldInputEntries(signal).length > 0) {
      blocked = true;
      markHardStop(
        "SDK input cleanup was not confirmed. Stop and verify the original run.",
        "EGO_MCP_OUTCOME_UNKNOWN",
      );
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
    : { task: null, pages: [], control: undefined };
  if (entered && !thrown && !hardStop()) await runRoundFinalizers(deadline);
  if (!isCurrentRound()) return;
  const stop = hardStop();
  // A confirmed handoff is successful but still hits the output barrier.
  // Never forward logs, finalizers, files or page state after losing control.
  const handedOff = result.control?.kind === "handed_off";
  const status =
    stop && !handedOff
      ? "stopped"
      : thrown || !entered
        ? "failed"
        : "completed";
  const notices = stop || thrown ? [] : roundNotices();
  if (stop) discardMcpStreams(OUTPUT_MARKER);
  flushSink(process.stdout, !!thrown || handedOff, process.stderr);
  publish(round.id + ".ended", round, {
    phase: "ended",
    run_id: round.run_id ?? null,
    execution: { entered, status },
    task: result.task,
    control: result.control,
    pages: stop ? [] : result.pages,
    notices,
    artifacts: stop ? [] : roundArtifacts(),
    error: handedOff
      ? null
      : (stop ?? (status === "failed" ? diagnostic(error) : null)),
  });
  return result.task?.state === "finished";
}

async function end(event: ScriptEvent): Promise<void> {
  const round = active;
  if (!round || round.id !== event.id || round.ending) return;
  round.ending = true;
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
        capabilities,
        browser_instance: runtimeInstanceId(),
      });
    } else if (round.id >= 3) {
      finished = await runWithoutAbortSignal(() => endRun(round, event));
    } else return;
    lastCompleted = round.id;
  } finally {
    if (active === round) {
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
