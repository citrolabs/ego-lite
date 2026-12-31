import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { setOverrides, state } from "./state.js";
import { readTaskSpaces } from "./browser-runtime.js";
import {
  buildEgoError,
  invokeEgo,
  mcpTakeOverGuidance,
  probeAgentControl,
} from "./ego-errors.js";
import {
  clearMcpFinishedWithKept,
  isMcpFinishedWithKept,
  isMcpTurn,
  sessionTurn,
} from "./session-turn.js";
import { help as helpRuntime, formatHelp, mcpHelp } from "./help-runtime.js";
import { validatePublicApiOptions } from "./public-api-schema.js";
import { createStaleEgoBrowserGuard } from "./skill-migration.js";
import { bufferOutput } from "./output-sink.js";
import { hasOtherRoundTask, observeRoundOwnership } from "./round-status.js";
import { cdp, decodeUnserializableJsValue, js } from "./cdp-eval.js";
import * as pointer from "./driver/pointer.js";
import * as keyboard from "./driver/keyboard.js";
import * as nav from "./driver/nav.js";
import * as observe from "./driver/observe.js";
import * as waits from "./driver/waits.js";
import * as files from "./driver/files.js";
import { browserFetch, serverFetch } from "./http.js";
import {
  captureTaskSpaceUserBoundary,
  createTaskSpaceHandle,
  initializeTaskSpaceHandle,
  touchTaskSpaceForRound,
  rollbackCreatedTaskSpace,
} from "./page-model.js";
import { installPluginRuntime, pluginHelpers } from "./plugins/api.js";

export { NAME } from "./state.js";
export { cdp, js } from "./cdp-eval.js";
export {
  click,
  doubleClick,
  hover,
  dragMouse,
  scroll,
  scrollBy,
  scrollToBottomUntil,
} from "./driver/pointer.js";
export {
  pressKey,
  typeText,
  fillInput,
  dispatchKey,
} from "./driver/keyboard.js";
export {
  INTERNAL_URL_PREFIXES,
  pageInfo,
  listTabs,
  currentTab,
  switchTab,
  openOrReuseTab,
  closeTab,
  gotoUrl,
  gotoAndWait,
  ensureRealTab,
  iframeTarget,
} from "./driver/nav.js";
export {
  snapshot,
  snapshotRaw,
  snapshotText,
  captureScreenshot,
  elementCenter,
  drainEvents,
} from "./driver/observe.js";
export {
  wait,
  waitForLoad,
  waitForElement,
  waitForNetworkIdle,
} from "./driver/waits.js";
export { uploadFile } from "./driver/files.js";
export { browserFetch, serverFetch } from "./http.js";
// The gated helpers, as in helperContext(): each checks the browser's site
// plugins switch first (plugins/feature.ts).
export const {
  plugins,
  installPlugin,
  updatePlugin,
  removePlugin,
  runPluginMaintenance,
} = pluginHelpers;

/**
 * List Agent-owned and user-owned spaces exposed by ego lite.
 * Use the numeric id as the stable locator; display names may be duplicated.
 * @returns {Promise<Array<{taskId:string,id:number,name:string,createdBy?:string,ownership?:string,profileId?:string,profileName?:string,recentTabTitles?:string[]}>>}
 */
export async function listTaskSpaces() {
  const spaces = await readTaskSpaces();
  observeRoundOwnership(spaces);
  return spaces.map(normalizeTaskSpace).filter(Boolean);
}

/**
 * List browser profiles that may be selected when creating a task space.
 * Profile ids are stable locators; display names are not guaranteed unique.
 * @returns {Promise<Array<{id:string,name:string,isDefault:boolean}>>}
 */
export async function profiles() {
  const ego = globalThis.ego;
  if (!ego || typeof ego.listProfiles !== "function") {
    throw new Error("profiles requires ego.listProfiles");
  }
  const result = await invokeEgo("profiles", () => ego.listProfiles());
  if (
    !Array.isArray(result?.profiles) ||
    !result.profiles.every(
      (profile) =>
        profile &&
        typeof profile.id === "string" &&
        profile.id.length > 0 &&
        typeof profile.name === "string" &&
        typeof profile.isDefault === "boolean",
    )
  ) {
    throw new Error("profiles expected entries with id, name, and isDefault");
  }
  return result.profiles;
}

/*
 * Task space ownership policy (`ownership`: "agent" | "agentDelegatedToUser" | "user").
 * "agent" and "agentDelegatedToUser" are both agent-owned (see isAgentOwned) — the
 * latter is the agent's own space with control temporarily handed to the user
 * (handoff or GUI takeover). The user-control boundary is enforced at the native
 * bridge when real commands run, not here. The rows below describe what each helper
 * does when the target space is user-owned (a space that does not exist throws
 * EGO_TASK_SPACE_NOT_FOUND from every helper that looks one up):
 *
 *   createTaskSpace                     -> existing name throws EGO_TASK_SPACE_NAME_IN_USE
 *                                          (never reuses or takes over an existing space)
 *   useTaskSpace                        -> user-owned space throws EGO_TASK_SPACE_INACTIVE
 *   taskSpace / useOrCreateTaskSpace    -> (deprecated compat) by name: throws EGO_TASK_SPACE_NAME_IN_USE;
 *                                          by id: selects it unclaimed (user-control error surfaces)
 *   switchTaskSpace                     -> throws (agent-owned only)
 *   claimTaskSpace                      -> claims it (ownership transfers to the agent), then selects it
 *   handOffTaskSpace                    -> skipped, resolves { done: false, skipped: "user-owned" }
 *   completeTaskSpace { keep: true }    -> skipped, resolves { done: false, skipped: "user-owned" }
 *   completeTaskSpace { keep: false }   -> claims it, then closes it
 *   takeOverTaskSpace                   -> MCP claims by id; CLI resumes an existing task only
 *   waitForAgentControl                 -> no ownership check (operates as-is)
 *
 * Keep this table in sync with the one in skill-body/SKILL.md.
 */

/**
 * Whether the agent owns the space. "agentDelegatedToUser" is still agent-owned —
 * the agent created it but control is temporarily with the user (handoff / GUI
 * takeover). Selecting such a space is fine; the user-control boundary is enforced
 * separately at the native bridge when real commands run.
 * @param {string|undefined} ownership
 * @returns {boolean}
 */
function isAgentOwned(ownership) {
  return ownership === "agent" || ownership === "agentDelegatedToUser";
}

/**
 * Select an existing task space by id/name for the current Node invocation.
 * @param {string|number} nameOrId Task space id or name.
 * @returns {Promise<{taskId:string,id:number,name:string,createdBy?:string,ownership?:string,recentTabTitles?:string[]}>}
 */
export async function switchTaskSpace(nameOrId) {
  const ego = globalThis.ego;
  if (!ego || typeof ego.useTaskSpace !== "function") {
    throw new Error("switchTaskSpace requires ego.useTaskSpace");
  }
  const space = await findTaskSpace(nameOrId, "switchTaskSpace");
  if (!isAgentOwned(space.ownership)) {
    throw new Error(
      `switchTaskSpace requires an agent-owned task space, got ownership ${JSON.stringify(space.ownership)}`,
    );
  }
  return selectTaskSpace(ego, space, "switchTaskSpace");
}

/**
 * Create an agent-owned task space and select it for the current Node invocation.
 * @param {string} name Task space name.
 * @param {string} [profileId] Profile id returned by profiles().
 * @returns {Promise<{taskId:string,id:number,name:string,createdBy?:string,ownership?:string,recentTabTitles?:string[]}>}
 */
export async function newTaskSpace(name, profileId?: string) {
  assertTaskSpaceName("newTaskSpace", name);
  if (hasOtherRoundTask()) await listTaskSpaces();
  return (await createTaskSpaceResolution(name, profileId)).descriptor;
}

async function createTaskSpaceResolution(
  name,
  profileId?: string,
  options: { select?: boolean; op?: string } = {},
) {
  const op = options.op ?? "newTaskSpace";
  const ego = globalThis.ego;
  if (!ego || typeof ego.createTaskSpace !== "function") {
    throw new Error(`${op} requires ego.createTaskSpace`);
  }
  // Do not pass an explicit undefined: older native bindings reject extra
  // arguments, while newer builds accept profileId as the second argument.
  const created = normalizeTaskSpace(
    await invokeEgo(op, () =>
      profileId === undefined
        ? ego.createTaskSpace(name)
        : ego.createTaskSpace(name, profileId),
    ),
  );
  if (!created) {
    throw new Error(`${op} returned an invalid task space`);
  }
  taskSpaceNumericId(created, op);
  clearMcpFinishedWithKept(created.id);
  // The native create response currently omits ownership on some ego lite
  // builds. Creation through this Agent API is itself authoritative.
  const createdByAgent = {
    ...created,
    ownership: created.ownership || "agent",
  };
  const descriptor =
    options.select === false
      ? createdByAgent
      : await selectTaskSpace(ego, createdByAgent, op);
  return {
    descriptor,
    created: true,
  };
}

/**
 * Use an existing agent-owned task space, or create it when missing. A name held
 * by a user-owned space fails with EGO_TASK_SPACE_NAME_IN_USE; a user-owned space
 * passed by numeric id is selected but not claimed (the
 * EGO_TASK_SPACE_USER_IN_CONTROL error surfaces). Call claimTaskSpace(id) to take
 * ownership once the user asks.
 * @param {string|number} nameOrId Task space name or numeric id.
 * @returns {Promise<{taskId:string,id:number,name:string,createdBy?:string,ownership?:string,recentTabTitles?:string[]}>}
 */
export async function useOrCreateTaskSpace(nameOrId) {
  assertTaskSpaceLocator("useOrCreateTaskSpace", nameOrId);
  return (await resolveTaskSpace(nameOrId)).descriptor;
}

async function resolveTaskSpace(
  nameOrId,
  options: { select?: boolean; op?: string } = {},
) {
  const op = options.op ?? "useOrCreateTaskSpace";
  const spaces = await listTaskSpaces();
  const existing = findMatchingTaskSpace(spaces, nameOrId);
  if (!existing) {
    if (typeof nameOrId === "number") {
      throw taskSpaceNotFoundError(spaces, nameOrId, op);
    }
    return createTaskSpaceResolution(nameOrId, undefined, {
      select: options.select,
    });
  }
  if (isAgentOwned(existing.ownership)) {
    return {
      descriptor:
        options.select === false
          ? existing
          : await selectTaskSpace(
              globalThis.ego,
              existing,
              "useOrCreateTaskSpace",
            ),
      created: false,
    };
  }
  if (existing.ownership === "user") {
    // A name match on a user-owned space is a name collision, not the agent's
    // task: the user is not "in control" of something the agent started. Report
    // it the way native createTaskSpace reports a duplicate name.
    if (typeof nameOrId === "string" && existing.name === nameOrId) {
      throw buildEgoError(
        {
          error: [
            `A task space named ${JSON.stringify(nameOrId)} already exists and belongs to the user.`,
            userSpaceGuidance(nameOrId),
            "Otherwise use a different task space name.",
          ].join("\n"),
          error_code: "EGO_TASK_SPACE_NAME_IN_USE",
        },
        op,
      );
    }
    // Explicitly targeted by id: don't claim it here. Select it as-is; the user
    // stays in control, so EGO_TASK_SPACE_USER_IN_CONTROL surfaces (as
    // ego-browser's owned guidance, not the raw native text).
    return {
      descriptor:
        options.select === false
          ? existing
          : await selectTaskSpace(
              globalThis.ego,
              existing,
              "useOrCreateTaskSpace",
            ),
      created: false,
    };
  }
  throw new Error(
    `useOrCreateTaskSpace cannot use task space ${JSON.stringify(nameOrId)} with ownership ${JSON.stringify(existing.ownership)}`,
  );
}

function userSpaceGuidance(name: string) {
  return isMcpTurn()
    ? mcpTakeOverGuidance()
    : `Do not take it over on your own. Ask the user whether to work in it; only if they agree, call claimTaskSpace(${JSON.stringify(name)}).`;
}

/**
 * Create a new Agent-owned task space and return its v2 TaskSpace handle.
 * Starts with managed Page `p1`. Fails with EGO_TASK_SPACE_NAME_IN_USE if a
 * space with the same name already exists.
 * @param {string} name Task space name.
 * @param {{profileId?:string}} [options] Creation options.
 * @returns {Promise<import('./page-model.js').TaskSpace>}
 */
export async function createTaskSpace(
  name: string,
  options: { profileId?: string } = {},
) {
  assertTaskSpaceName("createTaskSpace", name);
  validatePublicApiOptions("createTaskSpace", options);
  const spaces = await listTaskSpaces();
  const existing = spaces.find((space) => space.name === name);
  if (existing) {
    if (isMcpTurn() && hasDuplicateName(spaces, name, existing.id)) {
      throw buildEgoError(
        {
          error_code: "EGO_TASK_SPACE_NAME_IN_USE",
          error: `${duplicateNameGuidance(name)} For new work, choose a different name.`,
        },
        "createTaskSpace",
      );
    }
    if (existing.ownership === "user") {
      if (
        isMcpTurn() &&
        Number.isSafeInteger(existing.id) &&
        isMcpFinishedWithKept(existing.id)
      ) {
        throw buildEgoError(
          {
            error: [
              `A workspace named ${JSON.stringify(name)} (id ${existing.id}) was finished earlier with kept Pages.`,
              `To continue this goal or close its kept Pages, call takeOverTaskSpace(${existing.id}) instead of opening a duplicate workspace. Questions about progress or results alone do not need the browser.`,
              "Otherwise choose a different workspace name for a genuinely new goal.",
            ].join("\n"),
            error_code: "EGO_TASK_SPACE_NAME_IN_USE",
          },
          "createTaskSpace",
        );
      }
      throw buildEgoError(
        {
          error: [
            `A task space named ${JSON.stringify(name)} already exists and belongs to the user.`,
            userSpaceGuidance(name),
            "Otherwise use a different task space name.",
          ].join("\n"),
          error_code: "EGO_TASK_SPACE_NAME_IN_USE",
        },
        "createTaskSpace",
      );
    }
    if (existing.ownership === "agentDelegatedToUser") {
      throw buildEgoError(
        {
          error: [
            `A task space named ${JSON.stringify(name)} already exists and is currently under the user's control.`,
            isMcpTurn()
              ? mcpTakeOverGuidance()
              : `Do not take it over on your own. Ask the user before calling takeOverTaskSpace(${JSON.stringify(name)}), or choose a different task space name.`,
          ].join("\n"),
          error_code: "EGO_TASK_SPACE_NAME_IN_USE",
        },
        "createTaskSpace",
      );
    }
    throw buildEgoError(
      {
        error: `A task space named ${JSON.stringify(name)} already exists. Call useTaskSpace(${JSON.stringify(name)}) to continue in it, or choose a different task space name.`,
        error_code: "EGO_TASK_SPACE_NAME_IN_USE",
      },
      "createTaskSpace",
    );
  }
  return initializeResolvedTaskSpace(
    await createTaskSpaceResolution(name, options.profileId, {
      select: false,
      op: "createTaskSpace",
    }),
  );
}

/**
 * Return the v2 TaskSpace handle for an existing Agent-owned task space.
 * Never creates a new space. Fails with EGO_TASK_SPACE_NOT_FOUND if missing.
 * @param {string|number} nameOrId Task space name or numeric id.
 * @returns {Promise<import('./page-model.js').TaskSpace>}
 */
export async function useTaskSpace(nameOrId: string | number, extra?: unknown) {
  assertTaskSpaceLocator("useTaskSpace", nameOrId);
  if (extra !== undefined) {
    throw new TypeError(
      "useTaskSpace takes only nameOrId; options such as profileId belong on createTaskSpace(name, { profileId })",
    );
  }
  const spaces = await listTaskSpaces();
  const existing = findMatchingTaskSpace(spaces, nameOrId);
  if (!existing) {
    throw taskSpaceNotFoundError(spaces, nameOrId, "useTaskSpace");
  }
  if (isAgentOwned(existing.ownership)) {
    clearMcpFinishedWithKept(existing.id);
    return initializeResolvedTaskSpace({
      descriptor: existing,
      created: false,
    });
  }
  if (existing.ownership === "user") {
    // The creator does not tell us who ended the task.
    const ambiguous = hasDuplicateName(spaces, nameOrId, existing.id);
    const id = Number.isSafeInteger(existing.id) ? existing.id : undefined;
    throw buildEgoError(
      { error_code: "EGO_TASK_SPACE_INACTIVE" },
      "useTaskSpace",
      ambiguous ? "ambiguous" : id,
    );
  }
  throw new Error(
    `useTaskSpace cannot use task space ${describeLocator(nameOrId)} with ownership ${JSON.stringify(existing.ownership)}`,
  );
}

/**
 * Return the v2 object handle for an existing task space, or create the space
 * when a string name does not exist.
 * @param {string|number} nameOrId Task space name or numeric id.
 * @param {{profileId?:string}} [options] Creation options for a new named space.
 * @returns {Promise<import('./page-model.js').TaskSpace>}
 */
export async function taskSpace(
  nameOrId,
  options: { profileId?: string } = {},
) {
  assertTaskSpaceLocator("taskSpace", nameOrId);
  validatePublicApiOptions("taskSpace", options);
  const { profileId } = options;
  if (profileId === undefined) {
    return initializeResolvedTaskSpace(
      await resolveTaskSpace(nameOrId, { select: false, op: "taskSpace" }),
    );
  }
  if (typeof nameOrId !== "string") {
    throw new TypeError(
      "taskSpace profileId can only be used with a new task-space name",
    );
  }
  const existing = findMatchingTaskSpace(await listTaskSpaces(), nameOrId);
  if (existing) {
    throw new Error(
      `taskSpace profileId only applies when creating a new task space; ${JSON.stringify(nameOrId)} already exists`,
    );
  }
  return initializeResolvedTaskSpace(
    await createTaskSpaceResolution(nameOrId, profileId, { select: false }),
  );
}

async function initializeResolvedTaskSpace(resolution) {
  const task = createTaskSpaceHandle(resolution.descriptor);
  if (!resolution.created) {
    await initializeTaskSpaceHandle(task);
    return task;
  }

  try {
    await initializeTaskSpaceHandle(task, { created: true });
    return task;
  } catch (error) {
    // A fresh space must not survive without its canonical p1 ledger entry.
    // Preserve the initialization error if native rollback is unavailable.
    await rollbackCreatedTaskSpace(task).catch(() => {});
    throw error;
  }
}

/**
 * Claim a user-owned task space (ownership transfers to the agent) and select it
 * for the current Node invocation. Resolves the space by id/name, claims it via
 * ego.claimTaskSpace, then selects it.
 * @param {string|number} nameOrId Task space id or name.
 * @returns {Promise<import('./page-model.js').TaskSpace>}
 */
export async function claimTaskSpace(nameOrId) {
  const space = await findTaskSpace(nameOrId, "claimTaskSpace");
  return claimTaskSpaceHandle(space, "claimTaskSpace");
}

async function claimTaskSpaceHandle(space, op: string) {
  const claimed = await claimResolvedTaskSpace(space, op);
  // The native claim response omits who created the space.
  return initializeAfterUserControl({ createdBy: space.createdBy, ...claimed });
}

async function initializeAfterUserControl(descriptor) {
  const task = createTaskSpaceHandle({ ...descriptor, ownership: "agent" });
  await captureTaskSpaceUserBoundary(task);
  await initializeTaskSpaceHandle(task);
  return task;
}

async function claimResolvedTaskSpace(space, op = "claimTaskSpace") {
  const ego = globalThis.ego;
  if (!ego || typeof ego.claimTaskSpace !== "function") {
    throw new Error(
      isMcpTurn()
        ? "This browser cannot take over a user workspace. Leave control with the user."
        : `${op} requires ego.claimTaskSpace`,
    );
  }
  const id = taskSpaceNumericId(space, op);
  if (
    space.ownership === "user" &&
    sessionTurn.getStore()?.observedTasks?.has(id)
  ) {
    throw buildEgoError({ error_code: "EGO_TASK_SPACE_INACTIVE" }, op, id);
  }
  const mcp = isMcpTurn();
  const claimed = normalizeTaskSpace(
    // MCP only needs the id. Passing a title from the listing could undo a
    // user's rename. The CLI also omits empty titles to preserve placeholders.
    await invokeEgo(op, () =>
      space.name && !mcp
        ? ego.claimTaskSpace(id, space.name)
        : ego.claimTaskSpace(id),
    ),
  );
  if (!claimed || (mcp && claimed.id !== id)) {
    throw new Error(`${op} returned an invalid task space`);
  }
  taskSpaceNumericId(claimed, op);
  clearMcpFinishedWithKept(id);
  return selectTaskSpace(ego, claimed, op);
}

async function selectTaskSpace(ego, space, op: string) {
  if (!ego || typeof ego.useTaskSpace !== "function") {
    throw new Error(`${op} requires ego.useTaskSpace`);
  }
  await invokeEgo(op, () => ego.useTaskSpace(taskSpaceNumericId(space, op)));
  return space;
}

async function selectTaskSpaceIfProvided(
  ego,
  nameOrId?: string | number,
  op = "taskSpace",
) {
  if (nameOrId === undefined) return;
  const match = await findTaskSpace(nameOrId, op);
  await selectTaskSpace(ego, match, op);
}

/**
 * Finish working on a task space. With `{ keep: true }` the page stays open
 * with the agent overlay dismissed so the user can review the result; with
 * `{ keep: false }` the task space is closed entirely.
 * User-owned spaces: `keep:true` is skipped (the user already has the page) and
 * resolves `{ done: false, skipped: "user-owned" }`; `keep:false` claims the
 * space first, then closes it.
 * @param {string|number} nameOrId Task space id or name.
 * @param {{ keep: boolean }} options Required. `keep:true` hands the page to the user; `keep:false` closes the space.
 * @returns {Promise<{done: boolean, skipped?: "user-owned"}>} `{ done: true }` when the space was completed or closed; `{ done: false, skipped: "user-owned" }` when nothing was done.
 */
export async function completeTaskSpace(
  nameOrId: string | number,
  options: { keep: boolean },
) {
  if (
    (typeof nameOrId !== "string" && typeof nameOrId !== "number") ||
    nameOrId === ""
  ) {
    throw new Error("completeTaskSpace requires a task space name or id");
  }
  if (!options || typeof options.keep !== "boolean") {
    throw new Error("completeTaskSpace requires { keep: boolean }");
  }
  const ego = globalThis.ego;
  if (!ego) {
    throw new Error("completeTaskSpace requires ego runtime");
  }
  const spaces = await listTaskSpaces();
  const match = findMatchingTaskSpace(spaces, nameOrId);
  if (!match) {
    throw taskSpaceNotFoundError(spaces, nameOrId, "completeTaskSpace");
  }
  if (options.keep) {
    if (match.ownership === "user") {
      return { done: false, skipped: "user-owned" as const };
    }
    await selectTaskSpace(ego, match, "completeTaskSpace");
    if (typeof ego.completeTaskSpace !== "function") {
      throw new Error("completeTaskSpace requires ego.completeTaskSpace");
    }
    await invokeEgo("completeTaskSpace", () => ego.completeTaskSpace());
  } else {
    if (match.ownership === "user") {
      await claimResolvedTaskSpace(match, "completeTaskSpace");
    } else {
      await selectTaskSpace(ego, match, "completeTaskSpace");
    }
    if (typeof ego.closeTaskSpace !== "function") {
      throw new Error("completeTaskSpace requires ego.closeTaskSpace");
    }
    await invokeEgo("completeTaskSpace", () => ego.closeTaskSpace());
  }
  return { done: true };
}

/**
 * Hand off a task space back to the user, hiding the agent overlay.
 * User-owned spaces are skipped (the user already controls them) and resolve
 * `{ done: false, skipped: "user-owned" }`.
 * @param {string|number} [nameOrId] Task space id or name. If provided, switches to that space first.
 * @returns {Promise<{done: boolean, skipped?: "user-owned"}>} `{ done: true }` when control was handed off; `{ done: false, skipped: "user-owned" }` when nothing was done.
 */
export async function handOffTaskSpace(nameOrId?: string | number) {
  const ego = globalThis.ego;
  if (!ego || typeof ego.handOffTaskSpace !== "function") {
    throw new Error("handOffTaskSpace requires ego.handOffTaskSpace");
  }
  if (nameOrId !== undefined) {
    const match = await findTaskSpace(nameOrId, "handOffTaskSpace");
    if (match.ownership === "user") {
      return { done: false, skipped: "user-owned" as const };
    }
    await selectTaskSpace(ego, match, "handOffTaskSpace");
  }
  await invokeEgo("handOffTaskSpace", () => ego.handOffTaskSpace());
  return { done: true };
}

/**
 * Take over a task space, showing the agent overlay to indicate work has resumed.
 * @param {string|number} [nameOrId] Task space id or name. If provided, switches to that space first.
 * @returns {Promise<import('./page-model.js').TaskSpace|void>} A TaskSpace when a name or id is provided; otherwise preserves the selected-space form's void result.
 */
export async function takeOverTaskSpace(nameOrId?: string | number) {
  const ego = globalThis.ego;
  const op = "takeOverTaskSpace";
  if (isMcpTurn()) {
    // Resolve once and resume by id. A failed resume must never fall back
    // to claiming a workspace that the user just stopped.
    const descriptor = await findTaskSpace(nameOrId, op);
    switch (descriptor.ownership) {
      case "user":
        return claimTaskSpaceHandle(descriptor, op);
      case "agent":
        clearMcpFinishedWithKept(descriptor.id);
        return initializeResolvedTaskSpace({ descriptor, created: false });
      case "agentDelegatedToUser": {
        const id = taskSpaceNumericId(descriptor, op);
        await invokeEgo(op, () => ego.takeOverTaskSpace(id), id);
        clearMcpFinishedWithKept(id);
        return initializeAfterUserControl(descriptor);
      }
      default:
        throw new Error(
          "Cannot verify workspace ownership. Check listTaskSpaces() before continuing.",
        );
    }
  }
  if (!ego || typeof ego.takeOverTaskSpace !== "function") {
    throw new Error("takeOverTaskSpace requires ego.takeOverTaskSpace");
  }
  let descriptor;
  if (nameOrId !== undefined) {
    descriptor = await findTaskSpace(nameOrId, op);
    await selectTaskSpace(ego, descriptor, op);
  }
  await invokeEgo(op, () => ego.takeOverTaskSpace());
  if (descriptor?.ownership === "agentDelegatedToUser") {
    return initializeAfterUserControl(descriptor);
  }
  if (descriptor) {
    const task = createTaskSpaceHandle({ ...descriptor, ownership: "agent" });
    // Repeatedly ensuring control over an already agent-controlled space is a
    // no-op, not a user interaction boundary. Only delegated spaces can have
    // gained tabs through user activity since the Agent last controlled them.
    touchTaskSpaceForRound(task);
    await initializeTaskSpaceHandle(task);
    return task;
  }
}

/**
 * Probe whether the agent currently holds control of the active task space.
 * Module-private; used by waitForAgentControl. Uses ego.snapshot, which
 * rejects under user-control (per ego-bindings spec) — a reliable
 * synchronous-error signal that raw CDP sends can't provide. Other rejections
 * (task not found, internal errors) propagate so the caller fails fast instead
 * of busy-looping until timeout.
 */
async function probeCurrentAgentControl() {
  const ego = globalThis.ego;
  if (!ego || typeof ego.snapshot !== "function") return false;
  return probeAgentControl(() => ego.snapshot({ maxResultLength: 1 }));
}

/**
 * Block until the agent regains control of the named task space.
 * Polls a harmless probe until it succeeds, or throws when the timeout
 * elapses. Read-only — does not call takeOverTaskSpace.
 * @param {string|number} nameOrId Task space id or name.
 * @param {{ interval?: number, timeout?: number }} [options] interval & timeout in seconds (default 20s / 600s).
 * @returns {Promise<void>}
 */
export async function waitForAgentControl(
  nameOrId: string | number,
  options: { interval?: number; timeout?: number } = {},
) {
  if (
    (typeof nameOrId !== "string" && typeof nameOrId !== "number") ||
    nameOrId === ""
  ) {
    throw new Error("waitForAgentControl requires a task space name or id");
  }
  const ego = globalThis.ego;
  if (!ego) {
    throw new Error("waitForAgentControl requires ego runtime");
  }
  await selectTaskSpaceIfProvided(ego, nameOrId, "waitForAgentControl");
  const interval = typeof options.interval === "number" ? options.interval : 20;
  const timeout = typeof options.timeout === "number" ? options.timeout : 600;
  const deadline = Date.now() + timeout * 1000;
  while (true) {
    if (await probeCurrentAgentControl()) return;
    if (Date.now() >= deadline) {
      throw new Error(`waitForAgentControl timed out after ${timeout}s`);
    }
    await waits.wait(interval);
  }
}

// `id` is the native locator. `name` and `taskId` are display values and are
// empty for a user Space that was never renamed, so they must not gate entries.
function normalizeTaskSpace(space) {
  if (space?.id === undefined || space?.id === null) {
    return null;
  }
  const name = space.name ?? space.taskId ?? "";
  const normalized = {
    ...space,
    taskId: space.taskId ?? name,
    name,
  };
  // TaskSpace handles, finish() receipts, and status headers expose `spaceId`.
  // Attach a non-enumerable alias so `s.spaceId` works without altering
  // Object.keys, JSON.stringify, or deep-equality output.
  if (
    typeof normalized.id === "number" &&
    Number.isFinite(normalized.id) &&
    !Object.hasOwn(normalized, "spaceId")
  ) {
    Object.defineProperty(normalized, "spaceId", {
      value: normalized.id,
      enumerable: false,
      configurable: true,
    });
  }
  return normalized;
}

function taskSpaceNumericId(space, op: string) {
  if (typeof space?.id !== "number" || !Number.isFinite(space.id)) {
    throw new Error(
      `${op} requires a numeric task space id, got ${JSON.stringify(space?.id)}`,
    );
  }
  return space.id;
}

async function findTaskSpace(nameOrId, op: string) {
  assertTaskSpaceLocator(op, nameOrId);
  const spaces = await listTaskSpaces();
  const match = findMatchingTaskSpace(spaces, nameOrId);
  if (!match) throw taskSpaceNotFoundError(spaces, nameOrId, op);
  return match;
}

// Every helper that looks a space up reports a missing one the same way. An
// agent that gets no code and no next step tends to create a new space, and the
// user's task then continues in the wrong one.
function taskSpaceNotFoundError(spaces, nameOrId, op: string) {
  const openNames = spaces
    .filter((space) => isAgentOwned(space.ownership) && space.name)
    .map((space) => JSON.stringify(space.name));
  const available =
    openNames.length > 0
      ? ` Open Agent task spaces: ${openNames.join(", ")}.`
      : "";
  const next =
    op === "useTaskSpace"
      ? "useTaskSpace() only opens an existing space."
      : "listTaskSpaces() returns every open space, including the user's.";
  return buildEgoError(
    {
      error:
        `Task space ${describeLocator(nameOrId)} was not found (it may have been closed or deleted).${available} ` +
        `${next} ` +
        "If the space disappeared mid-turn while you were actively operating it or its identity is uncertain, stop and ask the user. " +
        (isMcpTurn()
          ? "Check listTaskSpaces() first. If a workspace from an earlier turn was already closed (not in listTaskSpaces()), there is nothing left to close — for a new follow-up request, call createTaskSpace(name); otherwise do not switch to an unrelated existing workspace automatically."
          : "If you know the previous task closed the space, there is nothing left to close. For a new follow-up to that task, use createTaskSpace(name) if needed."),
      error_code: "EGO_TASK_SPACE_NOT_FOUND",
    },
    op,
  );
}

// Reject bad locators before any native call: an unmatched string name falls
// through to creating a space, so undefined must never reach that branch.
function assertTaskSpaceLocator(op: string, nameOrId: unknown) {
  if (typeof nameOrId === "number" && Number.isSafeInteger(nameOrId)) return;
  if (typeof nameOrId === "string" && nameOrId.trim() !== "") return;
  throw new TypeError(
    `${op} expects a task-space name (non-empty string) or numeric id, got ${describeLocator(nameOrId)}. ` +
      `listTaskSpaces() entries expose the numeric id as "id"; pass entry.id.`,
  );
}

function assertTaskSpaceName(op: string, name: unknown) {
  if (typeof name === "string" && name.trim() !== "") return;
  throw new TypeError(
    `${op} expects a non-empty task-space name, got ${describeLocator(name)}`,
  );
}

function describeLocator(value: unknown) {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || value == null) return String(value);
  return typeof value;
}

function matchesSpaceName(space, name: string) {
  return space.name === name || space.taskId === name;
}

function hasDuplicateName(spaces, nameOrId, id: number) {
  return (
    typeof nameOrId === "string" &&
    spaces.some((space) => space.id !== id && matchesSpaceName(space, nameOrId))
  );
}

function duplicateNameGuidance(name: string) {
  return `Multiple workspaces match ${JSON.stringify(name)}. Run console.log(await listTaskSpaces()) and use the intended numeric id.`;
}

function findMatchingTaskSpace(spaces, nameOrId) {
  if (typeof nameOrId === "number") {
    return spaces.find((space) => space.id === nameOrId);
  }
  const byName = spaces.find((space) => matchesSpaceName(space, nameOrId));
  if (byName) {
    if (isMcpTurn() && hasDuplicateName(spaces, nameOrId, byName.id)) {
      throw new Error(duplicateNameGuidance(nameOrId));
    }
    return byName;
  }
  if (/^\d+$/.test(nameOrId)) {
    const id = Number(nameOrId);
    if (Number.isFinite(id)) {
      return spaces.find((space) => space.id === id);
    }
  }
  return undefined;
}

export function helperContext(
  extra: any = {},
  {
    printHelp = (text: string) => bufferOutput(`${text}\n`),
  }: { printHelp?: (text: string) => void } = {},
) {
  const { newTab: _newTab, ...publicNav } = nav;
  const all = {
    ...pointer,
    ...keyboard,
    ...publicNav,
    ...observe,
    ...waits,
    ...files,
    cdp,
    js,
    serverFetch,
    browserFetch,
    profiles,
    listTaskSpaces,
    switchTaskSpace,
    newTaskSpace,
    createTaskSpace,
    useTaskSpace,
    taskSpace,
    useOrCreateTaskSpace,
    claimTaskSpace,
    completeTaskSpace,
    handOffTaskSpace,
    takeOverTaskSpace,
    waitForAgentControl,
    ...pluginHelpers,
    ...extra,
  };
  return {
    ...all,
    // The formal 1.3 Skill starts through egoBrowser.*. Keep a narrow guard so
    // stale conversations get a recovery instruction instead of a ReferenceError.
    egoBrowser: createStaleEgoBrowserGuard(),
    // CLI scripts can inspect the printed text. MCP only delivers it through the turn.
    help: (...names: string[]) => {
      if (isMcpTurn()) {
        printHelp(mcpHelp(names));
        return;
      }
      const result = helpRuntime(all, ...names);
      const text =
        typeof result === "string"
          ? result
          : Array.isArray(result)
            ? result.map(formatHelp).join("\n\n")
            : formatHelp(result);
      printHelp(text);
      return text;
    },
  };
}

export async function loadAgentHelpers() {
  const path = join(state.agentWorkspace(), "agent_helpers.js");
  if (!existsSync(path)) {
    return {};
  }
  const module = await import(`${pathToFileURL(path).href}?t=${Date.now()}`);
  const out: Record<string, any> = {};
  for (const [name, value] of Object.entries(module)) {
    if (!name.startsWith("_")) {
      out[name] = value;
    }
  }
  return out;
}

// Plugins receive the same helper set as an Agent script.
installPluginRuntime(() => helperContext());

export const __testing = { setOverrides, decodeUnserializableJsValue };
