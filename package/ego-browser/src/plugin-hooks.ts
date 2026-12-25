/**
 * Late-bound links between the Page model and the plugin runtime.
 *
 * The plugin runtime needs the full helper context, which is assembled in
 * helpers.ts, and helpers.ts imports the Page model. Registering the runtime
 * here at load time keeps page-model.ts free of an import cycle.
 */

import { AsyncLocalStorage } from "node:async_hooks";

export type PluginRunner = (
  page: unknown,
  task: unknown,
  ref: unknown,
  args: unknown,
  options: unknown,
) => Promise<unknown>;

export type PageTouchedListener = (page: unknown, task: unknown) => void;

let runner: PluginRunner | undefined;
let pageTouched: PageTouchedListener | undefined;

export function setPluginRunner(next: PluginRunner | undefined): void {
  runner = next;
}

export function pluginRunner(): PluginRunner {
  if (!runner) {
    throw new Error("site plugins are not available in this ego-browser build");
  }
  return runner;
}

export function setPageTouchedListener(
  next: PageTouchedListener | undefined,
): void {
  pageTouched = next;
}

/** Called whenever a Page resolves its tab during a round. */
export function notifyPageTouched(page: unknown, task: unknown): void {
  if (!pageTouched) return;
  try {
    pageTouched(page, task);
  } catch {
    // Discovery hints are advisory and must never fail a Page operation.
  }
}

const ambientAbort = new AsyncLocalStorage<AbortSignal>();
const roundChecks = new WeakMap<
  AbortSignal,
  { signal: AbortSignal; check: () => void }
>();

/** Bind the rest of a synchronous script prefix and its async continuations. */
export function enterRoundAbortSignal(
  signal: AbortSignal,
  check: () => void,
): void {
  roundChecks.set(signal, { signal, check });
  ambientAbort.enterWith(signal);
}

/**
 * Run `fn` so that native operations it queues are cancelled when `signal`
 * aborts (a timed-out site plugin must not reach the browser later).
 */
export function runWithAbortSignal<T>(signal: AbortSignal, fn: () => T): T {
  // Nested plugins own their cleanup and timeout, but must still check the
  // original MCP deadline and cancellation marker before each SDK operation.
  const parent = ambientAbort.getStore();
  const round = parent && roundChecks.get(parent);
  if (round) roundChecks.set(signal, round);
  return ambientAbort.run(signal, fn);
}

/** Only the host round can supply this reason, never a plugin timeout. */
export function roundAbortReason(signal?: AbortSignal): Error | undefined {
  return signal && roundChecks.get(signal)?.signal.reason;
}

/** The abort signal of the code running now, if it set one. */
export function ambientAbortSignal(): AbortSignal | undefined {
  return ambientAbort.getStore();
}

/**
 * Throw when the code running now belongs to a cancelled site plugin. Called
 * before every browser command and native call, so a timed-out plugin's
 * in-flight work (activation, selector retries, input) stops at its next step
 * instead of acting after TIMEOUT was reported.
 */
export function throwIfAmbientAborted(): void {
  const signal = ambientAbort.getStore();
  // A synchronous script or a busy microtask queue can delay the timer.
  // Recheck at the next SDK boundary before sending another operation.
  if (signal && !signal.aborted) roundChecks.get(signal)?.check();
  signal?.throwIfAborted();
}

/**
 * Wait `ms` milliseconds, or reject at once when the code running now belongs
 * to a site plugin that is cancelled meanwhile. Operations hold the native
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
 * stop waiting when the code running now belongs to a site plugin that is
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

type AbortCleanup = (reason?: Error, deadline?: number) => unknown;
const abortCleanups = new WeakMap<AbortSignal, Set<AbortCleanup>>();
const cleanedUp = new WeakSet<AbortSignal>();

/**
 * Register how to undo browser state that code running under an ambient abort
 * signal set up and still owns, such as an armed file chooser or download
 * waiter. When that code ends, the plugin runtime awaits these cleanups
 * outside the cancelled context, so the caller's next wait does not find the
 * Page still claimed and the round does not end before the browser is reset.
 * Returns a function that unregisters the cleanup once the state is released.
 */
export function onAmbientCleanup(cleanup: AbortCleanup): () => void {
  const signal = ambientAbort.getStore();
  if (!signal) return () => {};
  // Registered after cleanup already ran: undo it right away.
  if (cleanedUp.has(signal)) {
    void runWithoutAbortSignal(() =>
      Promise.resolve().then(() => cleanup()),
    ).catch(() => {});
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
  reason?: Error,
): Promise<boolean> {
  cleanedUp.add(signal);
  const cleanups = abortCleanups.get(signal);
  if (!cleanups) return true;
  abortCleanups.delete(signal);
  const deadline = Date.now() + timeoutMs;
  const results = await runWithoutAbortSignal(() =>
    Promise.allSettled(
      [...cleanups].map((cleanup) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        return Promise.race([
          Promise.resolve().then(() => cleanup(reason, deadline)),
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("SDK cleanup timed out")),
              timeoutMs,
            );
          }),
        ]).finally(() => clearTimeout(timer));
      }),
    ),
  );
  return results.every((result) => result.status === "fulfilled");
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
 * Run `fn` outside any ambient abort signal: cleanup of a cancelled plugin
 * (releasing held input) must not be rejected by its own cancellation, nor
 * by that of an outer plugin that called it.
 */
export function runWithoutAbortSignal<T>(fn: () => T): T {
  return ambientAbort.exit(fn);
}

/**
 * Async context of the site plugin run that is executing now. The plugin
 * runtime uses it to find timers and handles a plugin created; shared SDK
 * work started on the plugin's behalf is excluded with runAsSharedWork().
 */
export const pluginRunContext = new AsyncLocalStorage<unknown>();

/**
 * Start work whose result other callers share (a session attachment, domain
 * setup): it belongs to no plugin, so neither a plugin's cancellation nor its
 * timeout cleanup (which unrefs the plugin's handles) may affect it.
 */
export function runAsSharedWork<T>(fn: () => T): T {
  return pluginRunContext.exit(() => ambientAbort.exit(fn));
}
