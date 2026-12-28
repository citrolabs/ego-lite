import { AsyncLocalStorage } from "node:async_hooks";

// Timers and promise continuations keep the turn that scheduled them. A saved
// helper, in contrast, runs in the turn that calls it.
export const sessionTurn = new AsyncLocalStorage<AbortController>();

export function stopTurn(turn = sessionTurn.getStore()): void {
  if (!turn || turn.signal.aborted) return;
  turn.abort(
    Object.assign(new Error("Turn stopped. The user controls a task space."), {
      error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
    }),
  );
}

export function checkTurn(): void {
  sessionTurn.getStore()?.signal.throwIfAborted();
}
