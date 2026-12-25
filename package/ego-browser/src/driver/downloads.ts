import {
  type BigIntStats,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { assertDownloadPath } from "./file-path.js";
import { createHash, randomBytes } from "node:crypto";
import { runtimeInstanceId } from "../page-ledger.js";
import { saveDownload } from "../mcp-artifacts.js";
import {
  DownloadChanged,
  sameFileVersion,
  type DownloadSource,
} from "../download-source.js";
import {
  isMcpMode,
  isStaleRound,
  markMcpCleanupFailure,
  mcpUserInControl,
} from "../mcp-context.js";
import { runtimeStateDir } from "../env.js";
import {
  ambientAbortSignal,
  onAmbientCleanup,
  runWithoutAbortSignal,
} from "../plugin-hooks.js";

type DownloadServices = {
  browserContextId?(timeoutMs: number): Promise<string>;
  verifyOwner(): Promise<void>;
  cdp(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number,
  ): Promise<any>;
  subscribePageEvents(
    targetId: string,
    listener: (event: any) => void,
  ): () => void;
};

type DownloadFile = { path: string; identity?: BigIntStats };
type DownloadCompletion = { failure: string | null };

export type DownloadArtifact = {
  readonly url: string;
  readonly suggestedFilename: string;
  readonly finished: Promise<void>;
  saveAs(path: string): Promise<void>;
  path(): Promise<string>;
  failure(): Promise<string | null>;
  cancel(): Promise<void>;
  delete(): Promise<void>;
};

export type DownloadInterception = {
  ready(sessionId: string): Promise<void>;
  event: Promise<DownloadArtifact>;
  dispose(reason?: Error): Promise<void>;
};

// Chromium keeps one download behavior per BrowserContext. Within a context,
// Page.setDownloadBehavior from any Page overrides the others: the last wins
// and "default" from one Page strips the directory from everyone. Downloads
// therefore all use the same directory with Chromium's `allowAndName`
// behavior, which names each file after its download guid. Re-applying the
// identical setting is harmless, and a waiter finds its own file by guid no
// matter which Page armed last. The behavior goes back to default only when
// no Runtime in that browser and context still waits for a download.
const WAITERS_DIRECTORY = "waiters";
const STALE_WAITER_MS = 60 * 60 * 1_000;
const WAITER_REFRESH_MS = 10 * 60 * 1_000;
const FILE_POLL_INTERVAL_MS = 50;
const RESTORE_BUDGET_MS = 1_000;

let sharedDirectory: string | undefined;
let waiterRefreshTimer: ReturnType<typeof setInterval> | undefined;
// A GUID reserves a name. Only a completed regular file can be read or removed.
const downloads = new Map<string, DownloadFile>();
type RestoreCandidate = {
  verify(): Promise<boolean>;
  authorized(): boolean;
  reset(): Promise<void>;
};
type SharedBehavior = {
  waiters: Set<symbol>;
  checking: number;
  alternatives: RestoreCandidate[];
};
const armedInterceptions = new Map<string, SharedBehavior>();
// Keep both waiting and settling interceptions visible until their final
// ownership check and any reset have completed.
const activeInterceptions = new Map<DownloadInterception, () => void>();
let draining: Promise<void> | undefined;
const activeDownloadTargets = new Map<string, symbol>();

function isOriginal(file: DownloadFile): file is DownloadSource {
  const { path, identity } = file;
  if (!identity || downloads.get(path) !== file) return false;
  const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return sameFileVersion(current, identity);
}

function releaseDownload(file: DownloadFile): void {
  if (downloads.get(file.path) !== file) return;
  if (isOriginal(file)) rmSync(file.path, { force: true });
  downloads.delete(file.path);
}

/**
 * The directory every ego-browser process on this machine downloads into.
 * Files are named after their Chromium download guid.
 */
export function downloadDirectory(): string {
  if (sharedDirectory) return sharedDirectory;
  const directory = join(runtimeStateDir(), "downloads");
  mkdirSync(join(directory, WAITERS_DIRECTORY), { recursive: true });
  // Until the browser scopes download routing to one item, even a human's
  // downloads can land here. Age does not prove a file belongs to the SDK.
  sharedDirectory = directory;
  return directory;
}

/**
 * Arm one Page session for its next download.
 */
export function preparePageDownload(
  services: DownloadServices,
  targetId: string,
  {
    timeoutMs,
    waitBy = Date.now() + timeoutMs,
  }: { timeoutMs: number; waitBy?: number },
): DownloadInterception {
  if (draining) throw new Error("The SDK is shutting down.");
  if (typeof services.verifyOwner !== "function")
    throw new Error("Download interception requires ownership verification.");
  if (activeDownloadTargets.has(targetId)) {
    throw new Error(`${targetId} is already waiting for a download`);
  }
  const token = Symbol(targetId);
  activeDownloadTargets.set(targetId, token);
  const releaseTarget = () => {
    // A forced teardown can release the target before this check returns.
    if (activeDownloadTargets.get(targetId) === token)
      activeDownloadTargets.delete(targetId);
  };
  let scope: string | undefined;
  const configuredSessions = new Set<string>();
  let guid: string | undefined;
  let file: DownloadFile | undefined;
  let ownershipDenied = false;
  const signal = ambientAbortSignal();
  let cleanupBy = Infinity;
  let canceledBeforeClaim = false;
  let disposed = false;
  let stopReason: Error | undefined;
  const stopped = Promise.withResolvers<never>();
  void stopped.promise.catch(() => {});
  let settled = false;
  let filePollTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveEvent!: (artifact: DownloadArtifact) => void;
  let rejectEvent!: (error: Error) => void;
  let resolveCompletion!: (completion: DownloadCompletion) => void;
  const event = new Promise<DownloadArtifact>((resolve, reject) => {
    resolveEvent = resolve;
    rejectEvent = reject;
  });
  void event.catch(() => {});
  const completion = new Promise<DownloadCompletion>((resolve) => {
    resolveCompletion = resolve;
  });

  // A slow event check can outlive the wait. A fresh ownership read can
  // authorize cleanup only, never a late claim. Keep the marker until that
  // read finishes so a newer waiter always participates in the last-waiter
  // decision. One budget covers the read, reset and any cross-process repair.
  const canRestore = () =>
    !ownershipDenied &&
    !mcpUserInControl() &&
    !isStaleRound() &&
    Date.now() < cleanupBy;
  const verifyRestoreOwner = async () => {
    if (!canRestore()) return false;
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([
        services.verifyOwner().then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), cleanupBy - Date.now());
        }),
      ]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };
  const restoreBehavior = () => runWithoutAbortSignal(restoreBehaviorNow);
  const restoreBehaviorNow = async () => {
    if (scope === undefined || !configuredSessions.size) return;
    cleanupBy = Math.min(cleanupBy, Date.now() + RESTORE_BUDGET_MS);
    const sessions = [...configuredSessions];
    configuredSessions.clear();
    await releaseSharedBehavior(scope, token, {
      async verify() {
        if (!(await verifyRestoreOwner()) || !canRestore())
          ownershipDenied = true;
        return !ownershipDenied;
      },
      authorized: canRestore,
      reset: () => resetSessions(sessions),
    });
  };
  const resetSessions = async (sessions: string[]) => {
    const restored = await Promise.all(
      sessions.map((sessionId) =>
        services
          .cdp(
            "Page.setDownloadBehavior",
            { behavior: "default" },
            sessionId,
            Math.max(1, cleanupBy - Date.now()),
          )
          .then(
            () => sessionId,
            () => undefined,
          ),
      ),
    );
    // Another process may have registered, and sent its setting, between the
    // marker check and Chromium applying the reset; its setting then lost.
    // The reset has been applied once its response is back, so a marker seen
    // now belongs to a waiter whose later sends land after it, and one seen
    // from before only needs the setting put back for it.
    const session = restored.find((sessionId) => sessionId !== undefined);
    if (!session && sessions.length > 0) markMcpCleanupFailure();
    if (
      !session ||
      armedInterceptions.has(scope) ||
      !hasOtherLiveWaiter(scope)
    ) {
      return;
    }
    if (!(await verifyRestoreOwner()) || !canRestore()) {
      markMcpCleanupFailure();
      return;
    }
    if (armedInterceptions.has(scope) || !hasOtherLiveWaiter(scope)) return;
    await services
      .cdp(
        "Page.setDownloadBehavior",
        { behavior: "allowAndName", downloadPath: downloadDirectory() },
        session,
        Math.max(1, cleanupBy - Date.now()),
      )
      .catch(markMcpCleanupFailure);
  };
  // The teardown in progress (finish, dispose or the start timeout). A later
  // dispose() awaits it, so a caller that disposes knows the Page is free and
  // the download behavior restored once its call returns.
  let teardown: Promise<void> | undefined;
  const finish = (
    result: DownloadCompletion,
    identity?: BigIntStats,
  ): Promise<void> => {
    if (settled) return teardown ?? Promise.resolve();
    settled = true;
    clearTimeout(timer);
    if (filePollTimer) clearTimeout(filePollTimer);
    unsubscribe();
    teardown = (async () => {
      await restoreBehavior();
      releaseTarget();
      if (identity) {
        // The user may have taken over while the file was in flight. Do not
        // authorize even disposal until the final ownership check has passed.
        if (ownershipDenied || mcpUserInControl() || isStaleRound()) {
          resolveCompletion({
            failure: "Cannot verify ownership of this download.",
          });
          return;
        }
        file.identity = identity;
      }
      resolveCompletion(result);
    })();
    return teardown;
  };
  // Chromium writes `<guid>.crdownload` and renames it to `<guid>` once the
  // download completes, so the final name appearing is the completion signal
  // even when the final progress event never arrives.
  const checkForDownloadedFile = async () => {
    filePollTimer = undefined;
    if (disposed || settled || !file) return;
    if (mcpUserInControl()) {
      await finish({ failure: "The current task has stopped." });
      return;
    }
    let identity: BigIntStats;
    try {
      identity = await lstat(file.path, { bigint: true });
      if (disposed || settled) return;
      if (mcpUserInControl()) throw new Error("The current task has stopped.");
      if (!identity.isFile() || identity.nlink !== 1n || !identity.ino)
        throw new Error("The download is not a regular file.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        scheduleFileCheck();
        return;
      }
      await finish({ failure: asError(error).message });
      return;
    }
    await finish({ failure: null }, identity);
  };
  const scheduleFileCheck = () => {
    if (disposed || settled || filePollTimer) return;
    filePollTimer = setTimeout(
      () => void checkForDownloadedFile(),
      FILE_POLL_INTERVAL_MS,
    );
  };
  const claim = async (params: {
    guid: string;
    url: string;
    suggestedFilename: string;
  }) => {
    // A matching target can already belong to the user. Until control has
    // been checked, keep the file out of both the script and SDK cleanup.
    try {
      await services.verifyOwner();
    } catch (error) {
      // Cancellation abandons this claim. It says nothing about the separate
      // cleanup read. A real loss of control still vetoes both.
      if (!signal?.aborted || error !== signal.reason) ownershipDenied = true;
      throw error;
    }
    if (disposed || settled || signal?.aborted) return;
    // A busy JS thread can deliver the ownership reply before an overdue timer.
    if (Date.now() >= waitBy) return expire();
    if (mcpUserInControl()) throw new Error("The current task has stopped.");
    const path = join(downloadDirectory(), params.guid);
    if (downloads.has(path))
      throw new Error("This download was already claimed.");
    file = { path };
    downloads.set(path, file);
    clearTimeout(timer);
    resolveEvent(
      new PageDownloadArtifact(
        services,
        targetId,
        params.guid,
        params.url,
        params.suggestedFilename,
        file,
        completion,
      ),
    );
    if (canceledBeforeClaim) await finish({ failure: "canceled" });
    else scheduleFileCheck();
  };
  const onEvent = (message: any) => {
    // subscribePageEvents scopes events to the target. The target may have
    // reattached since arming, so also check the sending session when present.
    if (disposed || settled || !configuredSessions.size) return;
    if (message?.sessionId && !configuredSessions.has(message.sessionId))
      return;
    const params = message?.params;
    if (message?.method === "Page.downloadWillBegin" && !guid) {
      if (
        typeof params?.guid !== "string" ||
        !/^[A-Za-z0-9_-]+$/.test(params.guid) ||
        typeof params?.url !== "string" ||
        typeof params?.suggestedFilename !== "string"
      ) {
        return;
      }
      // Page.events() shares the event object. Keep the validated fields
      // independent of other consumers while verification is pending.
      guid = params.guid;
      void claim({
        guid,
        url: params.url,
        suggestedFilename: params.suggestedFilename,
      }).catch((error) => interception.dispose(asError(error)));
      return;
    }
    if (
      !guid ||
      message?.method !== "Page.downloadProgress" ||
      params?.guid !== guid
    ) {
      return;
    }
    if (!file) {
      // The final filename is also polled, but cancellation has no file.
      if (params.state === "canceled") canceledBeforeClaim = true;
    } else if (params.state === "completed") {
      if (filePollTimer) clearTimeout(filePollTimer);
      filePollTimer = undefined;
      void checkForDownloadedFile();
    } else if (params.state === "canceled") {
      void finish({ failure: "canceled" });
    }
  };
  const unsubscribe = services.subscribePageEvents(targetId, onEvent);
  const disposeSynchronously = () => {
    // No new browser work is safe from process.exit or after the host's
    // cleanup deadline. An outstanding ownership check cannot authorize it.
    cleanupBy = 0;
    if (disposed || settled) return;
    disposed = true;
    clearTimeout(timer);
    if (filePollTimer) clearTimeout(filePollTimer);
    unsubscribe();
    releaseTarget();
    if (configuredSessions.size) markMcpCleanupFailure();
    stopReason = new Error("download waiter was disposed");
    stopped.reject(stopReason);
    rejectEvent(stopReason);
    resolveCompletion({ failure: "download waiter was disposed" });
  };
  // A cancelled site plugin must not leave the Page waiting for a download or
  // the shared download behavior changed.
  const unregister = onAmbientCleanup((reason, deadline) => {
    cleanupBy = Math.min(cleanupBy, deadline ?? Infinity);
    return interception.dispose(
      reason ?? new Error("the site plugin was cancelled"),
    );
  });
  const expire = () => {
    if (file || disposed || settled) return;
    const reason = new Error(
      `page.waitForEvent("download") timed out after ${timeoutMs}ms` +
        (guid
          ? " while verifying ownership. The download may have started. Do not repeat the action."
          : ""),
    );
    // The caller's deadline and the bounded cleanup have separate lifetimes.
    rejectEvent(reason);
    void interception.dispose(reason);
  };
  const timer = setTimeout(expire, Math.max(0, waitBy - Date.now()));
  const remaining = () => {
    if (Date.now() >= waitBy) expire();
    if (disposed || settled)
      throw stopReason ?? new Error("download waiter is no longer active");
    return Math.max(1, waitBy - Date.now());
  };

  const interception: DownloadInterception = {
    async ready(sessionId: string) {
      remaining();
      const downloadPath = downloadDirectory();
      if (scope === undefined) {
        const context = await Promise.race([
          services.browserContextId?.(remaining()),
          stopped.promise,
        ]);
        remaining();
        scope = context
          ? createHash("sha256")
              .update(JSON.stringify([runtimeInstanceId(), context]))
              .digest("hex")
          : "";
      }
      // Register the session before sending: a rejected call (a timeout, say)
      // may still have been applied, and the restore must reach that session.
      configuredSessions.add(sessionId);
      claimSharedBehavior(scope, token);
      // Stop waiting at the caller's deadline. browser-runtime still tracks
      // the original command receipt separately from the local wait.
      await Promise.race([
        services.cdp(
          "Page.setDownloadBehavior",
          { behavior: "allowAndName", downloadPath },
          sessionId,
          remaining(),
        ),
        stopped.promise,
      ]);
      if (!file) remaining();
    },
    event,
    dispose(reason = new Error("download waiter was disposed")) {
      if (disposed || settled) return teardown ?? Promise.resolve();
      disposed = true;
      stopReason = reason;
      stopped.reject(reason);
      clearTimeout(timer);
      if (filePollTimer) clearTimeout(filePollTimer);
      unsubscribe();
      teardown = (async () => {
        await restoreBehavior();
        releaseTarget();
        rejectEvent(reason);
        resolveCompletion({ failure: reason.message });
      })();
      return teardown;
    },
  };
  activeInterceptions.set(interception, disposeSynchronously);
  void completion.then(() => {
    activeInterceptions.delete(interception);
    unregister();
  });
  return interception;
}

class PageDownloadArtifact implements DownloadArtifact {
  readonly url: string;
  readonly suggestedFilename: string;
  readonly finished: Promise<void>;
  readonly #services: DownloadServices;
  readonly #targetId: string;
  readonly #guid: string;
  readonly #file: DownloadFile;
  readonly #completion: Promise<DownloadCompletion>;
  #completionResult?: DownloadCompletion;

  constructor(
    services: DownloadServices,
    targetId: string,
    guid: string,
    url: string,
    suggestedFilename: string,
    file: DownloadFile,
    completion: Promise<DownloadCompletion>,
  ) {
    this.#services = services;
    this.#targetId = targetId;
    this.#guid = guid;
    this.url = url;
    this.suggestedFilename = suggestedFilename;
    this.#file = file;
    this.#completion = completion;
    this.finished = completion.then((result) => {
      this.#completionResult = result;
    });
  }

  async saveAs(path: string): Promise<void> {
    if (!isMcpMode()) assertDownloadPath(path);
    const result = await this.#completion;
    // Only a confirmed, current download can report download_received.
    // saveDownload opens and verifies the original after recording the attempt,
    // so a vanished source is still a failed save even if JS catches the error.
    const { path: source, identity } = this.#file;
    if (
      isMcpMode() &&
      result.failure === null &&
      identity &&
      downloads.get(source) === this.#file
    ) {
      return saveDownload(path, { path: source, identity });
    }
    await saveDownload(path, this.#source(result));
  }

  async path(): Promise<string> {
    return this.#source(await this.#completion).path;
  }

  #source(result: DownloadCompletion): DownloadSource {
    if (result.failure !== null) {
      throw new Error(`download failed: ${result.failure}`);
    }
    if (!isOriginal(this.#file)) throw new DownloadChanged();
    return this.#file;
  }

  async failure(): Promise<string | null> {
    return (await this.#completion).failure;
  }

  async cancel(): Promise<void> {
    if (this.#completionResult) return;
    try {
      const targetInfo = await this.#services.cdp("Target.getTargetInfo", {
        targetId: this.#targetId,
      });
      const browserContextId = targetInfo?.targetInfo?.browserContextId;
      await this.#services.cdp("Browser.cancelDownload", {
        guid: this.#guid,
        ...(typeof browserContextId === "string" ? { browserContextId } : {}),
      });
    } catch (error) {
      if (this.#completionResult) return;
      throw error;
    }
  }

  async delete(): Promise<void> {
    await this.#completion;
    releaseDownload(this.#file);
  }
}

// One marker per Runtime and BrowserContext. Multiple embedded Node Runtimes
// may have the same pid, and one Runtime may use more than one Profile.
function claimSharedBehavior(scope: string, token: symbol): void {
  let active = armedInterceptions.get(scope);
  if (!active) {
    active = { waiters: new Set(), checking: 0, alternatives: [] };
    armedInterceptions.set(scope, active);
  }
  active.waiters.add(token);
  active.alternatives.length = 0;
  writeWaiterMarker(scope);
  if (!waiterRefreshTimer) {
    waiterRefreshTimer = setInterval(() => {
      for (const scope of armedInterceptions.keys()) writeWaiterMarker(scope);
    }, WAITER_REFRESH_MS);
    waiterRefreshTimer.unref?.();
  }
}

async function releaseSharedBehavior(
  scope: string,
  token: symbol,
  candidate: RestoreCandidate,
): Promise<void> {
  const active = armedInterceptions.get(scope);
  if (!active?.waiters.has(token)) return;
  active.checking++;
  let selected = (await candidate.verify()) ? candidate : undefined;
  // While the last local waiters are all exiting, the first verified Page
  // may be the only one still under agent control. Recheck it before use.
  while (!selected && active.waiters.size === 1 && active.alternatives.length) {
    if (armedInterceptions.get(scope) !== active) return;
    const other = active.alternatives.pop();
    if (await other.verify()) selected = other;
  }
  if (armedInterceptions.get(scope) !== active) return;
  active.checking--;
  active.waiters.delete(token);
  if (active.waiters.size) {
    if (selected && active.checking === active.waiters.size)
      active.alternatives.push(selected);
    return;
  }
  // Keep the last marker check, authority check and send in one turn.
  stopWaiterMarker(scope);
  if (hasOtherLiveWaiter(scope)) return;
  if (!selected?.authorized()) {
    markMcpCleanupFailure();
    return;
  }
  await selected.reset();
}

function writeWaiterMarker(scope: string): void {
  try {
    writeFileSync(
      waiterMarkerPath(scope),
      JSON.stringify({ pid: process.pid, since: Date.now() }),
    );
  } catch {
    // A read-only state directory only loses cross-process coordination.
  }
}

function stopWaiterMarker(scope: string): void {
  armedInterceptions.delete(scope);
  if (armedInterceptions.size === 0) {
    if (waiterRefreshTimer) clearInterval(waiterRefreshTimer);
    waiterRefreshTimer = undefined;
  }
  rmSync(waiterMarkerPath(scope), { force: true });
}

// Embedded sessions use separate runtimes in one Node service process.
const runtimeMarker = process.pid + "-" + randomBytes(12).toString("hex");
function markerName(scope: string): string {
  if (scope) return runtimeMarker + "." + scope;
  // Minimal embedders without a browserContextId use the legacy directory.
  return isMcpMode() ? runtimeMarker : String(process.pid);
}

function waiterMarkerPath(scope: string): string {
  return join(downloadDirectory(), WAITERS_DIRECTORY, markerName(scope));
}

function hasOtherLiveWaiter(scope: string): boolean {
  const waitersDirectory = join(downloadDirectory(), WAITERS_DIRECTORY);
  let names: string[];
  try {
    names = readdirSync(waitersDirectory);
  } catch {
    return false;
  }
  const now = Date.now();
  for (const name of names) {
    const path = join(waitersDirectory, name);
    if (name === markerName(scope)) continue;
    const pid = Number(name.split("-", 1)[0]);
    let stale = !Number.isInteger(pid) || !isProcessAlive(pid);
    if (!stale) {
      try {
        stale = now - statSync(path).mtimeMs > STALE_WAITER_MS;
      } catch {
        continue;
      }
    }
    if (stale) {
      rmSync(path, { force: true });
      continue;
    }
    if ((name.split(".")[1] ?? "") === scope) return true;
  }
  return false;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** While native callbacks are still live, let the last verified waiter reset
 * each Profile. Reuse any teardown already started by completion or timeout. */
export function drainDownloadArtifacts(): Promise<void> {
  if (draining) return draining;
  const waiters = [...activeInterceptions.keys()];
  draining = Promise.allSettled(waiters.map((waiter) => waiter.dispose()))
    .then(disposeDownloadArtifacts)
    .finally(() => {
      draining = undefined;
    });
  return draining;
}

/** Synchronous fallback for process exit or after bounded round cleanup. */
export function disposeDownloadArtifacts(): void {
  for (const dispose of activeInterceptions.values()) dispose();
  activeInterceptions.clear();
  activeDownloadTargets.clear();
  for (const scope of armedInterceptions.keys()) stopWaiterMarker(scope);
  for (const file of downloads.values()) releaseDownload(file);
}
