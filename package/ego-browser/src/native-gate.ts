import { AsyncLocalStorage } from "node:async_hooks";

import {
  browserEgo,
  ensureSession,
  sessionAttachInProgress,
  setGateSpaceProvider,
} from "./browser-runtime.js";
import { invokeEgo } from "./ego-errors.js";
import { checkTurn, sessionTurn } from "./session-turn.js";
import {
  ambientAbortSignal,
  runAsSharedWork,
  throwIfAmbientAborted,
} from "./plugin-hooks.js";

type SpaceScope = {
  spaceId: number;
};

export type PageExecutionContext = SpaceScope & {
  targetId: string;
  sessionId: string;
};

type NativeGateServices = {
  selectSpace(spaceId: number): unknown | Promise<unknown>;
  ensureSession(targetId: string, timeoutMs?: number): Promise<string>;
  /** Shared session setup still running for a target after its caller left. */
  sessionAttachInProgress?(targetId: string): Promise<unknown> | null;
};

export type GateMode = "shared" | "exclusive";

export type WithSpaceOptions = {
  /**
   * `exclusive` (the default) runs alone. `shared` runs alongside other
   * shared work in the same task space; only switching to another space has
   * to wait for it.
   */
  mode?: GateMode;
  /** A caller that gave up while queued never selects the space. */
  signal?: AbortSignal;
};

export type WithPageOptions = WithSpaceOptions & {
  /** Budget for attaching and preparing the Page session. */
  sessionTimeoutMs?: number;
};

type PageTarget = {
  spaceId: number;
  targetId: string;
};

type GateOwnership = SpaceScope & {
  active: boolean;
  lease: Lease;
};

type Lease = {
  spaceId: number;
  mode: GateMode;
  holders: number;
  /** Pages with an operation in progress under this lease. */
  busyPages: Map<string, number>;
  /** Settles once the space is selected for this lease. */
  ready: Promise<void>;
};

type Waiter = {
  spaceId: number;
  mode: GateMode;
  targetId?: string;
  signal?: AbortSignal;
  admit(): void;
  reject(reason: unknown): void;
  onAbort?: () => void;
};

/**
 * Orders native operations that rely on ego lite's process-wide selected task
 * space. The selected space cannot change while any operation that selected it
 * is still in flight: a lease on one space lasts until its last holder ends.
 *
 * Within one space, `shared` operations (navigation, waits, reads) hold the
 * lease together, so Pages load in parallel; `exclusive` operations (input,
 * lifecycle changes) hold it alone. Requests are admitted in arrival order, so
 * a waiting exclusive operation or space switch is not starved by later
 * shared work, and nothing overtakes a request made before it. Operations on
 * the same Page always run one at a time.
 */
export class NativeOperationGate {
  readonly #services: NativeGateServices;
  readonly #ownership = new AsyncLocalStorage<GateOwnership>();
  #lease: Lease | null = null;
  readonly #queue: Waiter[] = [];

  constructor(services: NativeGateServices) {
    if (!services || typeof services.selectSpace !== "function") {
      throw new TypeError("NativeOperationGate requires selectSpace");
    }
    if (typeof services.ensureSession !== "function") {
      throw new TypeError("NativeOperationGate requires ensureSession");
    }
    this.#services = services;
  }

  withSpace<T>(
    spaceId: number,
    operation: (scope: SpaceScope) => T | Promise<T>,
    options: WithSpaceOptions = {},
  ): Promise<T> {
    assertSpaceId(spaceId);
    if (typeof operation !== "function") {
      throw new TypeError("withSpace requires an operation function");
    }
    const nested = this.#nested(spaceId);
    if (nested) return nested.then(() => operation({ spaceId }));
    return this.#runInSpace(spaceId, undefined, options, () =>
      operation({ spaceId }),
    );
  }

  withPage<T>(
    page: PageTarget,
    operation: (context: PageExecutionContext) => T | Promise<T>,
    options: WithPageOptions = {},
  ): Promise<T> {
    if (!page || typeof page !== "object") {
      throw new TypeError("withPage requires a page target");
    }
    assertSpaceId(page.spaceId);
    if (typeof page.targetId !== "string" || page.targetId.length === 0) {
      throw new TypeError("withPage requires a non-empty targetId");
    }
    if (typeof operation !== "function") {
      throw new TypeError("withPage requires an operation function");
    }

    const inPage = async () => {
      let sessionId: string;
      try {
        sessionId = await this.#services.ensureSession(
          page.targetId,
          options.sessionTimeoutMs,
        );
      } catch (error) {
        // A cancelled plugin stops waiting for the session, but the shared
        // attachment goes on sending setup commands (Page.enable, ...) to
        // this space's Page: keep the space selected until it ends.
        if (ambientAbortSignal()?.aborted) {
          const pending = this.#services.sessionAttachInProgress?.(
            page.targetId,
          );
          const lease = this.#ownership.getStore()?.lease;
          if (pending && lease) this.#holdUntil(lease, pending);
        }
        throw error;
      }
      throwIfAmbientAborted();
      checkTurn();
      return operation({
        spaceId: page.spaceId,
        targetId: page.targetId,
        sessionId,
      });
    };
    // Nested calls run inside the outer operation's lease and Page turn.
    const nested = this.#nested(page.spaceId);
    if (nested) return nested.then(inPage);

    return this.#runInSpace(page.spaceId, page.targetId, options, inPage);
  }

  /**
   * Re-entry deliberately bypasses the queue because the outer operation owns
   * the lease. Nested callers must await same-space work in order; Promise.all
   * here would issue concurrent native requests on purpose.
   */
  /** Space of the operation running now, if any. */
  currentSpaceId(): number | undefined {
    const ownership = this.#ownership.getStore();
    return ownership?.active ? ownership.spaceId : undefined;
  }

  #nested(spaceId: number): Promise<void> | undefined {
    const ownership = this.#ownership.getStore();
    if (!ownership?.active) return undefined;
    if (ownership.spaceId !== spaceId) {
      return Promise.reject(
        new Error(
          `cannot select space ${spaceId} while space ${ownership.spaceId} is active`,
        ),
      );
    }
    return Promise.resolve().then(checkTurn);
  }

  async #runInSpace<T>(
    spaceId: number,
    targetId: string | undefined,
    options: WithSpaceOptions,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    // Code running under an ambient abort signal (a site plugin) gives up
    // queued operations when it is cancelled, before they reach the browser.
    const signals = [
      options.signal,
      ambientAbortSignal(),
      sessionTurn.getStore()?.signal,
    ].filter(Boolean);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    const lease = await this.#acquire(
      spaceId,
      options.mode ?? "exclusive",
      targetId,
      signal,
    );
    let releaseWhenSelected = false;
    try {
      // Selection may stall; a cancelled plugin stops waiting for it, but the
      // lease stays held until the selection settles, so a late selection
      // cannot switch the space under the next holder's operation.
      try {
        await untilAmbientAbort(lease.ready);
      } catch (error) {
        if (ambientAbortSignal()?.aborted) releaseWhenSelected = true;
        throw error;
      }
      // Selecting the space can take a while; a plugin cancelled meanwhile
      // must not start its operation now.
      throwIfAmbientAborted();
      checkTurn();
      const acquired: GateOwnership = { spaceId, active: true, lease };
      return await this.#ownership.run(acquired, async () => {
        try {
          // The lease is held until the operation settles, so its state
          // changes (ledger writes, page creation) keep their order. A
          // cancelled plugin's operation settles quickly: its pending CDP
          // requests are abandoned on cancellation (see rawCdp()).
          return await operation();
        } finally {
          // AsyncLocalStorage also flows into detached child tasks. Mark this
          // lease inactive when its awaited operation ends so late work queues
          // normally instead of bypassing a released gate.
          acquired.active = false;
        }
      });
    } finally {
      if (releaseWhenSelected) {
        const release = () => this.#release(lease, targetId);
        lease.ready.then(release, release);
      } else {
        this.#release(lease, targetId);
      }
    }
  }

  #acquire(
    spaceId: number,
    mode: GateMode,
    targetId: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Lease> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.#queue.length === 0 && this.#admits(spaceId, mode, targetId)) {
      return Promise.resolve(this.#join(spaceId, mode, targetId));
    }
    return new Promise<Lease>((resolve, reject) => {
      const waiter: Waiter = {
        spaceId,
        mode,
        targetId,
        signal,
        // Space selection belongs to the waiter, not the previous holder.
        admit: AsyncLocalStorage.bind(() =>
          resolve(this.#join(spaceId, mode, targetId)),
        ),
        reject,
      };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.#queue.indexOf(waiter);
          if (index >= 0) this.#queue.splice(index, 1);
          reject(signal.reason);
          // The aborted waiter may have been holding back compatible work.
          this.#drain();
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.#queue.push(waiter);
    });
  }

  /** Whether a request can hold the current lease (or start a new one). */
  #admits(
    spaceId: number,
    mode: GateMode,
    targetId: string | undefined,
  ): boolean {
    const lease = this.#lease;
    if (!lease) return true;
    return (
      mode === "shared" &&
      lease.mode === "shared" &&
      lease.spaceId === spaceId &&
      (targetId === undefined || !lease.busyPages.has(targetId))
    );
  }

  #join(spaceId: number, mode: GateMode, targetId: string | undefined): Lease {
    if (!this.#lease) {
      // Selection serves the next holder, which may not be cancelled even if
      // the holder releasing the lease (a timed-out plugin) is.
      const ready = Promise.resolve().then(() =>
        runAsSharedWork(() => {
          checkTurn();
          return this.#services.selectSpace(spaceId);
        }),
      ) as Promise<void>;
      // Each holder awaits `ready` itself; this only keeps a failed selection
      // from also surfacing as an unhandled rejection.
      ready.catch(() => {});
      this.#lease = { spaceId, mode, holders: 0, busyPages: new Map(), ready };
    }
    const lease = this.#lease;
    lease.holders += 1;
    if (targetId !== undefined) {
      lease.busyPages.set(targetId, (lease.busyPages.get(targetId) ?? 0) + 1);
    }
    return lease;
  }

  /**
   * Keep `lease`, and so its selected space, until `work` settles. Other
   * work in the same space still joins it as usual.
   */
  #holdUntil(lease: Lease, work: Promise<unknown>): void {
    lease.holders += 1;
    const release = () => this.#release(lease, undefined);
    work.then(release, release);
  }

  #release(lease: Lease, targetId: string | undefined): void {
    lease.holders -= 1;
    if (targetId !== undefined) {
      const busy = (lease.busyPages.get(targetId) ?? 1) - 1;
      if (busy > 0) lease.busyPages.set(targetId, busy);
      else lease.busyPages.delete(targetId);
    }
    if (lease.holders === 0 && this.#lease === lease) this.#lease = null;
    // A freed Page may let the next waiter in even while the lease lives on.
    this.#drain();
  }

  /** Admit waiters in arrival order while they fit the current lease. */
  #drain(): void {
    while (this.#queue.length > 0) {
      const head = this.#queue[0];
      if (!this.#admits(head.spaceId, head.mode, head.targetId)) return;
      this.#queue.shift();
      if (head.onAbort) head.signal?.removeEventListener("abort", head.onAbort);
      head.admit();
      if (head.mode === "exclusive") return;
    }
  }
}

function assertSpaceId(spaceId: number): void {
  if (!Number.isInteger(spaceId) || spaceId < 0) {
    throw new TypeError("spaceId must be a non-negative integer");
  }
}

const defaultGate = new NativeOperationGate({
  async selectSpace(spaceId) {
    const ego = browserEgo();
    if (typeof ego.useTaskSpace !== "function") {
      throw new Error("withSpace requires ego.useTaskSpace");
    }
    await invokeEgo("withSpace", () => ego.useTaskSpace(spaceId));
  },
  ensureSession,
  sessionAttachInProgress,
});

setGateSpaceProvider(() => defaultGate.currentSpaceId());

function untilAmbientAbort<T>(work: T | Promise<T>): Promise<T> {
  const signal = ambientAbortSignal();
  const promise = Promise.resolve(work);
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(signal.reason);
    };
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

export function withSpace<T>(
  spaceId: number,
  operation: (scope: SpaceScope) => T | Promise<T>,
  options: WithSpaceOptions = {},
): Promise<T> {
  return defaultGate.withSpace(spaceId, operation, options);
}

export function withPage<T>(
  page: PageTarget,
  operation: (context: PageExecutionContext) => T | Promise<T>,
  options: WithPageOptions = {},
): Promise<T> {
  return defaultGate.withPage(page, operation, options);
}
