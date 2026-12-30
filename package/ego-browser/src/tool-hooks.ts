/**
 * Late-bound links between the Page model and the tool runtime.
 *
 * The tool runtime needs the full helper context, which is assembled in
 * helpers.ts, and helpers.ts imports the Page model. Registering the runtime
 * here at load time keeps page-model.ts free of an import cycle.
 */

import { AsyncLocalStorage } from "node:async_hooks";

/** What `page.webmcp` does, provided by tools/page-tools.ts. */
export type PageToolsRuntime = {
  list(site: unknown): Promise<unknown[]>;
  call(
    page: unknown,
    task: unknown,
    site: unknown,
    name: unknown,
    input: unknown,
    options: unknown,
  ): Promise<unknown>;
  /** Names of the toolset tools that fit each tab URL, for the status line. */
  toolsetToolNames(urls: Array<string | undefined>): Promise<string[][]>;
};

let pageTools: PageToolsRuntime | undefined;

export function setPageToolsRuntime(next: PageToolsRuntime | undefined): void {
  pageTools = next;
}

export function pageToolsRuntime(): PageToolsRuntime {
  if (!pageTools) {
    throw new Error("tools are not available in this ego-browser build");
  }
  return pageTools;
}

/**
 * Toolset tool names for each tab URL, in the same order; none when the
 * runtime is not installed. Never rejects.
 */
export async function toolsetToolNamesFor(
  urls: Array<string | undefined>,
): Promise<string[][]> {
  if (!pageTools) return [];
  try {
    return await pageTools.toolsetToolNames(urls);
  } catch {
    // The status line is advisory and must never fail a round.
    return [];
  }
}

const ambientAbort = new AsyncLocalStorage<AbortSignal>();

/**
 * Run `fn` so that native operations it queues are cancelled when `signal`
 * aborts (a timed-out tool must not reach the browser later).
 */
export function runWithAbortSignal<T>(signal: AbortSignal, fn: () => T): T {
  return ambientAbort.run(signal, fn);
}

/** The abort signal of the code running now, if it set one. */
export function ambientAbortSignal(): AbortSignal | undefined {
  return ambientAbort.getStore();
}

/**
 * Throw when the code running now belongs to a cancelled tool. Called
 * before every browser command and native call, so a timed-out toolset's
 * in-flight work (activation, selector retries, input) stops at its next step
 * instead of acting after TIMEOUT was reported.
 */
export function throwIfAmbientAborted(): void {
  const signal = ambientAbort.getStore();
  if (signal?.aborted) throw signal.reason;
}

/**
 * Wait `ms` milliseconds, or reject at once when the code running now belongs
 * to a tool that is cancelled meanwhile. Operations hold the native
 * gate while they wait (a key held with { delay }, a settle pause), so a
 * plain timer would keep the caller's next Page action queued after TIMEOUT.
 */
export function abortableSleep(ms: number): Promise<void> {
  const signal = ambientAbort.getStore();
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Wait for shared work (a session attachment other callers also await), but
 * stop waiting when the code running now belongs to a tool that is
 * cancelled meanwhile. The work itself continues for the other callers. The
 * caller may hold the native gate while it waits, so without this a stalled
 * attachment kept every task space's next action queued after TIMEOUT.
 */
export function abortableWait<T>(promise: Promise<T>): Promise<T> {
  const signal = ambientAbort.getStore();
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

type AbortCleanup = () => unknown;
const abortCleanups = new WeakMap<AbortSignal, Set<AbortCleanup>>();
const cleanedUp = new WeakSet<AbortSignal>();

/**
 * Register how to undo browser state that code running under an ambient abort
 * signal set up and still owns, such as an armed file chooser or download
 * waiter. When that code ends, the toolset runtime awaits these cleanups
 * outside the cancelled context, so the caller's next wait does not find the
 * Page still claimed and the round does not end before the browser is reset.
 * Returns a function that unregisters the cleanup once the state is released.
 */
export function onAmbientCleanup(cleanup: AbortCleanup): () => void {
  const signal = ambientAbort.getStore();
  if (!signal) return () => {};
  // Registered after cleanup already ran: undo it right away.
  if (cleanedUp.has(signal)) {
    void runWithoutAbortSignal(() => Promise.resolve().then(cleanup)).catch(
      () => {},
    );
    return () => {};
  }
  let cleanups = abortCleanups.get(signal);
  if (!cleanups) abortCleanups.set(signal, (cleanups = new Set()));
  cleanups.add(cleanup);
  return () => {
    cleanups.delete(cleanup);
  };
}

/** Run the cleanups registered under `signal`, each bounded. Never rejects. */
export async function runAmbientCleanups(
  signal: AbortSignal,
  timeoutMs = 3_000,
): Promise<void> {
  cleanedUp.add(signal);
  const cleanups = abortCleanups.get(signal);
  if (!cleanups) return;
  abortCleanups.delete(signal);
  await runWithoutAbortSignal(() =>
    Promise.allSettled(
      [...cleanups].map((cleanup) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        return Promise.race([
          Promise.resolve().then(cleanup),
          new Promise((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
          }),
        ]).finally(() => clearTimeout(timer));
      }),
    ),
  );
}

const inputResets = new WeakMap<AbortSignal, Set<() => void>>();

/**
 * Register how to forget input state (pressed keys, mouse buttons) that a
 * controller recorded for code running under an ambient abort signal. When
 * that code is cancelled, its held input is released through CDP and these
 * resets run, so the controller does not keep reporting a released key.
 */
export function onAmbientInputPressed(reset: () => void): () => void {
  const signal = ambientAbort.getStore();
  if (!signal) return () => {};
  // Recorded after cleanup already ran: forget it right away.
  if (signal.aborted) {
    reset();
    return () => {};
  }
  let resets = inputResets.get(signal);
  if (!resets) inputResets.set(signal, (resets = new Set()));
  resets.add(reset);
  // Call once the input is released: the reset must not later clear the
  // same key or button pressed again by someone else.
  return () => {
    resets.delete(reset);
  };
}

/** Run and forget the input resets registered under `signal`. */
export function resetAmbientInput(signal: AbortSignal): void {
  const resets = inputResets.get(signal);
  if (!resets) return;
  inputResets.delete(signal);
  for (const reset of resets) {
    try {
      reset();
    } catch {
      // A failed reset leaves only stale state, as before.
    }
  }
}

/**
 * Run `fn` outside any ambient abort signal: cleanup of a cancelled toolset
 * (releasing held input) must not be rejected by its own cancellation, nor
 * by that of an outer toolset that called it.
 */
export function runWithoutAbortSignal<T>(fn: () => T): T {
  return ambientAbort.exit(fn);
}

/**
 * Async context of the tool run that is executing now. The toolset
 * runtime uses it to find timers and handles a toolset created; shared SDK
 * work started on the toolset's behalf is excluded with runAsSharedWork().
 */
export const toolRunContext = new AsyncLocalStorage<unknown>();

/**
 * Start work whose result other callers share (a session attachment, domain
 * setup): it belongs to no toolset, so neither a toolset's cancellation nor its
 * timeout cleanup (which unrefs the toolset's handles) may affect it.
 */
export function runAsSharedWork<T>(fn: () => T): T {
  return toolRunContext.exit(() => ambientAbort.exit(fn));
}
