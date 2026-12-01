import { AsyncLocalStorage } from "node:async_hooks";

// Work whose refused browser commands must not count as a hard stop: a
// finished program's teardown and the round-end status refresh. The mark
// travels with the async work that started it, not with a time window, so
// work that outlives its program (a host stops waiting for it) can neither
// suppress the next program's hard stops nor register one in it.
const quietWork = new AsyncLocalStorage<true>();
let quietSyncDepth = 0;

/** Run `work`; refusals of the commands it sends are not hard stops. */
export function runQuietly<T>(work: () => Promise<T>): Promise<T> {
  return quietWork.run(true, work);
}

/** As runQuietly, for building an error on behalf of quiet work. */
export function runQuietlySync<T>(work: () => T): T {
  quietSyncDepth += 1;
  try {
    return work();
  } finally {
    quietSyncDepth -= 1;
  }
}

export function isQuietContext(): boolean {
  return quietSyncDepth > 0 || quietWork.getStore() === true;
}
