import { AsyncLocalStorage } from "node:async_hooks";
import { throwIfAmbientAborted } from "./plugin-hooks.js";

/** Private to one embedded Node Runtime. The native script id is local to it. */
let enabled = false;
let current: number | undefined;
const owner = new AsyncLocalStorage<number>();

export function isMcpMode(): boolean {
  return enabled;
}

export function setMcpMode(value: boolean): void {
  enabled = value;
}

/** The host emits script-start synchronously on the stack that runs the program. */
export function enterMcpRound(id: number): void {
  current = id;
  owner.enterWith(id);
}

export function leaveMcpRound(): void {
  current = undefined;
}

export function isCurrentRound(): boolean {
  return !enabled || (current !== undefined && owner.getStore() === current);
}

// Native event callbacks can arrive outside the originating JS async stack.
export function isStaleRound(): boolean {
  return (
    enabled &&
    (current === undefined ||
      (owner.getStore() !== undefined && owner.getStore() !== current))
  );
}

export function assertCurrentRound(): void {
  if (!isCurrentRound()) throw new Error("This SDK round has ended.");
}

export function canRetryTabRead(): boolean {
  return enabled && !!guard?.canRetryTabRead() && !mcpUserInControl();
}

type TaskGuard = {
  canRetryTabRead(): boolean;
  userInControl(): boolean;
  lostControl(): void;
  select(spaceId: number): Promise<void>;
  handOff(): void;
  finishing(spaceId: number, completed: boolean): void;
};
let guard: TaskGuard | undefined;

export function setMcpTaskGuard(value: TaskGuard): void {
  guard = value;
}

/** Includes an explicit handoff, even if the browser returns control immediately. */
export function mcpUserInControl(): boolean {
  return enabled && !!guard?.userInControl();
}

/** A CDP send can report a takeover before the native reason probe replies. */
export function mcpLostControl(): void {
  if (enabled && !isStaleRound()) guard?.lostControl();
}

/** Only the MCP binding may select a native space in this mode. */
export async function checkMcpSpace(spaceId: number): Promise<void> {
  if (!enabled) return;
  if (!guard || isStaleRound()) throw new Error("No current MCP task.");
  if (cleanupFailed)
    throw new Error("The previous SDK cleanup was not confirmed.");
  await guard.select(spaceId);
}

export function mcpFinishing(spaceId: number, completed: boolean): void {
  if (enabled && isCurrentRound()) guard?.finishing(spaceId, completed);
}

/** Fast check for business operations, including helpers outside a native lease.
 * Keep the stop record separate: catching this rejection must not turn a
 * successful handoff into a takeover or interfere with SDK cleanup. */
export function assertMcpOperation(): void {
  if (!enabled) return;
  assertCurrentRound();
  throwIfAmbientAborted();
  if (mcpUserInControl())
    throw Object.assign(
      new Error(
        "Browser actions are paused. End this round and wait for control to return.",
      ),
      {
        error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
      },
    );
}

export function mcpHandOff(): void {
  if (enabled && isCurrentRound()) guard?.handOff();
}

// Preserve pages opened while the user controlled the task, including an
// external takeover for which the SDK never called task.handOff().
let userBoundary: number | undefined;

export function markMcpUserBoundary(spaceId: number): void {
  userBoundary = spaceId;
}

export function atMcpUserBoundary(spaceId: number): boolean {
  return enabled && userBoundary === spaceId;
}

export function clearMcpUserBoundary(spaceId: number): void {
  if (userBoundary === spaceId && !isStaleRound()) userBoundary = undefined;
}

// An unconfirmed input/interception release makes further input unsafe.
// This flag belongs to the Runtime. A new program cannot clear it.
let cleanupFailed = false;

export function markMcpCleanupFailure(): void {
  if (enabled && !isStaleRound()) cleanupFailed = true;
}

export function mcpCleanupFailed(): boolean {
  return enabled && cleanupFailed;
}
