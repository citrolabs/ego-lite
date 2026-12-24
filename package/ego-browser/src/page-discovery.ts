import { isMcpMode, isStaleRound } from "./mcp-context.js";

/**
 * Round-local Page discovery shared by action receipts, popup waiters, URL
 * diagnostics, and the final unhandled-Page summary.
 */
export type UnhandledPageNotice = {
  spaceId: number;
  targetId: string;
  label: string;
  openerLabel?: string;
  url?: string;
};

type PageNoticeListener = (notice: UnhandledPageNotice) => void;

const pendingPageNotices = new Map<string, UnhandledPageNotice>();
const observedPages = new Set<string>();
const pageNoticeListeners = new Set<PageNoticeListener>();
const onceNoticeKeys = new Set<string>();

// Discovery may finish after a waiter was armed, or in the next program.
// Timestamp the native event, not the later ledger write. No target is added
// to the ledger or shown to the agent until listTabs verifies membership.
let serial = 0;
const arrivals = new Map<
  string,
  { serial: number; openerId?: string; closed: boolean }
>();
const MAX_ARRIVALS = 10_000;

export function noteTargetArrival(
  targetId: string,
  openerId?: string,
  closed = false,
): void {
  if (!isMcpMode()) return;
  if (!closed && arrivals.has(targetId)) return;
  arrivals.set(targetId, { serial: ++serial, openerId, closed });
  if (arrivals.size > MAX_ARRIVALS)
    arrivals.delete(arrivals.keys().next().value);
}

export function targetArrival(targetId: string) {
  return arrivals.get(targetId);
}

export function currentArrival(): number {
  return serial;
}

/** True the first time a key is seen in this round; used for one-off notices. */
export function firstNoticeThisRound(key: string): boolean {
  if (isStaleRound() || onceNoticeKeys.has(key)) return false;
  onceNoticeKeys.add(key);
  return true;
}

/** Record or refresh one discovered Page that Agent code has not used yet. */
export function recordUnhandledPage(notice: UnhandledPageNotice): void {
  if (isStaleRound() || arrivals.get(notice.targetId)?.closed) return;
  const key = pageKey(notice.spaceId, notice.targetId);
  if (observedPages.has(key)) return;
  const merged = {
    ...pendingPageNotices.get(key),
    ...notice,
  };
  pendingPageNotices.set(key, merged);
  for (const listener of [...pageNoticeListeners]) listener(merged);
}

/**
 * Refresh the URL of an already-discovered Page without creating a new notice.
 * Listeners observe discoveries only: a popup waiter armed after the Page was
 * discovered must not resolve with it when its URL settles later.
 */
export function refreshUnhandledPageNotice(
  spaceId: number,
  targetId: string,
  url: string,
): void {
  if (isStaleRound()) return;
  const key = pageKey(spaceId, targetId);
  const existing = pendingPageNotices.get(key);
  if (!existing) return;
  pendingPageNotices.set(key, { ...existing, url });
}

/** Mark a Page as used during this round so it needs no further guidance. */
export function markPageObserved(spaceId: number, targetId: string): void {
  if (isStaleRound()) return;
  const key = pageKey(spaceId, targetId);
  observedPages.add(key);
  pendingPageNotices.delete(key);
}

/** Remove round state for a Page that no longer exists. */
export function forgetPageNotice(spaceId: number, targetId: string): void {
  if (isStaleRound()) return;
  const key = pageKey(spaceId, targetId);
  pendingPageNotices.delete(key);
  observedPages.delete(key);
}

/** Remove pending Page state when its task space reaches a terminal state. */
export function clearSpacePageNotices(spaceId: number): void {
  const prefix = `${spaceId}:`;
  for (const key of pendingPageNotices.keys()) {
    if (key.startsWith(prefix)) pendingPageNotices.delete(key);
  }
  for (const key of observedPages) {
    if (key.startsWith(prefix)) observedPages.delete(key);
  }
}

/** Read pending Page notices without consuming the round summary. */
export function peekUnhandledPageNotices(): UnhandledPageNotice[] {
  return [...pendingPageNotices.values()].map((notice) => ({ ...notice }));
}

/** Observe future Page discoveries. The caller owns the returned unsubscribe. */
export function subscribeUnhandledPageNotices(
  listener: PageNoticeListener,
): () => void {
  pageNoticeListeners.add(listener);
  return () => pageNoticeListeners.delete(listener);
}

/** Drain Page notices once when round output is flushed. */
export function consumeUnhandledPageNotices(): UnhandledPageNotice[] {
  const notices = peekUnhandledPageNotices();
  pendingPageNotices.clear();
  return notices;
}

/** Clear round state. Real runs get a new process; tests can reuse one process. */
export function resetPageNotices(): void {
  pendingPageNotices.clear();
  observedPages.clear();
  pageNoticeListeners.clear();
  onceNoticeKeys.clear();
}

function pageKey(spaceId: number, targetId: string): string {
  return `${spaceId}:${targetId}`;
}
