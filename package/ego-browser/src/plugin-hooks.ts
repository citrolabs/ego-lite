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

/**
 * Run `fn` so that native operations it queues are cancelled when `signal`
 * aborts (a timed-out site plugin must not reach the browser later).
 */
export function runWithAbortSignal<T>(signal: AbortSignal, fn: () => T): T {
  return ambientAbort.run(signal, fn);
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
  if (signal?.aborted) throw signal.reason;
}
