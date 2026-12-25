import { randomBytes } from "node:crypto";
import {
  browserEgo,
  runDialogRecovery,
  setMcpEventCapture,
} from "./browser-runtime.js";
import { buildEgoError, egoErrorCode, invokeEgo } from "./ego-errors.js";
import {
  assertCurrentRound,
  assertMcpOperation,
  isStaleRound,
  setMcpTaskGuard,
  markMcpUserBoundary,
} from "./mcp-context.js";
import {
  hardStop,
  markHardStop,
  pauseMcpStreams,
  resumeMcpStreams,
} from "./output-sink.js";
import { peekUnhandledPageNotices } from "./page-discovery.js";
import { runtimeInstanceId } from "./page-ledger.js";
import {
  captureTaskSpaceUserBoundary,
  createTaskSpaceHandle,
  initializeTaskSpaceHandle,
  touchTaskSpaceForRound,
  type TaskSpace,
} from "./page-model.js";
import { roundSpaceStatus, type RoundSpaceState } from "./round-status.js";
import {
  abortableSleep,
  ambientAbortSignal,
  throwIfAmbientAborted,
} from "./plugin-hooks.js";

type TaskOptions = { name: string; profileId?: string };
export type TaskSnapshot = {
  id: number;
  browser_instance: string;
  name: string;
  profileId: string;
  state:
    | "pending"
    | "active"
    | "user_control"
    | "invalid"
    | "unknown"
    | "finished";
};

// A JS reset creates another Runtime. The MCP supplies its saved snapshot to
// that Runtime, never the writable properties of a public handle.
let binding: TaskSnapshot | null = null;
let handle: TaskSpace | undefined;
let resolving = false;
let creating = false;
let finishing = false;
let lostControl = false;
// Keep events local to this round. The snapshot persists only ownership.
let controlChange: "handed_off" | "returned" | undefined;

function unavailable(message: string): Error {
  return Object.assign(new Error(message), {
    error_code: "EGO_MCP_OUTCOME_UNKNOWN",
    operation:
      creating || binding?.state === "pending"
        ? "createTaskSpace"
        : "useTaskSpace",
  });
}

// A delayed response from an earlier read must never undo a handoff.
// Only the next program can verify that control has been returned.
function assertTaskRunning(): void {
  if (
    controlChange === "handed_off" ||
    lostControl ||
    hardStop() ||
    finishing ||
    binding?.state === "finished" ||
    binding?.state === "invalid"
  )
    throw new Error("The current task has stopped.");
}

export function beginTaskRound(snapshot: TaskSnapshot | null): void {
  controlChange = undefined;
  if (creating || finishing || resolving)
    throw unavailable("The previous task operation was not confirmed.");
  if (
    binding &&
    (!snapshot ||
      binding.id !== snapshot.id ||
      binding.profileId !== snapshot.profileId ||
      binding.state !== snapshot.state)
  ) {
    throw new Error("Task binding does not match this session.");
  }
  if (snapshot !== null) {
    if (
      !snapshot ||
      !Number.isSafeInteger(snapshot.id) ||
      snapshot.id < 0 ||
      snapshot.browser_instance !== runtimeInstanceId() ||
      typeof snapshot.name !== "string" ||
      typeof snapshot.profileId !== "string" ||
      !snapshot.profileId ||
      (snapshot.state !== "active" && snapshot.state !== "user_control")
    ) {
      throw new Error(
        "The original task is no longer available to this session.",
      );
    }
    binding ??= { ...snapshot };
    if (binding.state === "user_control") pauseMcpStreams();
    handle ??= boundHandle(binding);
    // A takeover and return can both happen between two scripts, including
    // while recovering a session. Ownership now says nothing about who opened
    // an unrecorded tab. Protect every such tab in the first inventory.
    markMcpUserBoundary(binding.id);
    touchTaskSpaceForRound(handle);
  }
  lostControl = false;
  setMcpTaskGuard({
    canRetryTabRead: () =>
      snapshot?.state === "active" &&
      !controlChange &&
      !creating &&
      !finishing &&
      !resolving,
    userInControl: () =>
      controlChange === "handed_off" ||
      binding?.state === "user_control" ||
      lostControl ||
      !!hardStop(),
    lostControl() {
      lostControl = true;
      setMcpEventCapture(false);
      pauseMcpStreams();
      if (binding) markMcpUserBoundary(binding.id);
    },
    async select(spaceId) {
      if (spaceId !== binding?.id)
        throw new Error("This session cannot operate that task.");
      await verifyOwnership(binding);
    },
    handOff() {
      binding.state = "user_control";
      setMcpEventCapture(false);
      pauseMcpStreams();
      controlChange = "handed_off";
      markMcpUserBoundary(binding.id);
    },
    finishing(spaceId, completed) {
      if (spaceId !== binding?.id) return;
      finishing = !completed;
      if (completed) binding.state = "finished";
    },
  });
}

/** Native creation omits the Profile and ownership. Look up only by numeric id. */
async function readSpace(snapshot: TaskSnapshot) {
  const response = await invokeEgo(
    snapshot.state === "pending" ? "createTaskSpace" : "useTaskSpace",
    () => browserEgo().listTaskSpaces(),
  );
  if (!Array.isArray(response?.taskSpaces))
    throw unavailable("Task ownership could not be verified.");
  const matches = response.taskSpaces.filter(
    (space) => space?.id === snapshot.id,
  );
  if (matches.length > 1)
    throw unavailable("The original task identity is ambiguous.");
  return matches[0];
}

async function verifyOwnership(
  snapshot: TaskSnapshot,
  waiting = false,
): Promise<boolean> {
  assertTaskRunning();
  const space = await readSpace(snapshot);
  throwIfAmbientAborted();
  if (isStaleRound()) throw new Error("This SDK round has ended.");
  assertTaskRunning();
  if (
    !space ||
    (snapshot.profileId && space.profileId !== snapshot.profileId) ||
    space.ownership === "user"
  ) {
    if (snapshot.state === "pending")
      throw unavailable("The newly created task could not be verified.");
    snapshot.state = "invalid";
    throw buildEgoError(
      { error_code: "EGO_TASK_SPACE_INACTIVE" },
      "useTaskSpace",
    );
  }
  if (typeof space.profileId !== "string" || !space.profileId.trim())
    throw unavailable("The task profile could not be verified.");
  snapshot.profileId = space.profileId;
  if (space.ownership === "agentDelegatedToUser") {
    snapshot.state = "user_control";
    setMcpEventCapture(false);
    pauseMcpStreams();
    markMcpUserBoundary(snapshot.id);
    if (waiting) return false;
    throw buildEgoError(
      { error_code: "EGO_TASK_SPACE_USER_IN_CONTROL" },
      "useTaskSpace",
    );
  }
  if (space.ownership !== "agent")
    throw unavailable("Task ownership could not be verified.");
  if (snapshot.state === "user_control") {
    resumeMcpStreams();
    controlChange = "returned";
  }
  if (snapshot.state !== "pending") snapshot.state = "active";
  setMcpEventCapture(true);
  return true;
}

function boundHandle(snapshot: TaskSnapshot): TaskSpace {
  const task = createTaskSpaceHandle(
    {
      id: snapshot.id,
      taskId: snapshot.name,
      name: snapshot.name,
      ownership: "agent",
      createdBy: "agent",
    },
    {
      async taskSpaceOwnership() {
        const space = await readSpace(snapshot);
        if (!space || space.profileId !== snapshot.profileId) return null;
        return space.ownership;
      },
    },
  );
  Object.freeze(task);
  return task;
}

async function create({ name, profileId }: TaskOptions): Promise<TaskSnapshot> {
  const ego = browserEgo();
  const suffix = () => randomBytes(3).toString("hex");
  for (let attempt = 0; attempt < 3; attempt++) {
    const title = attempt === 0 ? name : `${name} · ${suffix()}`;
    creating = true;
    try {
      const result = await invokeEgo("createTaskSpace", () =>
        profileId === undefined
          ? ego.createTaskSpace(title)
          : ego.createTaskSpace(title, profileId),
      );
      if (!Number.isSafeInteger(result?.id) || result.id < 0)
        throw unavailable("Creation did not return a task id.");
      // Commit the id before the first fallible check. Never silently re-create.
      binding = {
        id: result.id,
        name: title,
        profileId: profileId ?? "",
        browser_instance: runtimeInstanceId(),
        state: "pending",
      };
      creating = false;
      return binding;
    } catch (error) {
      const code = egoErrorCode(error);
      if (code === "EGO_TASK_SPACE_NAME_IN_USE") {
        creating = false;
        if (attempt < 2) {
          throwIfAmbientAborted();
          continue;
        }
      } else if (
        code === "EGO_PROFILE_NOT_FOUND" ||
        code === "EGO_INVALID_ARGUMENT"
      ) {
        creating = false;
      }
      throw error;
    }
  }
  throw unavailable("Task creation did not complete.");
}

async function resolveTask(
  options?: TaskOptions,
  waitMs = 0,
): Promise<TaskSpace> {
  assertCurrentRound();
  throwIfAmbientAborted();
  assertTaskRunning();
  if (creating || resolving)
    throw new Error(
      "A task operation is already in progress. Await it before continuing.",
    );
  if (options && binding)
    throw new Error(
      "This session already has a task. Reuse its handle or call await useTaskSpace() to recover it. Start a separate session for another workspace.",
    );
  if (!options && !binding)
    throw new Error(
      "This session has no task to restore. Use await createTaskSpace(name) for a new task.",
    );
  if (binding && binding.state !== "active" && binding.state !== "user_control")
    throw unavailable(
      "The original task could not be verified. Stop and check the original operation.",
    );

  resolving = true;
  try {
    const snapshot = options ? await create(options) : binding;
    const returning = snapshot.state === "user_control";
    // Until the browser provides a control-change notification, observe only
    // the original space's ownership. Never select or read tabs while waiting.
    const deadline = Date.now() + waitMs;
    while (!(await verifyOwnership(snapshot, true))) {
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        throw buildEgoError(
          { error_code: "EGO_TASK_SPACE_USER_IN_CONTROL" },
          "useTaskSpace",
        );
      await abortableSleep(Math.min(1_000, remaining));
    }
    const task = handle ?? boundHandle(snapshot);
    if (returning)
      await runDialogRecovery(() => captureTaskSpaceUserBoundary(task));
    await initializeTaskSpaceHandle(task, { created: !!options });
    throwIfAmbientAborted();
    assertCurrentRound();
    assertTaskRunning();
    snapshot.state = "active";
    handle = task;
    touchTaskSpaceForRound(task);
    return task;
  } finally {
    resolving = false;
  }
}

export function createSessionTask(name: string, profileId?: string) {
  assertMcpOperation();
  return resolveTask({ name, profileId });
}

export function useSessionTask() {
  assertMcpOperation();
  return resolveTask();
}

/** Called only by a host verification round, never via an installed helper. */
export async function verifySessionTask(waitMs: number): Promise<void> {
  if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 15_000)
    throw new TypeError("Invalid control wait.");
  try {
    await resolveTask(undefined, waitMs);
  } catch (error) {
    // The host can stop observing a confirmed handoff. Before ownership
    // changes this probe only reads the space list. Keep the session paused
    // until a later probe verifies a return. Never infer one from cancellation.
    if (
      waitMs > 0 &&
      binding?.state === "user_control" &&
      !hardStop() &&
      error === ambientAbortSignal()?.reason &&
      error?.code === "EGO_MCP_CANCELLED"
    )
      throw buildEgoError(
        { error_code: "EGO_TASK_SPACE_USER_IN_CONTROL" },
        "useTaskSpace",
      );
    // A failed host probe cannot be rescued by a second, round-end read.
    // Preserve an explicit control or closure signal already received.
    if (!hardStop())
      markHardStop(
        "The original task could not be verified.",
        "EGO_MCP_OUTCOME_UNKNOWN",
      );
    throw error;
  }
}

/** Only a confirmed finish() may report a normal terminal state. */
function observedState(
  state: RoundSpaceState | undefined,
  unfinished: boolean,
): TaskSnapshot["state"] {
  const stop = hardStop();
  if (stop?.code === "EGO_TASK_SPACE_USER_IN_CONTROL") return "user_control";
  if (stop?.code === "EGO_TASK_SPACE_INACTIVE") return "invalid";
  if (unfinished || stop) return "unknown";
  switch (state) {
    case "user_control":
      return "user_control";
    case "closed":
    case "finished":
      return "invalid";
    case "ready":
      return "active";
    default:
      return "unknown";
  }
}

function controlEvent(
  previous: TaskSnapshot["state"] | undefined,
  thrown: boolean,
) {
  if (
    binding?.state === "active" &&
    (previous === "user_control" || controlChange === "returned")
  )
    return { kind: "returned" };
  if (binding?.state !== "user_control") return undefined;
  const stop = hardStop();
  if (
    (!stop || stop.code === "EGO_MCP_OUTCOME_UNKNOWN") &&
    !thrown &&
    controlChange === "handed_off"
  )
    return { kind: "handed_off" };
  // Native manual_takeover is also used after handOff(). A bare ownership
  // change cannot tell us who initiated the transfer.
  if (stop?.reason === "manual_takeover") {
    if (previous === "active" && controlChange !== "handed_off")
      return { kind: "taken_over" };
  } else if (stop?.reason) {
    return { kind: "prompt", reason: stop.reason };
  }
  return { kind: "user_control" };
}

export function taskResult(thrown: boolean) {
  if (lostControl && !hardStop())
    buildEgoError({ error_code: "EGO_TASK_SPACE_USER_IN_CONTROL" });
  const status = binding && roundSpaceStatus(binding.id);
  const unfinished = creating || finishing || resolving;
  const previous = binding?.state;
  const needsReset =
    !!status?.tabsUnavailable &&
    previous === "active" &&
    !thrown &&
    !unfinished &&
    !hardStop() &&
    !controlChange;
  if (
    !needsReset &&
    binding &&
    binding.state !== "finished" &&
    binding.state !== "pending"
  ) {
    // The native handoff can be acknowledged even when a different
    // operation (such as resetting the download path) remains unconfirmed.
    if (controlChange !== "handed_off")
      binding.state = observedState(status?.state, unfinished);
  }
  const control = controlEvent(previous, thrown);
  // The round-end ownership read may be the first verified handback.
  if (control?.kind === "returned") resumeMcpStreams();
  if (binding?.state === "user_control" || binding?.state === "invalid") {
    buildEgoError({
      error_code:
        binding.state === "user_control"
          ? "EGO_TASK_SPACE_USER_IN_CONTROL"
          : "EGO_TASK_SPACE_INACTIVE",
    });
  }
  const uncertain =
    unfinished || binding?.state === "pending" || binding?.state === "unknown";
  const notices = peekUnhandledPageNotices();
  const pages = (status?.pages ?? []).map(
    ({ label, title, active, openedBy, targetId }) => ({
      label,
      title,
      active,
      openedBy,
      openerLabel: notices.find(
        (notice) =>
          notice.spaceId === binding.id && notice.targetId === targetId,
      )?.openerLabel,
    }),
  );
  return {
    task: binding ? { ...binding } : null,
    pages,
    control,
    uncertain,
    needsReset,
  };
}
