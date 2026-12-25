import { randomBytes } from "node:crypto";
import { browserEgo, setMcpEventCapture } from "./browser-runtime.js";
import { buildEgoError, egoErrorCode, invokeEgo } from "./ego-errors.js";
import {
  assertCurrentRound,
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
  createTaskSpaceHandle,
  initializeTaskSpaceHandle,
  touchTaskSpaceForRound,
  type TaskSpace,
} from "./page-model.js";
import { roundSpaceStatus, type RoundSpaceState } from "./round-status.js";
import { throwIfAmbientAborted } from "./plugin-hooks.js";

type TaskOptions = { name?: string; profileId?: string };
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
let requested: TaskOptions | undefined;
let resolving: Promise<TaskSpace> | undefined;
let creating = false;
let finishing = false;
let lostControl = false;
// Keep events local to this round. The snapshot persists only ownership.
let controlChange: "handed_off" | "returned" | undefined;

function unavailable(message: string): Error {
  return Object.assign(new Error(message), {
    error_code: "EGO_MCP_OUTCOME_UNKNOWN",
    operation: "egoRepl.task",
  });
}

function assertCompatible({ name, profileId }: TaskOptions): void {
  if (
    (name && name !== binding?.name && name !== requested?.name) ||
    (profileId &&
      profileId !== binding?.profileId &&
      profileId !== requested?.profileId)
  ) {
    throw new Error(
      "This session already has a different task name or profile.",
    );
  }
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
    userInControl: () =>
      binding?.state === "user_control" || lostControl || !!hardStop(),
    lostControl() {
      lostControl = true;
      setMcpEventCapture(false);
      pauseMcpStreams();
      if (binding) markMcpUserBoundary(binding.id);
    },
    async select(spaceId) {
      if (
        spaceId !== binding?.id ||
        binding.state === "finished" ||
        finishing ||
        lostControl ||
        hardStop()
      ) {
        throw new Error("This session cannot operate that task.");
      }
      // A new native gate lease may start after a takeover in this program.
      await verifyOwnership(binding);
    },
    async probe(spaceId) {
      if (
        spaceId !== binding?.id ||
        binding.state === "finished" ||
        finishing ||
        lostControl ||
        hardStop()
      )
        throw new Error("The original task is unavailable.");
      return verifyOwnership(binding, true);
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
  const response = await invokeEgo("egoRepl.task", () =>
    browserEgo().listTaskSpaces(),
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
  const space = await readSpace(snapshot);
  throwIfAmbientAborted();
  if (isStaleRound()) throw new Error("This SDK round has ended.");
  if (lostControl || hardStop())
    throw new Error("The current task has stopped.");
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
      "egoRepl.task",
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
      "egoRepl.task",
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
  const base = name ?? `Ego ${suffix()}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const title = attempt === 0 ? base : `${base} · ${suffix()}`;
    creating = true;
    try {
      const result = await invokeEgo("egoRepl.task", () =>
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

async function resolveTask(options: TaskOptions): Promise<TaskSpace> {
  const created = !binding;
  const snapshot = binding ?? (await create(options));
  await verifyOwnership(snapshot);
  const task = handle ?? boundHandle(snapshot);
  await initializeTaskSpaceHandle(task, { created });
  throwIfAmbientAborted();
  assertCurrentRound();
  snapshot.state = "active";
  handle = task;
  touchTaskSpaceForRound(task);
  return task;
}

export async function mcpTask(options: TaskOptions = {}): Promise<TaskSpace> {
  assertCurrentRound();
  throwIfAmbientAborted();
  if (
    !options ||
    typeof options !== "object" ||
    Array.isArray(options) ||
    Object.keys(options).some((key) => key !== "name" && key !== "profileId")
  ) {
    throw new TypeError("egoRepl.task accepts only {name?, profileId?}.");
  }
  const { name, profileId } = options;
  for (const value of [name, profileId]) {
    if (value !== undefined && (typeof value !== "string" || !value.trim()))
      throw new TypeError("Task name and profileId must be non-empty strings.");
  }
  if (lostControl || hardStop() || finishing || binding?.state === "finished")
    throw new Error("The current task has stopped.");
  if (binding?.state === "user_control" && (name || profileId)) {
    throw buildEgoError(
      { error_code: "EGO_TASK_SPACE_USER_IN_CONTROL" },
      "egoRepl.task",
    );
  }
  if (binding || resolving) assertCompatible({ name, profileId });
  if (resolving) return resolving;
  if (
    creating ||
    (binding && binding.state !== "active" && binding.state !== "user_control")
  ) {
    throw unavailable(
      "The original task could not be verified. Stop and check the original operation.",
    );
  }
  if (!binding) requested = { name, profileId };
  resolving = resolveTask({ name, profileId });
  try {
    return await resolving;
  } finally {
    resolving = undefined;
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
  if (!stop && !thrown && controlChange === "handed_off")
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
  const unfinished = creating || finishing || !!resolving;
  const previous = binding?.state;
  if (binding && binding.state !== "finished" && binding.state !== "pending") {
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
  if (uncertain)
    markHardStop(
      "The task operation was not confirmed. Stop and verify the original run.",
      "EGO_MCP_OUTCOME_UNKNOWN",
    );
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
  return { task: binding ? { ...binding } : null, pages, control };
}
