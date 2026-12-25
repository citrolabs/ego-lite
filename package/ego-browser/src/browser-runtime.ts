import { AsyncLocalStorage } from "node:async_hooks";
import {
  isMcpMode,
  markMcpCleanupFailure,
  mcpLostControl,
  mcpUserInControl,
} from "./mcp-context.js";
import {
  ambientAbortSignal,
  onAmbientCleanup,
  abortableWait,
  runAsSharedWork,
  throwIfAmbientAborted,
} from "./plugin-hooks.js";
import { state } from "./state.js";
import {
  buildEgoError,
  invokeEgo,
  isEgoUserControlError,
} from "./ego-errors.js";

const DEFAULT_RESPONSE_TIMEOUT_MS = 15000;
// A cleanup request sent after its plugin was cancelled (key up, release an
// object) may hold the caller's native gate lease while it waits; cancellation
// can no longer end that wait, so it gets a short timeout instead.
const CLEANUP_AFTER_CANCEL_TIMEOUT_MS = 1000;

/**
 * How long one renderer-bound CDP command may go unanswered before the
 * runtime gives up on it. Read per call so a test process can shorten the
 * wait with EGO_BROWSER_RESPONSE_TIMEOUT_MS; agents keep the default.
 */
export function responseTimeoutMs(): number {
  const configured = Number(process.env.EGO_BROWSER_RESPONSE_TIMEOUT_MS);
  return Number.isInteger(configured) && configured > 0
    ? configured
    : DEFAULT_RESPONSE_TIMEOUT_MS;
}
// Page.enable, Network.enable, and Target.setAutoAttach answer within
// milliseconds on a responsive Page. A Page whose main-frame navigation has
// started but not committed, or whose renderer hangs, answers none of them
// until it recovers, so one caller never waits longer than this for setup.
const SESSION_SETUP_WAIT_MS = 2000;
const SESSION_TTL_MS = 2000;
// Upper bound for buffered CDP events. The runtime can be long-lived (installEgoSdk
// inside the browser); without a cap, undrained events grow without bound.
const MAX_BUFFERED_EVENTS = 10000;
const SESSION_LOST =
  /Session (?:with given id )?not found|Target closed|No session/i;
const FRAME_LIFECYCLE_LOST =
  /Frame with the given frameId is not found|No frame with given id found|No target with given id/i;
const EXECUTION_CONTEXT_LOST =
  /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated/i;
const BROWSER_LEVEL = (method) =>
  method.startsWith("Target.") || method.startsWith("Browser.");
const OOPIF_AUTO_ATTACH_PARAMS = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  // ego lite can pause an excluded related target (dedicated worker,
  // AudioWorklet, ...) without attaching it, leaving no session through which
  // the harness can resume it. Attach every type; the attach handler resumes
  // and detaches everything except iframes.
  filter: [{}],
};
// MCP keeps its CDP connection during handoff. The browser refuses resume
// and detach commands then, so never pause a child or attach unrelated workers.
// Frame setup still starts on attachment, but may miss the earliest events.
const MCP_OOPIF_AUTO_ATTACH_PARAMS = {
  ...OOPIF_AUTO_ATTACH_PARAMS,
  waitForDebuggerOnStart: false,
  filter: [{ type: "iframe" }],
};
// A modal JavaScript dialog stalls every command the renderer has to answer,
// including Page.getFrameTree, Page.captureScreenshot, DOM.*, Accessibility.*,
// and even Page.enable. Only methods the browser process answers on its own
// keep working, so allow those and fail every other command fast instead of
// letting it run into the transport timeout.
const DIALOG_SAFE_METHOD = (method) =>
  BROWSER_LEVEL(method) ||
  method === "Page.handleJavaScriptDialog" ||
  method === "Page.setDownloadBehavior";
let nextMessageId = 1;
const pending = new Map();
// The local promise can reject on timeout or abort before the browser replies.
// Keep this round's wire receipts separate from the pending promise table.
// A missing reply to any unrecognized command is significant. Only exclude
// read-only probes and the SDK's shared, best-effort event subscriptions.
const readOnlyProbes = new Set([
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.captureScreenshot",
  "Target.getTargets",
  "Target.getTargetInfo",
]);
const unconfirmed = new Map<number, "command" | "release" | "probe">();
let releaseFailed = false;
let ambiguousSends = false;
let onDrained: (() => void) | undefined;

export function clearRoundCommands(): void {
  // Shared probes still waiting for an answer can outlive this round. If
  // a caller has already abandoned one, don't retain its id indefinitely
  // or attribute a later id-less send failure to another command.
  for (const [id, kind] of unconfirmed) {
    if (kind === "probe" && pending.has(id)) continue;
    if (kind === "probe") ambiguousSends = true;
    unconfirmed.delete(id);
  }
  releaseFailed = false;
  onDrained = undefined;
}

function waitingForCommand(): boolean {
  for (const kind of unconfirmed.values()) {
    if (kind !== "probe") return true;
  }
  return false;
}

export function roundCommandsConfirmed(): boolean {
  return !waitingForCommand() && !releaseFailed;
}

function confirmCommand(id: number, failed: boolean): void {
  const command = unconfirmed.get(id);
  if (!command) return;
  if (failed && command === "release") releaseFailed = true;
  unconfirmed.delete(id);
  if (onDrained && !waitingForCommand()) onDrained();
}

export async function drainRoundCommands(budget: number): Promise<boolean> {
  if (waitingForCommand() && budget > 0) {
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        if (onDrained === finish) onDrained = undefined;
        resolve();
      };
      const timer = setTimeout(finish, budget);
      onDrained = finish;
    });
  }
  return roundCommandsConfirmed();
}

const browserEvents = [];
const browserEventSubscribers = new Set<(event: any) => void>();
const pageEventSubscribers = new Map<string, Set<(event: any) => void>>();
const targetStates = new Map();
let captureMcpEvents = false;

// Public event logs may include request headers or form data. Keep only events
// received while the current program has verified control. Discovery and
// internal CDP state continue between programs until a control loss is known.
export function setMcpEventCapture(verified: boolean): void {
  if (!isMcpMode()) return;
  captureMcpEvents = verified;
  if (!verified) {
    browserEvents.length = 0;
    for (const target of targetStates.values()) {
      target.events.length = 0;
      // We won't receive user activity, including the completion of requests
      // started before handoff. Don't carry stale URLs or waits across it.
      if (mcpUserInControl()) {
        target.inflightNetworkRequests.clear();
        target.ignoredFaviconRequestIds.clear();
      }
    }
  }
}
const sessionTargets = new Map();
const childTargets = new Map<string, Set<string>>();
const parentTargets = new Map<string, string>();
let defaultTargetId = null;
let userControlProbeState: "idle" | "probing" | "stopped" = "idle";
let userControlStopError: (Error & { error_code?: string }) | null = null;
let userControlProbeGeneration = 0;
type EgoCdpCallbackRuntime = {
  onCDPMessage?: (payload: string) => void;
  onSendCDPMessageError?: (message: unknown, errorCode?: string) => void;
};
let callbackRuntime: EgoCdpCallbackRuntime | undefined;

export class CdpRequestTimeoutError extends Error {
  readonly code: "EGO_CDP_REQUEST_TIMEOUT" | "EGO_PAGE_UNRESPONSIVE" =
    "EGO_CDP_REQUEST_TIMEOUT";
  readonly method: string;
  readonly timeoutMs: number;
  readonly sessionId?: string;

  constructor(method: string, timeoutMs: number, sessionId?: string) {
    super(`CDP request timed out: ${method}`);
    this.name = "CdpRequestTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
    this.sessionId = sessionId;
  }
}

/**
 * The Page's renderer did not answer a command it has to answer itself.
 * Chromium suspends every renderer-bound command while a main-frame navigation
 * has started but not committed; a hung renderer behaves the same way. It is
 * still a request timeout, so budget-driven retry loops that treat a timeout
 * at their deadline as their own timeout keep doing so.
 */
export class PageUnresponsiveError extends CdpRequestTimeoutError {
  override readonly code = "EGO_PAGE_UNRESPONSIVE";
  readonly waitedMs: number;
  readonly targetId?: string;
  /**
   * The pending navigation was stopped once the wait ran out and the Page
   * answers again; `currentUrl` is what its main frame showed afterwards.
   */
  stopped = false;
  currentUrl?: string;

  constructor(
    method: string,
    waitedMs: number,
    targetId?: string,
    sessionId?: string,
  ) {
    super(method, waitedMs, sessionId);
    this.name = "PageUnresponsiveError";
    this.message = `Page did not answer ${method} within ${waitedMs}ms; its main-frame navigation has not committed or its renderer is unresponsive`;
    this.waitedMs = waitedMs;
    this.targetId = targetId;
  }
}

export function isPageUnresponsiveError(
  error: unknown,
): error is PageUnresponsiveError {
  return (
    error instanceof PageUnresponsiveError ||
    (error instanceof Error &&
      (error as { code?: unknown }).code === "EGO_PAGE_UNRESPONSIVE")
  );
}

export function isCdpRequestTimeoutError(
  error: unknown,
): error is CdpRequestTimeoutError {
  return (
    error instanceof CdpRequestTimeoutError ||
    (Boolean(error) &&
      typeof error === "object" &&
      (error as { code?: unknown }).code === "EGO_CDP_REQUEST_TIMEOUT")
  );
}

/**
 * A CDP command the browser answered with an error. Keep the browser's code
 * and data even when MCP supplies session-specific recovery guidance.
 */
export type CdpCommandError = Error & {
  sessionId?: string;
  method?: string;
  code?: number;
  data?: string;
  extensionPageBlocked?: true;
};

const commandReplyErrors = new WeakSet<Error>();

/** Build the error for the browser's error reply to `method`. */
export function cdpReplyError(
  method: string,
  reply: any,
  sessionId?: string,
): CdpCommandError {
  let message =
    typeof reply === "string" ? reply : reply?.message || "CDP command failed";
  // NodeCdpBridge uses a generic server code even for an extension overriding
  // the virtual New Tab URL. Only replace its specific, CLI-oriented guidance.
  const extensionPageBlocked =
    isMcpMode() &&
    method === "Target.attachToTarget" &&
    reply?.code === -32000 &&
    typeof message === "string" &&
    message.startsWith(
      "ego-browser blocks CDP access to all extensions by default.",
    );
  if (extensionPageBlocked) {
    message = [
      "The browser blocked CDP access to an extension page. Leave it open and do not retry it.",
      "If an extension replaced the start page, open the intended website on a new Page in this session. Use a fresh name and replace the example URL. Do not replay the opening script.",
      "const sitePage = await (await egoRepl.task()).newPage()",
      'await sitePage.goto("https://example.com")',
    ].join("\n");
  }
  const error: CdpCommandError = new Error(message);
  error.method = method;
  if (extensionPageBlocked) error.extensionPageBlocked = true;
  if (typeof reply?.code === "number") error.code = reply.code;
  if (typeof reply?.data === "string" && reply.data) error.data = reply.data;
  if (sessionId) error.sessionId = sessionId;
  commandReplyErrors.add(error);
  return error;
}

/**
 * For a command the script chose itself (page.cdp, task.cdp): say which
 * command the browser refused and why, since "Invalid parameters" alone is the
 * same for every command in the script. Other errors pass through.
 */
export function describeCdpReplyError(error: unknown): unknown {
  if (!(error instanceof Error) || !commandReplyErrors.has(error)) return error;
  const reply = error as CdpCommandError;
  const method = reply.method as string;
  const named = reply.message.includes(method)
    ? reply.message
    : `${method}: ${reply.message}`;
  const described: CdpCommandError = new Error(
    reply.data && !named.includes(reply.data)
      ? `${named} (${reply.data})`
      : named,
    { cause: error },
  );
  described.method = method;
  if (reply.extensionPageBlocked) described.extensionPageBlocked = true;
  if (reply.code !== undefined) described.code = reply.code;
  if (reply.data !== undefined) described.data = reply.data;
  if (reply.sessionId) described.sessionId = reply.sessionId;
  return described;
}

/** The CDP session that issued a failed command is gone. */
export function isSessionLostError(error: unknown): error is CdpCommandError {
  return error instanceof Error && SESSION_LOST.test(error.message);
}

/** A frame or iframe target vanished between enumeration and use. */
export function isFrameLifecycleError(
  error: unknown,
): error is CdpCommandError {
  return error instanceof Error && FRAME_LIFECYCLE_LOST.test(error.message);
}

/** A document swap invalidated a frame's execution context mid-command. */
export function isExecutionContextLostError(error: unknown): error is Error {
  return error instanceof Error && EXECUTION_CONTEXT_LOST.test(error.message);
}

/**
 * A frame or its session disappeared mid-operation. Callers that have not yet
 * dispatched input may rediscover frame sessions and retry.
 */
export function isRetryableFrameLifecycleError(
  error: unknown,
): error is CdpCommandError {
  return isSessionLostError(error) || isFrameLifecycleError(error);
}

/**
 * Signals that a modal JavaScript dialog prevented a CDP command from
 * completing. The dialog remains open; Page-level code decides whether to
 * expose it in an action receipt or surface this error to the caller.
 */
export class PageDialogOpenedError extends Error {
  readonly code = "EGO_PAGE_DIALOG_OPENED";
  readonly method: string;
  readonly sessionId: string;
  readonly dialog: Record<string, unknown>;

  constructor(
    method: string,
    sessionId: string,
    dialog: Record<string, unknown>,
    { alreadyOpen = false }: { alreadyOpen?: boolean } = {},
  ) {
    const kind =
      typeof dialog.type === "string" && dialog.type
        ? `JavaScript ${dialog.type} dialog`
        : "JavaScript dialog";
    const text =
      typeof dialog.message === "string" && dialog.message
        ? ` (${JSON.stringify(dialog.message)})`
        : "";
    const situation = alreadyOpen
      ? `${method} cannot run while a ${kind}${text} is open`
      : `a ${kind}${text} opened while ${method} was running`;
    super(
      `${situation}; call page.acceptDialog() or page.dismissDialog() first before other page commands`,
    );
    this.name = "PageDialogOpenedError";
    this.method = method;
    this.sessionId = sessionId;
    this.dialog = { ...dialog };
  }
}

export function isPageDialogOpenedError(
  error: unknown,
): error is PageDialogOpenedError {
  return (
    error instanceof PageDialogOpenedError ||
    (Boolean(error) &&
      typeof error === "object" &&
      (error as { code?: unknown }).code === "EGO_PAGE_DIALOG_OPENED")
  );
}

export type FileChooserOpenedEvent = {
  backendNodeId: number;
  frameId?: string;
  mode?: "selectSingle" | "selectMultiple";
};

export type FileChooserInterception = {
  ready: Promise<void>;
  event: Promise<FileChooserOpenedEvent>;
  peek(): FileChooserOpenedEvent | undefined;
  dispose(reason?: Error): Promise<void>;
};

function targetState(targetId) {
  let target = targetStates.get(targetId);
  if (!target) {
    target = {
      sessionId: null,
      sessionAt: 0,
      sessionInflight: null,
      events: [],
      egoAutomationEnabled: false,
      pageEventsEnabled: false,
      pageEnableInflight: null,
      networkDomainEnabled: false,
      networkEnableInflight: null,
      autoAttachEnabled: false,
      autoAttachInflight: null,
      inflightNetworkRequests: new Map<
        string,
        {
          requestId: string;
          frameId?: string;
          loaderId?: string;
          type?: string;
          url?: string;
        }
      >(),
      ignoredFaviconRequestIds: new Set<string>(),
      lastNetworkActivityAt: state.now(),
      pendingDialog: null,
      fileChooserInterception: null,
    };
    targetStates.set(targetId, target);
  }
  return target;
}

function registerSession(targetId, sessionId) {
  const target = targetState(targetId);
  if (target.sessionId === sessionId) {
    target.sessionAt = Date.now();
    sessionTargets.set(sessionId, targetId);
    return;
  }
  if (target.sessionId && target.sessionId !== sessionId) {
    sessionTargets.delete(target.sessionId);
  }
  target.sessionId = sessionId;
  target.sessionAt = Date.now();
  target.egoAutomationEnabled = false;
  target.pageEventsEnabled = false;
  target.pageEnableInflight = null;
  target.networkDomainEnabled = false;
  target.networkEnableInflight = null;
  target.autoAttachEnabled = false;
  target.autoAttachInflight = null;
  target.inflightNetworkRequests.clear();
  target.ignoredFaviconRequestIds.clear();
  target.lastNetworkActivityAt = state.now();
  target.pendingDialog = null;
  sessionTargets.set(sessionId, targetId);
}

function registerTargetParent(targetId: string, parentTargetId: string) {
  const previousParent = parentTargets.get(targetId);
  if (previousParent === parentTargetId) {
    // A renderer swap can reattach the same frame target after a new document
    // request has already started in the parent session.
    migrateFrameRequests(targetId, parentTargetId);
    return;
  }
  if (previousParent) {
    const previousChildren = childTargets.get(previousParent);
    previousChildren?.delete(targetId);
    if (previousChildren?.size === 0) childTargets.delete(previousParent);
  }
  parentTargets.set(targetId, parentTargetId);
  let children = childTargets.get(parentTargetId);
  if (!children) {
    children = new Set();
    childTargets.set(parentTargetId, children);
  }
  children.add(targetId);
  migrateFrameRequests(targetId, parentTargetId);
}

function migrateFrameRequests(targetId: string, parentTargetId: string): void {
  const destination = targetState(targetId);
  const rootTargetId = pageRootTargetId(parentTargetId);
  for (const sourceTargetId of pageTreeTargetIds(rootTargetId)) {
    if (sourceTargetId === targetId) continue;
    const source = targetStates.get(sourceTargetId);
    if (!source) continue;
    for (const [requestId, request] of source.inflightNetworkRequests) {
      if (request.frameId !== targetId) continue;
      source.inflightNetworkRequests.delete(requestId);
      destination.inflightNetworkRequests.set(requestId, request);
      destination.lastNetworkActivityAt = Math.max(
        destination.lastNetworkActivityAt,
        source.lastNetworkActivityAt,
      );
    }
  }
}

function pageRootTargetId(targetId: string): string {
  let current = targetId;
  const visited = new Set<string>();
  while (parentTargets.has(current) && !visited.has(current)) {
    visited.add(current);
    current = parentTargets.get(current)!;
  }
  return current;
}

function pageTreeTargetIds(rootTargetId: string): string[] {
  const result: string[] = [];
  const visit = (targetId: string) => {
    result.push(targetId);
    for (const childTargetId of childTargets.get(targetId) || []) {
      visit(childTargetId);
    }
  };
  visit(rootTargetId);
  return result;
}

function unregisterTargetParent(targetId: string) {
  const parentTargetId = parentTargets.get(targetId);
  if (!parentTargetId) return;
  parentTargets.delete(targetId);
  const siblings = childTargets.get(parentTargetId);
  siblings?.delete(targetId);
  if (siblings?.size === 0) childTargets.delete(parentTargetId);
}

function clearTargetSession(targetId, { remove = false } = {}) {
  const target = targetStates.get(targetId);
  if (!target) return;
  rejectFileChooserInterception(
    target,
    new Error("file chooser session was detached"),
  );
  if (target.sessionId) {
    sessionTargets.delete(target.sessionId);
  }
  if (remove) {
    targetStates.delete(targetId);
    if (defaultTargetId === targetId) defaultTargetId = null;
    return;
  }
  target.sessionId = null;
  target.sessionAt = 0;
  target.sessionInflight = null;
  target.events.length = 0;
  target.egoAutomationEnabled = false;
  target.pageEventsEnabled = false;
  target.pageEnableInflight = null;
  target.networkDomainEnabled = false;
  target.networkEnableInflight = null;
  target.autoAttachEnabled = false;
  target.autoAttachInflight = null;
  target.inflightNetworkRequests.clear();
  target.ignoredFaviconRequestIds.clear();
  target.lastNetworkActivityAt = state.now();
  target.pendingDialog = null;
  target.fileChooserInterception = null;
}

function clearTargetSessionTree(targetId: string, { remove = false } = {}) {
  for (const childTargetId of [...(childTargets.get(targetId) || [])]) {
    clearTargetSessionTree(childTargetId, { remove: true });
  }
  clearTargetSession(targetId, { remove });
  if (remove) {
    childTargets.delete(targetId);
    unregisterTargetParent(targetId);
  }
}

function capEvents(events) {
  if (events.length > MAX_BUFFERED_EVENTS) {
    events.splice(0, events.length - MAX_BUFFERED_EVENTS);
  }
}

export function isBrowserRuntime() {
  return Boolean(
    globalThis.ego && typeof globalThis.ego.sendCDPMessage === "function",
  );
}

export function browserEgo() {
  if (!globalThis.ego) {
    throw new Error("browser runtime is not available");
  }
  return globalThis.ego;
}

/** Keep exceptions from crossing the native-to-JavaScript callback boundary. */
function guardNativeCallback(label: string, callback: () => void): void {
  try {
    callback();
  } catch (error) {
    try {
      console.error(`[ego-browser] ${label} failed:`, error);
    } catch {
      // Error reporting must not re-enter the native callback failure.
    }
  }
}

function dispatchCdpMessage(payload: string): void {
  guardNativeCallback("onCDPMessage", () => handleMessage(payload));
}

function dispatchCdpSendError(message: unknown, errorCode?: string): void {
  guardNativeCallback("onSendCDPMessageError", () =>
    handleSendError(message, errorCode),
  );
}

function bindRuntimeCallbacks(runtime: EgoCdpCallbackRuntime): void {
  if (callbackRuntime && callbackRuntime !== runtime) {
    releaseRuntimeCallbacks(callbackRuntime);
  }
  runtime.onCDPMessage = dispatchCdpMessage;
  runtime.onSendCDPMessageError = dispatchCdpSendError;
  callbackRuntime = runtime;
}

/** Release only callbacks installed by this runtime, preserving foreign owners. */
export function releaseRuntimeCallbacks(
  runtime: EgoCdpCallbackRuntime | undefined = callbackRuntime,
): void {
  if (!runtime) return;
  if (runtime.onCDPMessage === dispatchCdpMessage) {
    runtime.onCDPMessage = undefined;
  }
  if (runtime.onSendCDPMessageError === dispatchCdpSendError) {
    runtime.onSendCDPMessageError = undefined;
  }
  if (callbackRuntime === runtime) callbackRuntime = undefined;
}

/** Stop all runtime work before an embedded Node context is discarded. */
export function disposeBrowserRuntime(
  runtime: EgoCdpCallbackRuntime | undefined = callbackRuntime,
): void {
  releaseRuntimeCallbacks(runtime);
  rejectAllPending(new Error("ego-browser runtime was disposed"));
  browserEventSubscribers.clear();
  pageEventSubscribers.clear();
  invalidateSession();
}

/** Subscribe to Target/Browser events without consuming the legacy event queue. */
export function subscribeBrowserEvents(
  listener: (event: any) => void,
): () => void {
  if (typeof listener !== "function") {
    throw new TypeError("browser event listener must be a function");
  }
  browserEventSubscribers.add(listener);
  return () => browserEventSubscribers.delete(listener);
}

/** Subscribe to session events for one browser target. */
export function subscribePageEvents(
  targetId: string,
  listener: (event: any) => void,
): () => void {
  if (typeof targetId !== "string" || targetId.length === 0) {
    throw new TypeError("page event subscription requires a targetId");
  }
  if (typeof listener !== "function") {
    throw new TypeError("page event listener must be a function");
  }
  let listeners = pageEventSubscribers.get(targetId);
  if (!listeners) {
    listeners = new Set();
    pageEventSubscribers.set(targetId, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
    if (listeners?.size === 0) pageEventSubscribers.delete(targetId);
  };
}

/**
 * Commands a cancelled site plugin may still send: releasing input already
 * pressed (key-up, mouse release, touch end/cancel, drag cancel) and undoing
 * browser state it set up (file chooser interception, remote objects). They
 * only clean up, so letting them through avoids leaving keys held or
 * interception enabled; every other command from it is rejected.
 */
function isAllowedAfterCancel(method: string, params: any): boolean {
  const type = params?.type;
  return (
    (method === "Input.dispatchKeyEvent" && type === "keyUp") ||
    (method === "Input.dispatchMouseEvent" && type === "mouseReleased") ||
    (method === "Input.dispatchTouchEvent" &&
      (type === "touchEnd" || type === "touchCancel")) ||
    (method === "Input.dispatchDragEvent" && type === "dragCancel") ||
    (method === "Page.setInterceptFileChooserDialog" &&
      params?.enabled === false) ||
    method === "Runtime.releaseObject" ||
    method === "Runtime.releaseObjectGroup"
  );
}

// ---------------------------------------------------------------------------
// Input held by cancellable code (site plugins)
//
// A plugin can time out between pressing and releasing input (a key-down,
// then a delay before its key-up). Unreferenced timers let the round's
// process exit before the release, leaving the key or button held in the
// browser. Input pressed under an ambient abort signal is therefore recorded
// until released, and releaseHeldInput() sends the releases on cancellation.

type HeldInput = {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
  /** Owner of the session, so cleanup can reselect it through the gate. */
  targetId?: string;
  spaceId?: number;
};

let gateSpaceProvider: () => number | undefined = () => undefined;

/** The native gate reports the task space the current operation runs in. */
export function setGateSpaceProvider(provider: () => number | undefined) {
  gateSpaceProvider = provider;
}
const heldInput = new WeakMap<AbortSignal, Map<string, HeldInput>>();
/**
 * The cleanup records that hold each pressed key, button or touch now. A press
 * by anyone else (the Agent, another plugin) takes it over, so a plugin's
 * cleanup never releases input the new owner still holds.
 */
const pressOwners = new Map<string, Map<string, HeldInput>>();

// A dialog may interrupt a press before the matching release is even sent.
// Keep only the missing releases and interception resets, never a user action
// to replay. The next program must be able to resolve that dialog.
const dialogCleanup = new Map<string, HeldInput>();
const recoveringDialog = new AsyncLocalStorage<boolean>();

export function runDialogRecovery<T>(operation: () => T): T {
  return isMcpMode() ? recoveringDialog.run(true, operation) : operation();
}

export function requireDialogRecovery(): void {
  if (dialogCleanup.size && !recoveringDialog.getStore()) {
    throw new Error(
      "Input cleanup is waiting for a JavaScript dialog. Call page.acceptDialog() or page.dismissDialog() first.",
    );
  }
}

export function deferDialogRelease(signal: AbortSignal, key: string): boolean {
  if (!isMcpMode()) return false;
  const held = heldInput.get(signal);
  const entry = held?.get(key);
  if (!entry?.sessionId || !pendingDialog(entry.sessionId)) return false;
  dialogCleanup.set(key, entry);
  if (pressOwners.get(key) === held) pressOwners.delete(key);
  held.delete(key);
  return true;
}

export async function finishDialogCleanup(sessionId: string): Promise<void> {
  if (!dialogCleanup.size) return;
  const targetId = sessionTargets.get(sessionId);
  for (const [key, entry] of dialogCleanup) {
    if (
      pageRootTargetId(entry.targetId) !== targetId ||
      pendingDialog(sessionId)
    )
      continue;
    try {
      const destination = targetStates.get(entry.targetId)?.sessionId;
      if (!destination) throw new Error("The dialog input session was lost.");
      await browserCdp(entry.method, entry.params, destination, 1_000);
      dialogCleanup.delete(key);
    } catch (error) {
      if (!isPageDialogOpenedError(error)) markMcpCleanupFailure();
      throw error;
    }
  }
}

function pressKey(
  method: string,
  params: any,
  sessionId?: string,
): string | undefined {
  const type = params?.type;
  if (
    method === "Input.dispatchKeyEvent" &&
    (type === "keyDown" || type === "rawKeyDown")
  ) {
    return `key:${sessionId}:${params.code || params.key}`;
  }
  if (method === "Input.dispatchMouseEvent" && type === "mousePressed") {
    return `mouse:${sessionId}:${params.button}`;
  }
  if (method === "Input.dispatchTouchEvent" && type === "touchStart") {
    return `touch:${sessionId}`;
  }
  return undefined;
}

function releaseKey(
  method: string,
  params: any,
  sessionId?: string,
): string | undefined {
  const type = params?.type;
  if (method === "Input.dispatchKeyEvent" && type === "keyUp") {
    return `key:${sessionId}:${params.code || params.key}`;
  }
  if (method === "Input.dispatchMouseEvent" && type === "mouseReleased") {
    return `mouse:${sessionId}:${params.button}`;
  }
  if (
    method === "Input.dispatchTouchEvent" &&
    (type === "touchEnd" || type === "touchCancel")
  ) {
    return `touch:${sessionId}`;
  }
  return undefined;
}

function trackHeldInput(
  method: string,
  params: any,
  sessionId?: string,
): (() => void) | undefined {
  if (!method.startsWith("Input.")) return undefined;
  const signal = ambientAbortSignal();
  const released = releaseKey(method, params, sessionId);
  if (released) {
    // Drop the cleanup record of the caller that pressed it. MCP does
    // this at dispatch, while CLI waits for the release to succeed.
    const owner = pressOwners.get(released);
    const mine = signal ? heldInput.get(signal) : undefined;
    return () => {
      mine?.delete(released);
      if (pressOwners.get(released) !== owner) return;
      owner?.delete(released);
      pressOwners.delete(released);
    };
  }
  const pressed = pressKey(method, params, sessionId);
  if (!pressed) return undefined;
  const previous = pressOwners.get(pressed);
  const mine = signal ? heldInput.get(signal) : undefined;
  if (previous && previous !== mine) previous.delete(pressed);
  pressOwners.delete(pressed);
  if (!signal) return undefined;
  let held = mine;
  if (!held) heldInput.set(signal, (held = new Map()));
  pressOwners.set(pressed, held);
  const target = {
    method,
    sessionId,
    targetId: sessionId ? sessionTargets.get(sessionId) : undefined,
    spaceId: gateSpaceProvider(),
  };
  if (method === "Input.dispatchKeyEvent") {
    held.set(pressed, {
      ...target,
      params: {
        type: "keyUp",
        key: params.key,
        code: params.code,
        windowsVirtualKeyCode: params.windowsVirtualKeyCode,
        nativeVirtualKeyCode: params.nativeVirtualKeyCode,
      },
    });
  } else if (method === "Input.dispatchMouseEvent") {
    held.set(pressed, {
      ...target,
      params: {
        // CDP cannot cancel a press, and a release over the pressed element
        // clicks it, so a cancelled plugin's click would still happen. The
        // browser clicks the common ancestor of the press and release
        // targets: release outside the viewport, where that is only <html>.
        type: "mouseReleased",
        x: -10,
        y: -10,
        button: params.button,
        clickCount: params.clickCount ?? 1,
      },
    });
  } else {
    held.set(pressed, {
      ...target,
      params: { type: "touchCancel", touchPoints: [] },
    });
  }
  return undefined;
}

/**
 * Forget a press recorded against `sessionId`, when the command is about to
 * be sent again on another session after the first was lost.
 */
function forgetHeldPress(method: string, params: any, sessionId?: string) {
  const signal = ambientAbortSignal();
  const pressed = pressKey(method, params, sessionId);
  if (!pressed) return;
  const held = signal && heldInput.get(signal);
  if (pressOwners.get(pressed) === held) pressOwners.delete(pressed);
  held?.delete(pressed);
}

/** Input still held by code that ran under `signal`, keyed for release. */
export function heldInputEntries(
  signal: AbortSignal,
): Array<[string, HeldInput]> {
  return [...(heldInput.get(signal) ?? [])];
}

const inputCleanedUp = new WeakSet<AbortSignal>();

/** Cleanup ran for `signal`: drop the cancelled code's late input. */
export function markInputCleanedUp(signal: AbortSignal): void {
  inputCleanedUp.add(signal);
}

/** Forget a held input once its release was sent. */
export function markInputReleased(signal: AbortSignal, key: string): void {
  heldInput.get(signal)?.delete(key);
}

// Background target setup is shared by callers across rounds. Keep calls
// made by user code through page.cdp() on the normal receipt path.
function sharedCdp(method: string, params: object, sessionId: string) {
  return rawCdp(method, params, sessionId, undefined, true);
}

function rawCdp(
  method,
  params: any = {},
  sessionId = undefined,
  timeoutMs = responseTimeoutMs(),
  sharedSetup = false,
) {
  try {
    if (!isAllowedAfterCancel(method, params)) {
      if (mcpUserInControl()) throw new Error("The current task has stopped.");
      throwIfAmbientAborted();
    }
  } catch (error) {
    return Promise.reject(error);
  }
  const runtime = browserEgo();
  bindRuntimeCallbacks(runtime);
  const id = nextMessageId++;
  const payload = JSON.stringify({
    id,
    method,
    params,
    ...(sessionId ? { sessionId } : {}),
  });
  // A request issued by a site plugin is abandoned on the SDK side when that
  // plugin is cancelled (the browser may still finish it): the operation
  // awaiting it unwinds at once and frees its gate lease in order.
  const cancelSignal = ambientAbortSignal();
  if (cancelSignal?.aborted) {
    timeoutMs = Math.min(timeoutMs, CLEANUP_AFTER_CANCEL_TIMEOUT_MS);
  }
  return new Promise<any>((resolve, reject) => {
    const onCancel = () => {
      if (!pending.has(id)) return;
      clearTimeout(timer);
      pending.delete(id);
      reject(cancelSignal!.reason);
    };
    const timer = setTimeout(() => {
      cancelSignal?.removeEventListener("abort", onCancel);
      pending.delete(id);
      // Commands sent outside browserCdp() skip its dialog check. Name the
      // dialog if one is what stalled this command.
      const dialog =
        sessionId && !DIALOG_SAFE_METHOD(method)
          ? pendingDialog(sessionId)
          : null;
      reject(
        dialog
          ? new PageDialogOpenedError(method, sessionId, dialog, {
              alreadyOpen: true,
            })
          : new CdpRequestTimeoutError(method, timeoutMs, sessionId),
      );
    }, timeoutMs);
    pending.set(id, {
      method,
      sessionId,
      resolve: (response) => {
        clearTimeout(timer);
        cancelSignal?.removeEventListener("abort", onCancel);
        resolve(response);
      },
      reject: (error) => {
        clearTimeout(timer);
        cancelSignal?.removeEventListener("abort", onCancel);
        reject(error);
      },
    });
    cancelSignal?.addEventListener("abort", onCancel, { once: true });
    try {
      const released = isMcpMode() && trackHeldInput(method, params, sessionId);
      if (isMcpMode())
        unconfirmed.set(
          id,
          released
            ? "release"
            : sharedSetup || readOnlyProbes.has(method)
              ? "probe"
              : "command",
        );
      runtime.sendCDPMessage(payload);
      // A release can submit a form. Once dispatched, only its original
      // receipt can settle it. Never send a cleanup release on timeout.
      if (released) released();
    } catch (error) {
      unconfirmed.delete(id);
      clearTimeout(timer);
      cancelSignal?.removeEventListener("abort", onCancel);
      pending.delete(id);
      reject(buildEgoError(error));
    }
  });
}

export async function browserCdp(
  method,
  params: any = {},
  sessionId = undefined,
  timeoutMs = responseTimeoutMs(),
) {
  if (!isAllowedAfterCancel(method, params)) throwIfAmbientAborted();
  // Once a cancelled plugin's held input was released by its cleanup, its own
  // late releases are dropped: the Agent may have pressed that key since.
  const ambient = ambientAbortSignal();
  if (ambient?.aborted && method.startsWith("Input.")) {
    if (inputCleanedUp.has(ambient)) return {};
    // MCP cleanup releases held input outside the aborted context. A
    // cancelled operation's finally block must not release it a second time.
    if (isMcpMode() && releaseKey(method, params, sessionId)) return {};
  }
  return sendBrowserCdp(method, params, sessionId, timeoutMs);
}

async function sendBrowserCdp(
  method,
  params: any = {},
  sessionId = undefined,
  timeoutMs = responseTimeoutMs(),
) {
  // Test mock: cdpOverride bypasses everything including session injection.
  // Include the effective timeout so tests can verify timing contracts without
  // waiting for a real CDP deadline.
  if (state.cdpOverride) {
    const released = trackHeldInput(method, params, sessionId);
    const response = await state.cdpOverride(
      method,
      params,
      sessionId,
      timeoutMs,
    );
    released?.();
    return response;
  }
  const explicit = sessionId !== undefined;
  let effective = sessionId;
  if (!explicit && !BROWSER_LEVEL(method)) {
    effective = await ensureSession();
  }
  // Held input is recorded with the session actually used, so cleanup
  // releases it in that tab even if the default target changes meanwhile.
  // MCP records input in rawCdp(), after its final interruption check.
  const dialog =
    effective && !DIALOG_SAFE_METHOD(method) ? pendingDialog(effective) : null;
  if (dialog) {
    throw new PageDialogOpenedError(method, effective, dialog, {
      alreadyOpen: true,
    });
  }
  // A rejected attempt while a modal is already open never reached Chromium.
  const released = isMcpMode()
    ? undefined
    : trackHeldInput(method, params, effective);
  const handling =
    method === "Page.handleJavaScriptDialog"
      ? targetStates.get(sessionTargets.get(effective))
      : undefined;
  const previousDialog = handling?.pendingDialog;
  try {
    const response = await rawCdp(method, params, effective, timeoutMs);
    if (isMcpMode() && handling && handling.pendingDialog === previousDialog)
      handling.pendingDialog = null;
    recordCommandState(method, params, effective, response);
    released?.();
    return response;
  } catch (error) {
    const lost = SESSION_LOST.test(error?.message || "");
    if (
      lost &&
      !explicit &&
      !BROWSER_LEVEL(method) &&
      !(isMcpMode() && method.startsWith("Input."))
    ) {
      const lostTargetId = effective
        ? sessionTargets.get(effective)
        : defaultTargetId;
      if (lostTargetId) clearTargetSession(lostTargetId);
      const fresh = await ensureSession(lostTargetId);
      // The input is re-sent on the fresh session: track it there, or
      // cleanup would try to release it on the dead one.
      forgetHeldPress(method, params, effective);
      const releasedFresh = trackHeldInput(method, params, fresh);
      const response = await rawCdp(method, params, fresh, timeoutMs);
      recordCommandState(method, params, fresh, response);
      released?.();
      releasedFresh?.();
      return response;
    }
    throw error;
  }
}

function recordCommandState(method, params, sessionId, response) {
  if (method === "Target.attachToTarget") {
    const attachedSessionId = response.result?.sessionId || response.sessionId;
    if (params?.targetId && attachedSessionId) {
      registerSession(params.targetId, attachedSessionId);
      enableEgoAutomation(attachedSessionId);
    }
    return;
  }
  if (method === "Target.detachFromTarget" && params?.sessionId) {
    const targetId = sessionTargets.get(params.sessionId);
    if (targetId) clearTargetSession(targetId);
    return;
  }
  if (!sessionId) return;
  const targetId = sessionTargets.get(sessionId);
  if (!targetId) return;
  const target = targetStates.get(targetId);
  if (!target) return;
  if (method === "Network.enable") {
    if (!target.networkDomainEnabled) {
      target.lastNetworkActivityAt = state.now();
    }
    target.networkDomainEnabled = true;
  }
  if (method === "Network.disable") {
    target.networkDomainEnabled = false;
    target.inflightNetworkRequests.clear();
    target.ignoredFaviconRequestIds.clear();
    target.lastNetworkActivityAt = state.now();
  }
  if (method === "Target.setAutoAttach") {
    target.autoAttachEnabled = params?.autoAttach === true;
  }
}

export async function ensureSession(
  requestedTargetId = undefined,
  timeoutMs = responseTimeoutMs(),
) {
  const cachedTargetId =
    requestedTargetId || state.preferredTargetId || defaultTargetId;
  const cached = cachedTargetId ? targetStates.get(cachedTargetId) : undefined;
  // Session setup is best-effort and shared: an unanswered request keeps
  // running for later callers, while this caller's wait stays short so that
  // the command it actually came for gets the rest of its budget.
  const setupWaitMs = Math.min(Math.max(1, timeoutMs), SESSION_SETUP_WAIT_MS);
  if (cached?.sessionId && Date.now() - cached.sessionAt < SESSION_TTL_MS) {
    await Promise.all([
      enablePageEvents(cached.sessionId, setupWaitMs),
      enableNetworkTrackingForSession(cached.sessionId, false, setupWaitMs),
      enableOopifAutoAttach(cached.sessionId, setupWaitMs),
    ]);
    cached.sessionAt = Date.now();
    return cached.sessionId;
  }

  let targetId = requestedTargetId;
  if (!targetId) {
    const result: any = await invokeEgo("listTabs", () =>
      browserEgo().listTabs(),
    );
    const tabs = result?.tabs || result?.targetInfos || [];
    const preferred = state.preferredTargetId
      ? tabs.find((tab) => tab.targetId === state.preferredTargetId)
      : null;
    const active =
      preferred || tabs.find((tab) => tab.active) || tabs[tabs.length - 1];
    if (!active) {
      throw new Error("no active tab to attach session");
    }
    targetId = active.targetId;
  }

  defaultTargetId = targetId;
  const target = targetState(targetId);
  if (target.sessionInflight) {
    return abortableWait(target.sessionInflight);
  }
  // Shared by every caller that needs this session: start it as shared work,
  // so a cancelled plugin's cleanup cannot unref its timers.
  target.sessionInflight = runAsSharedWork(async () => {
    try {
      if (!target.sessionId) {
        const attached = await rawCdp(
          "Target.attachToTarget",
          { targetId, flatten: true },
          undefined,
          timeoutMs,
        );
        const sessionId = attached.result?.sessionId || attached.sessionId;
        if (!sessionId) {
          throw new Error("Target.attachToTarget returned no sessionId");
        }
        registerSession(targetId, sessionId);
      }
      enableEgoAutomation(target.sessionId);
      await Promise.all([
        enablePageEvents(target.sessionId, setupWaitMs),
        enableNetworkTrackingForSession(target.sessionId, false, setupWaitMs),
        enableOopifAutoAttach(target.sessionId, setupWaitMs),
      ]);
      target.sessionAt = Date.now();
      return target.sessionId;
    } finally {
      target.sessionInflight = null;
    }
  });
  return abortableWait(target.sessionInflight);
}

/**
 * The session attachment in progress for a target, if any. It is shared work
 * that keeps sending setup commands after a cancelled caller stopped waiting
 * for it, so the native gate keeps the caller's space selected until it ends.
 */
export function sessionAttachInProgress(
  targetId: string,
): Promise<unknown> | null {
  return targetStates.get(targetId)?.sessionInflight ?? null;
}

/**
 * Attach sessions for every live OOPIF that belongs to one top-level Page.
 * Standard CDP reports an iframe target's parent as a frame id. The frame tree
 * and target metadata together recover the nearest Page/OOPIF target ancestor
 * without admitting unrelated iframe targets.
 */
export async function ensureFrameSessions(
  pageTargetId: string,
  timeoutMs = responseTimeoutMs(),
) {
  if (typeof pageTargetId !== "string" || pageTargetId.length === 0) {
    throw new TypeError("ensureFrameSessions requires a non-empty targetId");
  }
  const startedAt = state.now();
  const deadline = startedAt + Math.max(1, timeoutMs);
  const remaining = () => Math.max(1, deadline - state.now());
  const pageSessionId = await ensureSession(pageTargetId, remaining());
  let response;
  let frameTreeResponse;
  try {
    [response, frameTreeResponse] = await Promise.all([
      browserCdp("Target.getTargets", {}, undefined, remaining()),
      browserCdp("Page.getFrameTree", {}, pageSessionId, remaining()),
    ]);
  } catch (error) {
    // The browser process answers Target.getTargets on its own, so a frame
    // tree timeout means the Page's renderer did not answer within the budget
    // this call had left: name that instead of the last command sent.
    if (
      isCdpRequestTimeoutError(error) &&
      error.method === "Page.getFrameTree"
    ) {
      throw new PageUnresponsiveError(
        "Page.getFrameTree",
        state.now() - startedAt,
        pageTargetId,
        pageSessionId,
      );
    }
    throw error;
  }
  const targetInfos =
    response?.result?.targetInfos || response?.targetInfos || [];
  const frameTree =
    frameTreeResponse?.result?.frameTree || frameTreeResponse?.frameTree;
  const frameParents = new Map<string, string | undefined>();
  const collectFrameGraph = (
    tree: any,
    recursiveParentId: string | undefined,
  ) => {
    const frameId = tree?.frame?.id;
    if (typeof frameId !== "string") return;
    const protocolParentId = tree?.frame?.parentId;
    frameParents.set(
      frameId,
      typeof protocolParentId === "string"
        ? protocolParentId
        : recursiveParentId,
    );
    for (const child of tree?.childFrames || []) {
      collectFrameGraph(child, frameId);
    }
  };
  if (frameTree) collectFrameGraph(frameTree, undefined);
  const rootFrameId = frameTree?.frame?.id;

  const iframeInfos = targetInfos.filter(
    (info) => info?.type === "iframe" && typeof info.targetId === "string",
  );
  const iframeInfoByTarget = new Map(
    iframeInfos.map((info) => [info.targetId as string, info]),
  );
  const reportedParentFrameId = (info: any): string | undefined => {
    const parentFrameId = info?.parentFrameId ?? info?.parentId;
    return typeof parentFrameId === "string" ? parentFrameId : undefined;
  };
  const parentFrameIdOf = (frameId: string): string | undefined => {
    if (frameParents.has(frameId)) return frameParents.get(frameId);
    return reportedParentFrameId(iframeInfoByTarget.get(frameId));
  };
  const ancestryToPage = (
    frameId: string,
  ): { belongs: boolean; depth: number } => {
    let current: string | undefined = frameId;
    let depth = 0;
    const visited = new Set<string>();
    while (current && !visited.has(current)) {
      if (current === pageTargetId || current === rootFrameId) {
        return { belongs: true, depth };
      }
      visited.add(current);
      current = parentFrameIdOf(current);
      depth += 1;
    }
    return { belongs: false, depth };
  };

  const descendants = iframeInfos
    .map((info) => ({ info, ancestry: ancestryToPage(info.targetId) }))
    .filter(({ ancestry }) => ancestry.belongs)
    .sort((left, right) => left.ancestry.depth - right.ancestry.depth)
    .map(({ info }) => info);
  const liveTargetIds = new Set(
    descendants.map((info) => info.targetId as string),
  );
  const allLiveIframeTargetIds = new Set(
    iframeInfos.map((info) => info.targetId as string),
  );
  const knownDescendants: string[] = [];
  const collectKnownDescendants = (parentTargetId: string) => {
    for (const childTargetId of childTargets.get(parentTargetId) || []) {
      knownDescendants.push(childTargetId);
      collectKnownDescendants(childTargetId);
    }
  };
  collectKnownDescendants(pageTargetId);
  for (const knownTargetId of [...knownDescendants].reverse()) {
    // Target.getTargets and Page.getFrameTree are separate snapshots. A live
    // target can momentarily be absent from the frame tree during a swap, so
    // only target disappearance is authoritative enough to discard a session.
    if (!allLiveIframeTargetIds.has(knownTargetId)) {
      clearTargetSessionTree(knownTargetId, { remove: true });
    }
  }
  for (const knownTargetId of knownDescendants) {
    if (
      allLiveIframeTargetIds.has(knownTargetId) &&
      !liveTargetIds.has(knownTargetId)
    ) {
      const info = iframeInfoByTarget.get(knownTargetId);
      if (info) {
        descendants.push(info);
        liveTargetIds.add(knownTargetId);
      }
    }
  }

  const nearestTargetParent = (info: any): string => {
    const ancestry = ancestryToPage(info.targetId);
    if (!ancestry.belongs) {
      const knownParentTargetId = parentTargets.get(info.targetId);
      if (knownParentTargetId) return knownParentTargetId;
    }
    let current = parentFrameIdOf(info.targetId);
    const visited = new Set<string>();
    while (current && !visited.has(current)) {
      if (current === pageTargetId || current === rootFrameId) {
        return pageTargetId;
      }
      if (liveTargetIds.has(current)) return current;
      visited.add(current);
      current = parentFrameIdOf(current);
    }
    return pageTargetId;
  };

  const sessionByTarget = new Map<string, string>([
    [pageTargetId, pageSessionId],
  ]);
  const vanishedTargetIds = new Set<string>();
  for (const info of descendants) {
    let sessionId: string;
    try {
      sessionId = await ensureSession(info.targetId, remaining());
    } catch (error) {
      // Target.getTargets is a snapshot: an OOPIF can be destroyed between
      // enumeration and attach. Such a frame is no longer part of the page, so
      // drop it rather than fail (or restart) the whole discovery. Errors on
      // the Page target itself are raised by ensureSession above and are not
      // retried here.
      if (!isRetryableFrameLifecycleError(error)) throw error;
      vanishedTargetIds.add(info.targetId);
      liveTargetIds.delete(info.targetId);
      clearTargetSessionTree(info.targetId, { remove: true });
      continue;
    }
    registerTargetParent(info.targetId, nearestTargetParent(info));
    sessionByTarget.set(info.targetId, sessionId);
  }

  const sessions = new Map<string, string>() as Map<string, string> & {
    parentFrameIds?: ReadonlyMap<string, string | undefined>;
  };
  const collectFrameSessions = (
    tree: any,
    inheritedSessionId: string,
    isRoot = false,
  ) => {
    const frameId = tree?.frame?.id;
    if (typeof frameId !== "string" || vanishedTargetIds.has(frameId)) return;
    const sessionId = sessionByTarget.get(frameId) || inheritedSessionId;
    if (!isRoot) sessions.set(frameId, sessionId);
    for (const child of tree?.childFrames || []) {
      collectFrameSessions(child, sessionId);
    }
  };
  if (frameTree) collectFrameSessions(frameTree, pageSessionId, true);
  for (const info of descendants) {
    if (vanishedTargetIds.has(info.targetId)) continue;
    if (!sessions.has(info.targetId)) {
      sessions.set(info.targetId, sessionByTarget.get(info.targetId)!);
    }
  }
  sessions.parentFrameIds = new Map(
    [...sessions.keys()].map((frameId) => [frameId, parentFrameIdOf(frameId)]),
  );
  return sessions;
}

export function invalidateSession(targetId = undefined) {
  if (targetId) {
    clearTargetSessionTree(targetId, { remove: true });
    return;
  }
  for (const knownTargetId of [...targetStates.keys()]) {
    clearTargetSession(knownTargetId, { remove: true });
  }
  browserEvents.length = 0;
  childTargets.clear();
  parentTargets.clear();
  defaultTargetId = null;
  resetUserControlProbe();
}

export function setPreferredTarget(targetId) {
  state.preferredTargetId = targetId || null;
}

export function clearPreferredTarget() {
  state.preferredTargetId = null;
}

export function drainBrowserEvents(sessionId = undefined) {
  const targetId = sessionId
    ? sessionTargets.get(sessionId)
    : state.preferredTargetId || defaultTargetId;
  const target = targetId ? targetStates.get(targetId) : undefined;
  const out = browserEvents.splice(0, browserEvents.length);
  if (target) out.push(...target.events.splice(0, target.events.length));
  return out;
}

/** Drain only events routed to one Page session. */
export function drainPageEvents(sessionId) {
  const targetId = sessionId ? sessionTargets.get(sessionId) : undefined;
  const target = targetId ? targetStates.get(targetId) : undefined;
  return target ? target.events.splice(0, target.events.length) : [];
}

/**
 * Return the JavaScript dialog blocking the Page that owns this session. An
 * OOPIF session reports its top-level Page's dialog: Chromium delivers every
 * dialog event on the Page session, and a dialog opened by any frame stalls
 * that frame's renderer.
 */
export function pendingDialog(sessionId) {
  const targetId = sessionId
    ? sessionTargets.get(sessionId)
    : state.preferredTargetId || defaultTargetId;
  const dialog = targetId
    ? targetStates.get(pageRootTargetId(targetId))?.pendingDialog
    : null;
  return dialog ? { ...dialog } : null;
}

export function isNetworkDomainEnabled(sessionId) {
  const targetId = sessionId ? sessionTargets.get(sessionId) : undefined;
  return targetId
    ? Boolean(targetStates.get(targetId)?.networkDomainEnabled)
    : false;
}

/** Ensure Network events are available on every selected Page/OOPIF session. */
export async function ensureNetworkTracking(
  sessionIds: string[],
  timeoutMs = responseTimeoutMs(),
): Promise<void> {
  const unique = [...new Set(sessionIds.filter(Boolean))];
  await Promise.all(
    unique.map((sessionId) =>
      enableNetworkTrackingForSession(sessionId, true, timeoutMs),
    ),
  );
}

/** Read continuous network state without consuming the public Page event queue. */
export function networkActivity(sessionIds: string[]): {
  tracking: boolean;
  inflight: number;
  lastActivityAt: number;
  pendingRequests: string[];
} {
  let tracking = sessionIds.length > 0;
  let inflight = 0;
  let lastActivityAt = 0;
  const pendingRequests: string[] = [];
  const counted = new Set<string>();
  for (const sessionId of new Set(sessionIds)) {
    const targetId = sessionTargets.get(sessionId);
    const target = targetId ? targetStates.get(targetId) : undefined;
    if (
      !target ||
      target.sessionId !== sessionId ||
      !target.networkDomainEnabled
    ) {
      tracking = false;
      continue;
    }
    // A request migrates to a child frame target the moment that target
    // attaches, which can precede the caller's next frame enumeration. Count
    // the whole subtree so migration never hides an in-flight request.
    for (const treeTargetId of pageTreeTargetIds(targetId!)) {
      if (counted.has(treeTargetId)) continue;
      counted.add(treeTargetId);
      const member = targetStates.get(treeTargetId);
      if (!member) continue;
      inflight += member.inflightNetworkRequests.size;
      lastActivityAt = Math.max(lastActivityAt, member.lastNetworkActivityAt);
      for (const request of member.inflightNetworkRequests.values()) {
        pendingRequests.push(
          `${request.type || "Other"} ${request.url || request.requestId}`,
        );
      }
    }
  }
  return { tracking, inflight, lastActivityAt, pendingRequests };
}

/** Refresh and return the main and known OOPIF sessions for one Page. */
export async function pageNetworkSessions(
  sessionId: string,
  timeoutMs = responseTimeoutMs(),
): Promise<string[]> {
  const targetId = sessionTargets.get(sessionId);
  if (!targetId) {
    throw new Error(
      "cannot resolve Page network sessions from a detached session",
    );
  }
  const frameSessions = await ensureFrameSessions(targetId, timeoutMs);
  const currentMainSession = targetStates.get(targetId)?.sessionId;
  if (!currentMainSession) {
    throw new Error("Page session was detached while refreshing network state");
  }
  return [...new Set([currentMainSession, ...frameSessions.values()])];
}

/**
 * Turning interception off is housekeeping, also run by a cancelled site
 * plugin's cleanup, which waits at most 3 s (runAmbientCleanups). A shorter
 * timeout lets the request settle within that budget, so no response timer
 * outlives the cleanup and keeps the round's process alive.
 */
const CHOOSER_DISABLE_TIMEOUT_MS = 2_000;

/**
 * Suppress the operating-system file picker and observe the next chooser in
 * one Page session. The caller owns the short-lived interception and must
 * dispose it after setting files or completing an input action.
 */
export function prepareFileChooser(
  sessionId: string,
  { timeoutMs, cancel }: { timeoutMs: number; cancel: boolean },
): FileChooserInterception {
  const targetId = sessionTargets.get(sessionId);
  const target = targetId ? targetStates.get(targetId) : undefined;
  if (!target) {
    throw new Error("cannot intercept a file chooser without a Page session");
  }
  if (target.fileChooserInterception) {
    throw new Error("this Page is already waiting for a file chooser");
  }

  let observed: FileChooserOpenedEvent | undefined;
  let resolveEvent!: (event: FileChooserOpenedEvent) => void;
  let rejectEvent!: (error: Error) => void;
  const event = new Promise<FileChooserOpenedEvent>((resolve, reject) => {
    resolveEvent = resolve;
    rejectEvent = reject;
  });
  // A safety interceptor normally consumes peek() instead of awaiting event.
  // Attach a rejection observer so disposal never creates an unhandled promise.
  void event.catch(() => {});

  const interception: any = {
    cancelPromise: undefined,
    event,
    reject: rejectEvent,
    resolve(value: FileChooserOpenedEvent) {
      if (observed) return;
      observed = value;
      clearTimeout(interception.timer);
      resolveEvent(value);
      if (cancel) {
        // An empty file list completes the intercepted chooser without opening
        // the native picker or changing the input's current selection.
        // Bounded like the disable below: disposal awaits it, and a stalled
        // response would otherwise hold the action's gate for the full CDP
        // timeout, also after a cancelled site plugin reported TIMEOUT.
        interception.cancelPromise = rawCdp(
          "DOM.setFileInputFiles",
          { files: [], backendNodeId: value.backendNodeId },
          sessionId,
          CHOOSER_DISABLE_TIMEOUT_MS,
        ).catch(markMcpCleanupFailure);
      }
    },
    peek() {
      return observed;
    },
    dispose(reason?: Error): Promise<void> {
      // A second call (a cancelled site plugin's cleanup while the action
      // disposes) waits for the disposal in progress instead of returning
      // before it finished.
      if (interception.disposal) return interception.disposal;
      if (target.fileChooserInterception !== interception) {
        return Promise.resolve();
      }
      target.fileChooserInterception = null;
      clearTimeout(interception.timer);
      if (!observed && reason) rejectEvent(reason);
      interception.disposal = (async () => {
        await interception.ready.catch(() => {});
        await interception.cancelPromise;
        if (isMcpMode() && target.pendingDialog) {
          dialogCleanup.set("chooser:" + sessionId, {
            method: "Page.setInterceptFileChooserDialog",
            params: { enabled: false },
            targetId,
            sessionId,
          });
          return;
        }
        const disable = rawCdp(
          "Page.setInterceptFileChooserDialog",
          { enabled: false },
          sessionId,
          CHOOSER_DISABLE_TIMEOUT_MS,
        ).catch(markMcpCleanupFailure);
        if (target.pendingDialog) {
          // Chromium can hold this housekeeping response until the modal
          // dialog closes. Send it now, but do not keep the triggering
          // action's gate occupied; Page.handleJavaScriptDialog must be able
          // to run next.
          void disable;
          return;
        }
        await disable;
      })();
      return interception.disposal;
    },
  };
  target.fileChooserInterception = interception;
  // A cancelled site plugin must not leave the Page intercepting choosers,
  // also after the chooser opened and before setFiles() disposed it. The
  // cleanup stays registered until the plugin ends: dispose() waits for a
  // disposal in progress, and is a no-op once another interception replaced
  // this one.
  onAmbientCleanup((reason) =>
    interception.dispose(reason ?? new Error("the site plugin was cancelled")),
  );
  interception.ready = rawCdp(
    "Page.setInterceptFileChooserDialog",
    { enabled: true },
    sessionId,
  )
    .then(() => {
      interception.timer = setTimeout(() => {
        const error: any = new Error(
          `page.waitForFileChooser timed out after ${timeoutMs}ms`,
        );
        error.code = "EGO_FILE_CHOOSER_TIMEOUT";
        if (target.fileChooserInterception === interception) {
          target.fileChooserInterception = null;
          rejectEvent(error);
          void rawCdp(
            "Page.setInterceptFileChooserDialog",
            { enabled: false },
            sessionId,
            CHOOSER_DISABLE_TIMEOUT_MS,
          ).catch(markMcpCleanupFailure);
        }
      }, timeoutMs);
    })
    .catch((error) => {
      if (target.fileChooserInterception === interception) {
        target.fileChooserInterception = null;
        // The enable may have reached the browser although its response did
        // not (a cancelled site plugin abandons it): turn interception off,
        // or the native file picker stays suppressed.
        void rawCdp(
          "Page.setInterceptFileChooserDialog",
          { enabled: false },
          sessionId,
          CHOOSER_DISABLE_TIMEOUT_MS,
        ).catch(markMcpCleanupFailure);
      }
      rejectEvent(error);
      throw error;
    });
  return interception;
}

/**
 * Turn on ego lite's automation hooks for one renderer session. They keep the
 * session's Runtime domain from reporting console messages and capturing call
 * stacks, both of which pages can observe to detect CDP automation. The
 * browser keeps the flag across renderer swaps, so it is sent once per session
 * and before anything else, without waiting: older browsers reject the unknown
 * domain, and a renderer stalled by a dialog must not block attachment.
 */
function enableEgoAutomation(sessionId: string): void {
  const targetId = sessionId ? sessionTargets.get(sessionId) : undefined;
  const target = targetId ? targetStates.get(targetId) : undefined;
  if (
    !target ||
    target.sessionId !== sessionId ||
    target.egoAutomationEnabled
  ) {
    return;
  }
  target.egoAutomationEnabled = true;
  void sharedCdp("egoAutomated.enable", {}, sessionId).catch(() => {});
}

async function enablePageEvents(sessionId, timeoutMs = responseTimeoutMs()) {
  const targetId = sessionId ? sessionTargets.get(sessionId) : undefined;
  const target = targetId ? targetStates.get(targetId) : undefined;
  if (!target || target.sessionId !== sessionId || target.pageEventsEnabled) {
    return;
  }
  try {
    await sharedSetupCommand(
      target,
      "pageEnableInflight",
      "Page.enable",
      {},
      sessionId,
      timeoutMs,
      () => {
        target.pageEventsEnabled = true;
      },
    );
  } catch {
    // Dialog tracking is best-effort. Do not make all helpers fail on targets
    // that reject Page.enable, such as unusual internal pages, or that cannot
    // answer yet because a navigation has not committed.
  }
}

async function enableNetworkTrackingForSession(
  sessionId: string,
  required = false,
  timeoutMs = responseTimeoutMs(),
): Promise<void> {
  const targetId = sessionId ? sessionTargets.get(sessionId) : undefined;
  const target = targetId ? targetStates.get(targetId) : undefined;
  if (!target || target.sessionId !== sessionId) {
    if (required) {
      throw new Error(
        "cannot track network activity for a detached Page session",
      );
    }
    return;
  }
  if (target.networkDomainEnabled) return;

  try {
    await sharedSetupCommand(
      target,
      "networkEnableInflight",
      "Network.enable",
      {},
      sessionId,
      timeoutMs,
      () => {
        // Events and an OOPIF request migration can race ahead of this
        // response. Network.disable and session replacement already clear
        // stale state, so enabling must preserve everything observed for the
        // current session.
        if (!target.networkDomainEnabled) {
          target.lastNetworkActivityAt = state.now();
          target.networkDomainEnabled = true;
        }
      },
    );
  } catch (error) {
    if (required) throw error;
  }
  if (required && !target.networkDomainEnabled) {
    throw new Error(
      "network tracking was interrupted by a detached Page session",
    );
  }
}

async function enableOopifAutoAttach(
  sessionId: string,
  timeoutMs = responseTimeoutMs(),
): Promise<void> {
  const targetId = sessionId ? sessionTargets.get(sessionId) : undefined;
  const target = targetId ? targetStates.get(targetId) : undefined;
  if (!target || target.sessionId !== sessionId || target.autoAttachEnabled) {
    return;
  }
  try {
    await sharedSetupCommand(
      target,
      "autoAttachInflight",
      "Target.setAutoAttach",
      isMcpMode() ? MCP_OOPIF_AUTO_ATTACH_PARAMS : OOPIF_AUTO_ATTACH_PARAMS,
      sessionId,
      timeoutMs,
      () => {
        target.autoAttachEnabled = true;
      },
    );
  } catch {
    // Page APIs still work on bridges without auto-attach. Frame discovery can
    // attach explicitly later, but exact network-idle tracking needs support.
  }
}

type SetupInflightKey =
  | "pageEnableInflight"
  | "networkEnableInflight"
  | "autoAttachInflight";

/**
 * Send one session-setup command at most once at a time per session, and
 * bound this caller's wait without cancelling the request. The request keeps
 * the full transport timeout, so a Page that answers late (after its pending
 * navigation commits) still records the enabled state for later callers
 * instead of each caller sending the command again and waiting again.
 */
function sharedSetupCommand(
  target,
  key: SetupInflightKey,
  method: string,
  params: Record<string, unknown>,
  sessionId: string,
  timeoutMs: number,
  onSuccess: () => void,
): Promise<void> {
  let inflight: Promise<void> | null = target[key];
  if (!inflight) {
    // Shared with later callers: not owned by a plugin that may be cancelled.
    inflight = runAsSharedWork(() => sharedCdp(method, params, sessionId)).then(
      () => {
        if (target.sessionId === sessionId) onSuccess();
      },
    );
    target[key] = inflight;
    const clear = () => {
      if (target[key] === inflight) target[key] = null;
    };
    void inflight.then(clear, clear);
  }
  return waitForSharedCdpRequest(inflight, method, sessionId, timeoutMs);
}

/**
 * Bound one caller's wait without cancelling the shared CDP request. A
 * cancelled site plugin also stops waiting: it may hold the native gate, and
 * the request itself keeps running for the other callers.
 */
function waitForSharedCdpRequest(
  request: Promise<void>,
  method: string,
  sessionId: string,
  timeoutMs: number,
): Promise<void> {
  const callerTimeoutMs = Math.max(1, timeoutMs);
  const wait = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      // Mirror rawCdp's timeout: name a dialog if one is what stalled it.
      const dialog = DIALOG_SAFE_METHOD(method)
        ? null
        : pendingDialog(sessionId);
      reject(
        dialog
          ? new PageDialogOpenedError(method, sessionId, dialog, {
              alreadyOpen: true,
            })
          : new CdpRequestTimeoutError(method, callerTimeoutMs, sessionId),
      );
    }, callerTimeoutMs);
    const signal = ambientAbortSignal();
    const stop = () => clearTimeout(timer);
    signal?.addEventListener("abort", stop, { once: true });
    const settle = () => {
      stop();
      signal?.removeEventListener("abort", stop);
    };
    request.then(
      () => {
        settle();
        resolve();
      },
      (error) => {
        settle();
        reject(error);
      },
    );
  });
  return abortableWait(wait);
}

function initializeAutoAttachedTarget(
  sessionId: string,
  waitingForDebugger: boolean,
): void {
  // Invoke every initializer before awaiting any result. Chromium can pause an
  // OOPIF at attachment, so waiting for Network.enable before sending resume
  // would deadlock if the protocol response depends on renderer progress.
  // Automation hooks go first so a paused frame has them before resuming.
  enableEgoAutomation(sessionId);
  const pageEvents = enablePageEvents(sessionId);
  const networkEvents = enableNetworkTrackingForSession(sessionId);
  const nestedFrames = enableOopifAutoAttach(sessionId);
  const resume = waitingForDebugger
    ? sharedCdp("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(
        () => {},
      )
    : Promise.resolve();
  void Promise.allSettled([pageEvents, networkEvents, nestedFrames, resume]);
}

/**
 * Resume a non-frame target (worker, worklet, ...) paused by auto-attach and
 * drop its session, so the harness never holds a debugger on targets it does
 * not drive.
 */
function releaseAutoAttachedTarget(
  sessionId: string,
  parentSessionId: string,
  waitingForDebugger: boolean,
): void {
  // Detach is answered by the browser and could overtake a resume still on its
  // way to the renderer, so only detach after the resume has been answered.
  const resume = waitingForDebugger
    ? sharedCdp("Runtime.runIfWaitingForDebugger", {}, sessionId)
    : Promise.resolve();
  void resume
    .catch(() => {})
    .then(() =>
      sharedCdp("Target.detachFromTarget", { sessionId }, parentSessionId),
    )
    .catch(() => {});
}

function finishNetworkRequest(targetId: string, requestId: string): void {
  const now = state.now();
  const rootTargetId = pageRootTargetId(targetId);
  for (const pageTargetId of pageTreeTargetIds(rootTargetId)) {
    const pageTarget = targetStates.get(pageTargetId);
    if (!pageTarget) continue;
    if (pageTarget.inflightNetworkRequests.delete(requestId)) {
      pageTarget.lastNetworkActivityAt = now;
    }
  }
}

function isIgnoredFaviconRequest(targetId: string, requestId: string): boolean {
  const rootTargetId = pageRootTargetId(targetId);
  return pageTreeTargetIds(rootTargetId).some((pageTargetId) =>
    targetStates.get(pageTargetId)?.ignoredFaviconRequestIds.has(requestId),
  );
}

function clearIgnoredFaviconRequest(
  targetId: string,
  requestId: string,
): boolean {
  const rootTargetId = pageRootTargetId(targetId);
  let deleted = false;
  for (const pageTargetId of pageTreeTargetIds(rootTargetId)) {
    deleted =
      Boolean(
        targetStates
          .get(pageTargetId)
          ?.ignoredFaviconRequestIds.delete(requestId),
      ) || deleted;
  }
  return deleted;
}

/**
 * Drop in-flight entries left by the document a frame just replaced.
 *
 * Chromium can omit both terminal events for requests whose document is
 * navigated away while they are still loading, so those entries would
 * otherwise block network idle forever. Only the committed frame is pruned:
 * requests of other frames and OOPIF targets, requests without a loader, and
 * the new document's own requests (which carry the new loaderId) stay tracked.
 */
function pruneReplacedDocumentRequests(targetId: string, frame): void {
  const frameId = frame?.id;
  const loaderId = frame?.loaderId;
  if (typeof frameId !== "string" || typeof loaderId !== "string") return;
  const now = state.now();
  for (const pageTargetId of pageTreeTargetIds(pageRootTargetId(targetId))) {
    const pageTarget = targetStates.get(pageTargetId);
    if (!pageTarget) continue;
    for (const [requestId, request] of pageTarget.inflightNetworkRequests) {
      if (
        request.frameId !== frameId ||
        request.loaderId === undefined ||
        request.loaderId === loaderId
      ) {
        continue;
      }
      pageTarget.inflightNetworkRequests.delete(requestId);
      pageTarget.lastNetworkActivityAt = now;
    }
  }
}

function recordNetworkEvent(targetId: string, target, data): void {
  if (data.method === "Page.frameNavigated") {
    pruneReplacedDocumentRequests(targetId, data.params?.frame);
    return;
  }
  // A response to Network.disable can be followed by a queued terminal event.
  // Ignore it once tracking is off, while still accepting events that race the
  // response to our own Network.enable request.
  if (!target.networkDomainEnabled && !target.networkEnableInflight) return;
  const requestId = data?.params?.requestId;
  if (typeof requestId !== "string" || requestId.length === 0) return;

  if (data.method === "Network.requestWillBeSent") {
    const url = data.params?.request?.url;
    // Chromium can omit the terminal event for its automatic favicon request.
    // Playwright excludes favicons from network-idle accounting for the same
    // reason, so they must never leave a permanent in-flight entry here.
    if (
      (typeof url === "string" && url.endsWith("/favicon.ico")) ||
      isIgnoredFaviconRequest(targetId, requestId)
    ) {
      target.ignoredFaviconRequestIds.add(requestId);
      if (target.inflightNetworkRequests.delete(requestId)) {
        target.lastNetworkActivityAt = state.now();
      }
      return;
    }
    target.networkDomainEnabled = true;
    target.inflightNetworkRequests.set(requestId, {
      requestId,
      ...(typeof data.params?.frameId === "string"
        ? { frameId: data.params.frameId }
        : {}),
      ...(typeof data.params?.loaderId === "string"
        ? { loaderId: data.params.loaderId }
        : {}),
      ...(typeof data.params?.type === "string"
        ? { type: data.params.type }
        : {}),
      // Network-idle accounting still needs to know when this request ends.
      // Its timeout diagnostic must not reveal URLs from a user's login.
      ...(isMcpMode() && !captureMcpEvents
        ? { url: "[private]" }
        : typeof url === "string"
          ? { url }
          : {}),
    });
    target.lastNetworkActivityAt = state.now();
    return;
  }
  if (
    data.method === "Network.loadingFinished" ||
    data.method === "Network.loadingFailed"
  ) {
    target.networkDomainEnabled = true;
    if (clearIgnoredFaviconRequest(targetId, requestId)) return;
    finishNetworkRequest(targetId, requestId);
    target.lastNetworkActivityAt = state.now();
  }
}

// Local send failures for ego.sendCDPMessage() arrive here instead of as a CDP
// response. The callback carries no request id, so task-level failures reject
// every pending request. User-control failures first probe the native task state:
// the CDP callback does not carry the permission reason, while ordinary native
// calls may do so on newer ego lite builds.
function handleSendError(message, error_code) {
  if (error_code === "EGO_TASK_SPACE_USER_IN_CONTROL") mcpLostControl();
  // NodeCdpBridge refuses a send before forwarding it. It supplies no id,
  // so only a single outstanding wire command can be identified safely.
  if (isMcpMode() && !ambiguousSends && unconfirmed.size === 1)
    confirmCommand(unconfirmed.keys().next().value, true);
  if (pending.size === 0) return;

  if (error_code !== "EGO_TASK_SPACE_USER_IN_CONTROL") {
    rejectAllPending(buildEgoError({ error: message, error_code }));
    return;
  }
  if (userControlProbeState === "stopped" && userControlStopError) {
    rejectAllPending(userControlStopError);
    return;
  }
  if (userControlProbeState === "probing") return;

  userControlProbeState = "probing";
  const generation = ++userControlProbeGeneration;
  void probeUserControlReason(message, error_code, generation);
}

async function probeUserControlReason(
  message: string,
  error_code: string,
  generation: number,
): Promise<void> {
  const fallback = { error: message, error_code };
  const runtime = browserEgo();
  if (typeof runtime.setAgentTaskState !== "function") {
    stopForUserControl(fallback, generation);
    return;
  }

  try {
    const result = await runtime.setAgentTaskState("Waiting for the user");
    if (generation !== userControlProbeGeneration) return;
    if (isEgoUserControlError(result)) {
      stopForUserControl(result, generation);
      return;
    }
    if (result && typeof result === "object" && "error" in result) {
      stopForUserControl(fallback, generation);
      return;
    }

    // Even if the MCP reason probe sees a rapid handback, this program
    // crossed a user boundary. Only a later verified round may continue.
    if (isMcpMode()) {
      stopForUserControl(fallback, generation);
      return;
    }
    // Control came back between the failed send and the probe. The original
    // command still failed, but it must not create a new global hard stop.
    userControlProbeState = "idle";
    userControlStopError = null;
    rejectAllPending(nativeSendError(message, error_code));
  } catch (error) {
    if (generation !== userControlProbeGeneration) return;
    stopForUserControl(
      isEgoUserControlError(error) ? error : fallback,
      generation,
    );
  }
}

function stopForUserControl(errorLike: unknown, generation: number): void {
  if (generation !== userControlProbeGeneration) return;
  userControlStopError = buildEgoError(errorLike);
  userControlProbeState = "stopped";
  rejectAllPending(userControlStopError);
}

function rejectAllPending(error: Error): void {
  const entries = [...pending.values()];
  pending.clear();
  for (const entry of entries) entry.reject(error);
}

function nativeSendError(
  message: string,
  error_code: string,
): Error & { error_code?: string } {
  const error: Error & { error_code?: string } = new Error(
    message || error_code || "CDP send failed",
  );
  if (error_code) error.error_code = error_code;
  return error;
}

export function resetUserControlProbe(): void {
  userControlProbeGeneration += 1;
  userControlProbeState = "idle";
  userControlStopError = null;
}

function handleMessage(message) {
  let data;
  try {
    data = JSON.parse(message);
  } catch {
    return;
  }
  if (Object.hasOwn(data, "id")) {
    if (isMcpMode()) {
      const ok =
        data.result &&
        typeof data.result === "object" &&
        !Object.hasOwn(data, "error");
      const failed =
        typeof data.error?.message === "string" &&
        !Object.hasOwn(data, "result");
      if (!ok && !failed) return;
      confirmCommand(data.id, failed);
    }
    const entry = pending.get(data.id);
    if (!entry) {
      return;
    }
    pending.delete(data.id);
    if (data.error) {
      entry.reject(cdpReplyError(entry.method, data.error, entry.sessionId));
      return;
    }
    if (userControlProbeState === "stopped") {
      // A successful command proves control has returned. Re-arm detection so a
      // later, separate takeover can run its own reason probe.
      resetUserControlProbe();
    }
    entry.resolve(data);
    return;
  }
  if (
    data.method === "Target.detachedFromTarget" ||
    data.method === "Target.targetDestroyed"
  ) {
    const targetId =
      data.params?.targetId ||
      data.params?.targetInfo?.targetId ||
      (data.params?.sessionId
        ? sessionTargets.get(data.params.sessionId)
        : undefined);
    if (targetId) {
      if (data.method === "Target.targetDestroyed" && dialogCleanup.size) {
        // A destroyed renderer no longer owns an input sequence. A detach
        // alone is insufficient evidence that its state is gone.
        for (const [key, entry] of dialogCleanup) {
          if (
            entry.targetId === targetId ||
            pageRootTargetId(entry.targetId) === targetId
          )
            dialogCleanup.delete(key);
        }
      }
      clearTargetSessionTree(targetId, {
        remove: data.method === "Target.targetDestroyed",
      });
    }
  } else if (data.method === "Target.attachedToTarget") {
    if (mcpUserInControl()) return;
    const sessionId = data.params?.sessionId;
    const targetId = data.params?.targetInfo?.targetId;
    const targetType = data.params?.targetInfo?.type;
    const reportedParentFrameId =
      data.params?.targetInfo?.parentFrameId ||
      data.params?.targetInfo?.parentId;
    // Target.attachedToTarget is emitted on the nearest owning target session.
    // Prefer that target edge over parentFrameId, which may name a same-process
    // frame and is not itself a debuggable target.
    const sourceTargetId = data.sessionId
      ? sessionTargets.get(data.sessionId)
      : undefined;
    const parentTargetId = sourceTargetId || reportedParentFrameId;
    if (sessionId && targetId) registerSession(targetId, sessionId);
    if (targetId && parentTargetId && targetId !== parentTargetId) {
      registerTargetParent(targetId, parentTargetId);
    }
    if (sessionId && targetType === "iframe") {
      initializeAutoAttachedTarget(
        sessionId,
        data.params?.waitingForDebugger === true,
      );
    } else if (sessionId && sourceTargetId && targetType !== "page") {
      // Auto-attached by one of this runtime's sessions: a worker, worklet, or
      // other related target the harness does not drive.
      releaseAutoAttachedTarget(
        sessionId,
        data.sessionId,
        data.params?.waitingForDebugger === true,
      );
    } else if (sessionId && data.params?.waitingForDebugger === true) {
      // A foreign auto-attach configuration may still deliver other related
      // target types. Never leave an unrelated target paused by this runtime.
      void sharedCdp("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(
        () => {},
      );
    }
  }
  const sessionId = data.sessionId;
  const targetId = sessionId ? sessionTargets.get(sessionId) : undefined;
  // A user can dismiss an existing dialog during handoff. Invalidate the
  // stale block without delivering the event or reading the user's input.
  if (data.method === "Page.javascriptDialogClosed" && targetId) {
    const root = targetStates.get(pageRootTargetId(targetId));
    if (root) root.pendingDialog = null;
  }
  if (mcpUserInControl()) return;
  const target = targetId ? targetStates.get(targetId) : undefined;
  if (target && typeof data.method === "string") {
    recordNetworkEvent(targetId, target, data);
  }
  if (data.method === "Page.javascriptDialogOpening") {
    if (target) {
      // A Page event proves the domain is enabled even if the Page.enable
      // response is stalled behind this dialog and rejected below.
      target.pageEventsEnabled = true;
      const root = targetStates.get(pageRootTargetId(targetId));
      if (root) {
        root.pendingDialog = data.params || {};
        rejectCommandsBlockedByDialog(
          targetId,
          root.pendingDialog as Record<string, unknown>,
        );
      }
    }
  } else if (data.method === "Page.fileChooserOpened") {
    target?.fileChooserInterception?.resolve(data.params || {});
  }
  if (typeof data.method === "string" && BROWSER_LEVEL(data.method)) {
    for (const listener of [...browserEventSubscribers]) {
      guardNativeCallback("browser event subscriber", () => listener(data));
    }
  }
  if (targetId && typeof data.method === "string") {
    for (const listener of [...(pageEventSubscribers.get(targetId) || [])]) {
      guardNativeCallback("page event subscriber", () => listener(data));
    }
  }
  if (isMcpMode() && !captureMcpEvents) return;
  const events = target ? target.events : browserEvents;
  events.push(data);
  capEvents(events);
}

function rejectCommandsBlockedByDialog(
  targetId: string,
  dialog: Record<string, unknown>,
) {
  // The dialog stalls whichever renderer opened it, and CDP does not say which
  // frame session that is. Treat the whole Page tree as blocked.
  const sessionIds = new Set(
    pageTreeTargetIds(pageRootTargetId(targetId))
      .map((id) => targetStates.get(id)?.sessionId)
      .filter(Boolean),
  );
  for (const [id, entry] of pending) {
    if (!sessionIds.has(entry.sessionId) || DIALOG_SAFE_METHOD(entry.method)) {
      continue;
    }
    // A modal triggered by input is reported as an action receipt. Its
    // transport ACK can only arrive after the next round handles the dialog.
    // Do not excuse older timed-out commands or unrelated evaluations.
    if (isMcpMode() && entry.method.startsWith("Input.dispatch"))
      confirmCommand(id, false);
    pending.delete(id);
    entry.reject(
      new PageDialogOpenedError(entry.method, entry.sessionId, dialog),
    );
  }
}

function rejectFileChooserInterception(target, error: Error) {
  const interception = target.fileChooserInterception;
  if (!interception) return;
  target.fileChooserInterception = null;
  clearTimeout(interception.timer);
  interception.reject(error);
}

export function browserSnapshotRefsToRefMap(refMap, refs = []) {
  refMap.clear();
  for (const ref of refs) {
    if (!ref || typeof ref !== "object") {
      continue;
    }
    if (ref.backendNodeId === undefined || ref.backendNodeId === null) {
      continue;
    }
    refMap.addWithFrame(
      String(ref.refId ?? ref.backendNodeId),
      ref.backendNodeId,
      ref.role,
      ref.name,
      undefined,
      ref.frameId,
    );
  }
}
