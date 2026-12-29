/**
 * Shared handling for ego-binding errors.
 *
 * Browser-side failures expose two signals (see the EgoBindings JS API):
 *   - human-readable text (`error` on resolved results, `message` on rejected
 *     Errors), and
 *   - a stable `error_code` such as EGO_TASK_SPACE_USER_IN_CONTROL.
 *
 * The code is the durable contract; the wording can drift between builds. Branch
 * on the code (isEgoUserControlError), not on the message. EGO_ERROR_MESSAGES is
 * where ego-browser owns its wording for the few codes an agent must act on; every
 * other code (and any unknown future code) defers to the native error message.
 *
 * Single source of truth — error handling was previously duplicated across
 * helpers.ts and driver/nav.ts.
 */

import { markHardStop } from "./output-sink.js";
import {
  checkTurn,
  gateSpaceProvider,
  isMcpFinishedWithKept,
  isMcpTurn,
  sessionTurn,
  stopIfTaskEnded,
  stopTurn,
} from "./session-turn.js";
import { throwIfAmbientAborted } from "./plugin-hooks.js";

/** Stable error codes emitted by the native ego bindings. */
export const EGO_ERROR_CODES = [
  "EGO_BROWSER_UNAVAILABLE",
  "EGO_CDP_CHANNEL_UNAVAILABLE",
  "EGO_CDP_SEND_FAILED",
  "EGO_INVALID_ARGUMENT",
  "EGO_INVALID_RESULT_PAYLOAD",
  "EGO_OPERATION_FAILED",
  "EGO_RESULT_CONVERSION_FAILED",
  "EGO_SNAPSHOT_FAILED",
  "EGO_TASK_HOST_DISCONNECTED",
  "EGO_TASK_SPACE_INACTIVE",
  "EGO_TASK_SPACE_NAME_IN_USE",
  "EGO_TASK_SPACE_NOT_FOUND",
  "EGO_TASK_SPACE_NOT_SELECTED",
  "EGO_TASK_SPACE_UNAVAILABLE",
  "EGO_TASK_SPACE_USER_IN_CONTROL",
  "EGO_WEB_CONTENTS_UNAVAILABLE",
] as const;

export type EgoErrorCode = (typeof EGO_ERROR_CODES)[number];

export function mcpTakeOverGuidance(id?: number): string {
  return `Use takeOverTaskSpace(${id ?? "nameOrId"}) only if the user explicitly asks you to take over or continue here. Questions about progress or results don't count.`;
}

function inactiveSpaceGuidance(target?: number | "ambiguous"): string {
  if (isMcpTurn()) {
    if (target === undefined)
      return "No active task could be verified. Check listTaskSpaces() before continuing.";
    if (
      typeof target === "number" &&
      !sessionTurn.getStore()?.observedTasks?.has(target)
    ) {
      if (isMcpFinishedWithKept(target)) {
        return `Workspace ${target} was finished earlier with kept Pages. To continue this goal, inspect or update those Pages, or close them once the user is done viewing, call takeOverTaskSpace(${target}) (then refresh page handles and call finish({ keep: [] }) when done) — do not open a duplicate workspace. Questions about progress or results alone do not need the browser.`;
      }
      return `This workspace belongs to the user (or was stopped earlier). Use takeOverTaskSpace(${target}) only if the user explicitly asks you to take over, continue here, or close its Pages — never open a duplicate workspace for the same task. Questions about progress or results don't count. After Stop, wait for fresh authorization.`;
    }
    return "This task is no longer active. Do not retry. A new task requires fresh authorization.";
  }
  return [
    "This task space is no longer assigned to the agent. The task ended through task.finish() or by the user.",
    "This is a hard stop. Do not retry, take ownership back on your own, or create another space to continue. takeOverTaskSpace() cannot resume an ended task.",
    "A question about progress or results is not permission to resume. Answer from what you already know without using the browser.",
    target === "ambiguous"
      ? "Multiple spaces match. Only if the user has since explicitly asked you to continue or close this task, check listTaskSpaces() for the intended id. If unsure, ask the user."
      : `Only if the user has since explicitly asked you to continue or close this task, use claimTaskSpace(${target ?? "name"}) in a new round.`,
  ].join("\n");
}

/**
 * Codes whose wording ego-browser owns. A listed code returns an id-less
 * message instead of the native error message — reserved for the two business signals
 * an agent must react to, not just report. Every other code is absent here and defers
 * to the native error message (and any unknown future code does too), which is more
 * specific than any static line.
 */
const EGO_ERROR_MESSAGES: Partial<Record<EgoErrorCode, string>> = {
  // The native code does not say who ended the task or moved control: the
  // agent's own task.finish() / task.handOff() produce the same codes as user
  // actions in the browser. Keep this wording neutral about the cause.
  get EGO_TASK_SPACE_INACTIVE() {
    return inactiveSpaceGuidance();
  },
  EGO_TASK_SPACE_USER_IN_CONTROL: [
    "Control of this task space is with the user, either through task.handOff() or a takeover in the browser, so browser commands are paused.",
    "This is a hard stop, not an obstacle to route around — do not retry and do not take control back on your own.",
    "Wait until the user explicitly asks you to continue, then take control back and resume:",
    "  const task = await takeOverTaskSpace(name)",
    "",
    `Offer the user choices like "Continue" or "Finish task" if your harness supports it; otherwise tell them: "You now control this task space. Reply 'continue' when ready and I will resume."`,
  ].join("\n"),
};

const USER_CONTROL_GUIDANCE =
  EGO_ERROR_MESSAGES.EGO_TASK_SPACE_USER_IN_CONTROL as string;

const USER_CONTROL_REASON_MESSAGES = Object.freeze({
  notifications: permissionPrompt("notifications"),
  location: permissionPrompt("location access"),
  camera: permissionPrompt("camera access"),
  microphone: permissionPrompt("microphone access"),
  pan_tilt_zoom_microphone: permissionPrompt(
    "camera control and microphone access",
  ),
  midi: permissionPrompt("MIDI device access"),
  bluetooth: "A browser device chooser for Bluetooth has appeared.",
  usb: "A browser device chooser for USB has appeared.",
  serial: "A browser port chooser for serial access has appeared.",
  hid: "A browser device chooser for HID has appeared.",
  protocol_handler: permissionPrompt("protocol handler registration"),
  clipboard: permissionPrompt("clipboard access"),
  local_network_access: permissionPrompt("local network access"),
  storage_access: permissionPrompt("storage access"),
  window_management: permissionPrompt("window management"),
  local_fonts: permissionPrompt("local font access"),
  permission_prompt:
    "A browser permission prompt or device chooser has appeared.",
  proxy_auth:
    "A proxy sign-in prompt has appeared (the proxy needs a username and password).",
});

function permissionPrompt(access: string): string {
  return `A browser permission prompt for ${access} has appeared.`;
}

function userPromptGuidance(firstLine: string): string {
  return [
    firstLine,
    "The user now controls this task space. Wait for the user to handle the prompt.",
    "Resume only after the user confirms, using takeOverTaskSpace(name).",
  ].join("\n");
}

/** Type guard for codes this build knows about. */
export function isEgoErrorCode(value: unknown): value is EgoErrorCode {
  return (
    typeof value === "string" &&
    (EGO_ERROR_CODES as readonly string[]).includes(value)
  );
}

/**
 * Pull the stable error_code out of any ego error shape: resolved
 * `{ error, error_code }` objects, rejected/thrown Errors carrying `.error_code`,
 * or a bare known code string. Returns the raw code (which may be one this build
 * does not know about yet) or undefined when none is present.
 */
export function egoErrorCode(err: unknown): string | undefined {
  if (typeof err === "string") {
    return isEgoErrorCode(err) ? err : undefined;
  }
  if (err && typeof err === "object") {
    const code = (err as Record<string, unknown>).error_code;
    if (typeof code === "string" && code) return code;
  }
  return undefined;
}

/**
 * Resolve any ego error into a stable `{ code, message }` pair.
 *
 * For a code ego-browser owns wording for, `message` is that owned wording.
 * Otherwise (a code not owned here, or an unknown future code) it falls back to
 * the native error message the binding returned, then the bare code, then a
 * generic string. `code` is the stable classifier and may be undefined.
 */
export function resolveEgoError(err: unknown): {
  code?: string;
  message: string;
} {
  const code = egoErrorCode(err);
  const message =
    (code === "EGO_TASK_SPACE_USER_IN_CONTROL"
      ? resolveUserControlMessage(err)
      : isEgoErrorCode(code)
        ? EGO_ERROR_MESSAGES[code]
        : undefined) ??
    nativeErrorText(err) ??
    code ??
    "Unknown ego error";
  return { code, message };
}

function resolveUserControlMessage(err: unknown): string {
  const nativeText = nativeErrorText(err);
  const prompt =
    nativeText && Object.hasOwn(USER_CONTROL_REASON_MESSAGES, nativeText)
      ? USER_CONTROL_REASON_MESSAGES[
          nativeText as keyof typeof USER_CONTROL_REASON_MESSAGES
        ]
      : undefined;
  if (isMcpTurn()) {
    return `${prompt ?? "The user controls this workspace."} Wait for Return to agent. ${mcpTakeOverGuidance()}`;
  }
  return prompt ? userPromptGuidance(prompt) : USER_CONTROL_GUIDANCE;
}

/** Whether an ego error means the task is currently under user control. */
export function isEgoUserControlError(err: unknown): boolean {
  return egoErrorCode(err) === "EGO_TASK_SPACE_USER_IN_CONTROL";
}

/**
 * Probe control without turning the expected user-control response into a hard
 * stop. Ego bindings can report failures either by rejecting or by resolving an
 * `{ error, error_code }` object, so both paths must be inspected here.
 */
export async function probeAgentControl(
  invokeSnapshot: () => unknown | Promise<unknown>,
): Promise<boolean> {
  checkTurn();
  let result: unknown;
  try {
    result = await invokeSnapshot();
  } catch (error) {
    if (isEgoUserControlError(error)) return false;
    if (isMcpTurn() && egoErrorCode(error) === "EGO_TASK_SPACE_INACTIVE")
      throw buildEgoError(error);
    throw error;
  }
  if (isResolvedEgoError(result)) {
    if (isEgoUserControlError(result)) return false;
    throw buildEgoError(result);
  }
  return true;
}

function isResolvedEgoError(
  value: unknown,
): value is { error: unknown; error_code?: unknown } {
  return (
    value !== null &&
    typeof value === "object" &&
    "error" in value &&
    (value as { error?: unknown }).error != null
  );
}

/**
 * Codes that halt the whole agent task rather than mark a routable obstacle: a task
 * space the user has taken back, or one that is inactive / not assigned to this agent.
 * Both require the user to explicitly hand control back before work can resume.
 */
function isEgoHardStopCode(code: string | undefined): boolean {
  return (
    code === "EGO_TASK_SPACE_USER_IN_CONTROL" ||
    code === "EGO_TASK_SPACE_INACTIVE"
  );
}

/**
 * Build an Error carrying the resolved message and stable error_code from any ego
 * error shape. `op`, when given, prefixes the message with the failing operation.
 * Shared by invokeEgo and the CDP-send failure path so every ego failure surfaces
 * an identical Error shape.
 */
export function buildEgoError(
  err: unknown,
  op?: string,
  target?: number | "ambiguous",
): Error & { error_code?: string } {
  const { code, message: resolved } = resolveEgoError(err);
  const message =
    code === "EGO_TASK_SPACE_INACTIVE" && target !== undefined
      ? inactiveSpaceGuidance(target)
      : resolved;
  if (isEgoHardStopCode(code)) {
    const spaceId =
      target === "ambiguous" ? undefined : (target ?? gateSpaceProvider());
    if (code === "EGO_TASK_SPACE_USER_IN_CONTROL") stopTurn(spaceId);
    else {
      const ended = stopIfTaskEnded(spaceId);
      if (ended) return ended;
    }
    // buildEgoError is the single birthplace of every ego error — invokeEgo and the
    // CDP-send failure path both route through it — so recording the hard stop here
    // catches it even when the agent's own try/catch later swallows the thrown Error.
    // The op-less owned message is the one the agent should see, regardless of which
    // operation surfaced it.
    markHardStop(message);
  }
  const error: Error & { error_code?: string } = new Error(
    op ? `${op}: ${message}` : message,
  );
  if (code) error.error_code = code;
  return error;
}

/**
 * Invoke a native binding and normalize synchronous throws, rejected Promises, and
 * resolved `{ error, error_code }` objects. Control-wait probes intentionally bypass
 * this helper because observing user control is their expected result, not a hard stop.
 */
export async function invokeEgo<T>(
  op: string,
  invoke: () => T | Promise<T>,
  spaceId?: number,
): Promise<T> {
  throwIfAmbientAborted();
  checkTurn();
  let result: T;
  try {
    result = await invoke();
  } catch (error) {
    throw buildEgoError(error, op, isMcpTurn() ? spaceId : undefined);
  }
  if (
    result &&
    typeof result === "object" &&
    "error" in result &&
    result.error != null
  ) {
    throw buildEgoError(result, op, isMcpTurn() ? spaceId : undefined);
  }
  return result;
}

/**
 * The native error message from any ego error shape — the binding's runtime
 * `error`/`message` text (dynamic, may vary across builds). Ignores bare codes.
 */
function nativeErrorText(err: unknown): string | undefined {
  if (typeof err === "string") {
    return isEgoErrorCode(err) ? undefined : err;
  }
  if (err && typeof err === "object") {
    const obj = err as Record<string, unknown>;
    if (obj.error != null) return formatEgoError(obj.error);
    if (typeof obj.message === "string" && obj.message) return obj.message;
  }
  return undefined;
}

export function formatEgoError(err: unknown): string {
  if (err == null) return String(err);
  if (typeof err === "string") return err;
  if (typeof err === "object") {
    const obj = err as Record<string, unknown>;
    if (typeof obj.message === "string") return obj.message;
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}
