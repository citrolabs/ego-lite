import { AsyncLocalStorage } from "node:async_hooks";

// Timers and promise continuations keep the turn that scheduled them. A saved
// helper, in contrast, runs in the turn that calls it.
export type SessionTurn = AbortController & {
  mcpRequestId?: string;
  observedTasks?: Set<number>;
};
export const sessionTurn = new AsyncLocalStorage<SessionTurn>();

export function isMcpTurn(): boolean {
  return sessionTurn.getStore()?.mcpRequestId !== undefined;
}

// Temporary until nodejs --session passes mcpRequestId on ego:script-start.
// Then delete this adapter and the matching MCP source header. The host emits
// start synchronously, before evaluating the original (unwrapped) source.
export function installMcpRequestAdapter(): () => string | undefined {
  const host = globalThis as {
    __egoEvaluateProgram?: (file: string, source: string) => unknown;
  };
  const evaluate = host.__egoEvaluateProgram;
  let requestId: string | undefined;
  if (evaluate) {
    host.__egoEvaluateProgram = (file, source) => {
      const header = /^#!ego-js-repl-v1 ([0-9a-f]{32})\n/.exec(source);
      if (!header) return evaluate(file, source);
      requestId = header[1];
      try {
        return evaluate(file, source.slice(header[0].length));
      } finally {
        requestId = undefined;
      }
    };
  }
  return () => requestId;
}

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
