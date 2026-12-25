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
  isMcpMode,
  markMcpCleanupFailure,
  mcpUserInControl,
} from "../mcp-context.js";
import { runtimeStateDir } from "../env.js";
import { onAmbientCleanup, runWithoutAbortSignal } from "../plugin-hooks.js";

type DownloadServices = {
  browserContextId?(): Promise<string>;
  verifyOwner?(): Promise<void>;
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

let sharedDirectory: string | undefined;
let waiterRefreshTimer: ReturnType<typeof setInterval> | undefined;
// A GUID reserves a name. Only a completed regular file can be read or removed.
const downloads = new Map<string, DownloadFile>();
const armedInterceptions = new Map<string, Set<symbol>>();
const activeInterceptions = new Set<() => void>();
const activeDownloadTargets = new Set<string>();

function isOriginal(file: DownloadFile): boolean {
  const { path, identity } = file;
  if (!identity || downloads.get(path) !== file) return false;
  const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return (
    current !== undefined &&
    current.isFile() &&
    current.dev === identity.dev &&
    current.ino === identity.ino &&
    current.birthtimeNs === identity.birthtimeNs &&
    current.size === identity.size &&
    current.mtimeNs === identity.mtimeNs
  );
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
  { timeoutMs }: { timeoutMs: number },
): DownloadInterception {
  if (activeDownloadTargets.has(targetId)) {
    throw new Error(`${targetId} is already waiting for a download`);
  }
  activeDownloadTargets.add(targetId);
  const token = Symbol(targetId);
  let scope: string | undefined;
  const configuredSessions = new Set<string>();
  let guid: string | undefined;
  let file: DownloadFile | undefined;
  let ownershipUnverified = false;
  let canceledBeforeClaim = false;
  let disposed = false;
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

  // Decide synchronously whether this waiter was the last one, and send the
  // reset in the same tick, so a `ready()` that follows in this process always
  // sends its setting after the reset.
  // Runs outside a cancelled site plugin's context: the restore is
  // housekeeping for every task space, and its bookkeeping is cleared here,
  // so a rejected reset could not be retried later.
  const restoreBehavior = () => runWithoutAbortSignal(restoreBehaviorNow);
  const restoreBehaviorNow = async () => {
    const sessions = [...configuredSessions];
    configuredSessions.clear();
    if (scope === undefined || !releaseSharedBehavior(scope, token)) return;
    if (ownershipUnverified || mcpUserInControl()) {
      // The last waiter cannot reset a shared setting through a user-owned
      // page. Record the unconfirmed cleanup without issuing another command.
      if (sessions.length) markMcpCleanupFailure();
      return;
    }
    const restored = await Promise.all(
      sessions.map((sessionId) =>
        services
          .cdp(
            "Page.setDownloadBehavior",
            { behavior: "default" },
            sessionId,
            1_000,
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
    await services
      .cdp(
        "Page.setDownloadBehavior",
        { behavior: "allowAndName", downloadPath: downloadDirectory() },
        session,
        1_000,
      )
      .catch(markMcpCleanupFailure);
  };
  // The teardown in progress (finish, dispose or the start timeout). A later
  // dispose() awaits it, so a caller that disposes knows the Page is free and
  // the download behavior restored once its call returns.
  let teardown: Promise<void> | undefined;
  const finish = (result: DownloadCompletion): Promise<void> => {
    if (settled) return teardown ?? Promise.resolve();
    settled = true;
    clearTimeout(timer);
    if (filePollTimer) clearTimeout(filePollTimer);
    unsubscribe();
    activeInterceptions.delete(disposeSynchronously);
    teardown = (async () => {
      await restoreBehavior();
      activeDownloadTargets.delete(targetId);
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
    try {
      const identity = await lstat(file.path, { bigint: true });
      if (disposed || settled) return;
      if (mcpUserInControl()) throw new Error("The current task has stopped.");
      if (!identity.isFile())
        throw new Error("The download is not a regular file.");
      file.identity = identity;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        scheduleFileCheck();
        return;
      }
      await finish({ failure: asError(error).message });
      return;
    }
    await finish({ failure: null });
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
    if (services.verifyOwner) {
      ownershipUnverified = true;
      await services.verifyOwner();
      ownershipUnverified = false;
    }
    if (disposed || settled) return;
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
    if (disposed || settled) return;
    disposed = true;
    clearTimeout(timer);
    if (filePollTimer) clearTimeout(filePollTimer);
    unsubscribe();
    activeDownloadTargets.delete(targetId);
    teardown = restoreBehavior();
    void teardown.catch(() => {});
    rejectEvent(new Error("download waiter was disposed"));
    resolveCompletion({ failure: "download waiter was disposed" });
  };
  activeInterceptions.add(disposeSynchronously);
  // A cancelled site plugin must not leave the Page waiting for a download or
  // the shared download behavior changed.
  const unregister = onAmbientCleanup((reason) =>
    interception.dispose(reason ?? new Error("the site plugin was cancelled")),
  );
  void completion.then(unregister);
  const timer = setTimeout(() => {
    if (file || disposed || settled) return;
    disposed = true;
    unsubscribe();
    activeInterceptions.delete(disposeSynchronously);
    teardown = (async () => {
      await restoreBehavior();
      activeDownloadTargets.delete(targetId);
      rejectEvent(
        new Error(
          `page.waitForEvent("download") timed out after ${timeoutMs}ms`,
        ),
      );
      resolveCompletion({ failure: "download did not start" });
    })();
  }, timeoutMs);

  const interception: DownloadInterception = {
    async ready(sessionId: string) {
      if (disposed || settled) {
        throw new Error("download waiter is no longer active");
      }
      const downloadPath = downloadDirectory();
      if (scope === undefined) {
        const context = await services.browserContextId?.();
        if (disposed || settled)
          throw new Error("download waiter is no longer active");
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
      await services.cdp(
        "Page.setDownloadBehavior",
        { behavior: "allowAndName", downloadPath },
        sessionId,
      );
    },
    event,
    dispose(reason = new Error("download waiter was disposed")) {
      if (disposed || settled) return teardown ?? Promise.resolve();
      disposed = true;
      clearTimeout(timer);
      if (filePollTimer) clearTimeout(filePollTimer);
      unsubscribe();
      activeInterceptions.delete(disposeSynchronously);
      teardown = (async () => {
        await restoreBehavior();
        activeDownloadTargets.delete(targetId);
        rejectEvent(reason);
        resolveCompletion({ failure: reason.message });
      })();
      return teardown;
    },
  };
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
    // MCP records completion before validating a save destination.
    if (!isMcpMode()) assertDownloadPath(path);
    await saveDownload(path, this.#source(await this.#completion));
  }

  async path(): Promise<string> {
    return this.#source(await this.#completion);
  }

  #source(result: DownloadCompletion): string {
    if (result.failure !== null) {
      throw new Error(`download failed: ${result.failure}`);
    }
    if (!isOriginal(this.#file))
      throw new Error(
        "The temporary download file changed or is no longer available.",
      );
    return this.#file.path;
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
  if (!active) armedInterceptions.set(scope, (active = new Set()));
  active.add(token);
  writeWaiterMarker(scope);
  if (!waiterRefreshTimer) {
    waiterRefreshTimer = setInterval(() => {
      for (const scope of armedInterceptions.keys()) writeWaiterMarker(scope);
    }, WAITER_REFRESH_MS);
    waiterRefreshTimer.unref?.();
  }
}

function releaseSharedBehavior(scope: string, token: symbol): boolean {
  const active = armedInterceptions.get(scope);
  if (!active?.delete(token) || active.size > 0) return false;
  stopWaiterMarker(scope);
  return !hasOtherLiveWaiter(scope);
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

/** Remove this process's download files and stop pending waits during SDK disposal. */
export function disposeDownloadArtifacts(): void {
  for (const dispose of [...activeInterceptions]) dispose();
  activeInterceptions.clear();
  activeDownloadTargets.clear();
  for (const scope of armedInterceptions.keys()) stopWaiterMarker(scope);
  for (const file of downloads.values()) releaseDownload(file);
}
