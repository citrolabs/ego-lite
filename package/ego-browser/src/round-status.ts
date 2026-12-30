import type { UnhandledPageNotice } from "./page-discovery.js";
import {
  checkTurn,
  isMcpTurn,
  pruneMcpFinishedWithKept,
  sessionTurn,
  stopIfTaskEnded,
  stopTurn,
} from "./session-turn.js";

/**
 * Round-end browser status: one line listing the task spaces the script
 * operated, so the next script knows which Pages it can use directly and which
 * spaces must be claimed or taken over first.
 *
 *   [7 "research" ready: p1 "Product", p2 "Sign in" (user); 12 "quotes" closed]
 *
 * Spaces are listed in the order the script first operated them and joined
 * with `; `. A `ready` or `finished` space lists its open Pages after a colon;
 * the other states list none (the user's tabs are not read). A `ready` space
 * where the agent has many Pages open for the task ends with a suggestion to
 * reuse or close them, and a `finished` space of the agent's that keeps its
 * Pages says to close them once the user is done. Only spaces touched by
 * the current script appear, even when a session reuses Page handles.
 */

export type RoundSpaceState =
  | "ready"
  | "user_control"
  | "finished"
  | "closed"
  | "unknown";

export type RoundStatusPage = {
  label: string;
  title: string;
  targetId: string;
  openedBy: string;
  /** Tab URL from the same inventory read (used by site plugin hints). */
  url?: string;
  /** Opened by the agent for the current task, as counted by the Page budget. */
  createdInTask?: boolean;
};

export type RoundSpaceStatus = {
  state: RoundSpaceState;
  /** `null`: the Page list was not read. */
  pages: RoundStatusPage[] | null;
  /**
   * The user created the space. A Page the agent keeps there stays with the
   * user, so the agent is not asked to claim the space back to close it.
   */
  createdByUser?: boolean;
};

type TouchedSpace = {
  name: string;
  refresh?: RoundStatusRefresher;
};

/**
 * Reads one space at the end of the round. The signal aborts when the refresh
 * runs out of time: the refresher must not start further browser operations
 * after that, and its late cache writes are ignored.
 */
export type RoundStatusRefresher = (
  signal: AbortSignal,
) => Promise<RoundSpaceStatus>;

const REFRESH_TIMEOUT_MS = 1_500;

/**
 * Open Pages of the current task at which the line suggests reusing one. It is
 * below the Page budget on purpose: the budget stops newPage(), this only
 * reminds the agent that every open Page costs memory.
 */
const REUSE_HINT_PAGE_COUNT = 5;

const touched = new Map<number, TouchedSpace>();
const statuses = new Map<number, RoundSpaceStatus>();
let activeRefresh: AbortController | undefined;
/** A failed final check freezes the status and explains why it is unknown. */
const refreshFailures = new Map<
  number,
  "round status deadline reached" | "status check failed"
>();

/**
 * Record that the script operated this space. The latest handle's refresher
 * wins, so a space claimed again in the same round reports the new handle.
 */
export function touchRoundSpace(
  spaceId: number,
  name: string,
  refresh?: RoundStatusRefresher,
  ownership?: string,
): void {
  checkTurn();
  touched.set(spaceId, { name, refresh });
  rememberRoundTask(spaceId, ownership);
}

// Control probes also use a task, but must not trigger a page refresh while
// the user still has control.
export function rememberRoundTask(spaceId: number, ownership?: string) {
  const turn = sessionTurn.getStore();
  if (
    turn?.mcpRequestId &&
    !turn.signal.aborted &&
    turn.observedTasks?.get(spaceId) !== "finished" &&
    (ownership === "agent" || ownership === "agentDelegatedToUser")
  ) {
    (turn.observedTasks ??= new Map()).set(spaceId, "used");
  }
}

// The selected space is checked natively. Final refresh already reads ownership.
export function hasOtherRoundTask(spaceId?: number): boolean {
  const tasks = sessionTurn.getStore()?.observedTasks;
  if (!tasks || activeRefresh) return false;
  for (const [id, state] of tasks) {
    if (id !== spaceId && state === "used") return true;
  }
  return false;
}

// Only a complete listing can confirm that a previously used window closed.
export function confirmsClosure(spaces: { id: number }[], id: number) {
  return spaces.every((s) => Number.isSafeInteger(s?.id) && s.id !== id);
}

// A listing may reveal a takeover before the next action. Merely seeing an
// unrelated user-controlled space, or our own handoff, must not stop work.
export function observeRoundOwnership(
  spaces: { id: number; ownership?: string; createdBy?: string }[],
  selectedSpace?: number,
) {
  const turn = sessionTurn.getStore();
  if (!turn || turn.signal.aborted) return;
  if (turn.mcpRequestId) pruneMcpFinishedWithKept(spaces);
  for (const [id, state] of turn.observedTasks ?? []) {
    if (state === "used" && confirmsClosure(spaces, id)) {
      stopIfTaskEnded(id, turn);
      return;
    }
  }
  for (const space of spaces) {
    if (space?.id == null) continue;
    const { id, ownership } = space;
    if (
      selectedSpace !== undefined &&
      (id === selectedSpace || turn.observedTasks?.get(id) !== "used")
    )
      continue;
    const delegated = ownership === "agentDelegatedToUser";
    // If this task becomes user-owned later in the same turn, it ended.
    // A request to resume it cannot authorize a new claim.
    if (
      turn.mcpRequestId &&
      (ownership === "agent" || delegated) &&
      !turn.observedTasks?.has(id)
    ) {
      (turn.observedTasks ??= new Map()).set(id, "listed");
    }
    if (ownership === "user" && turn.observedTasks?.get(id) === "used") {
      stopIfTaskEnded(id, turn);
      return;
    }
    if (
      delegated &&
      touched.has(id) &&
      statuses.get(id)?.state !== "user_control"
    ) {
      stopTurn(id, turn);
      return;
    }
  }
}

/** Cache the latest known status; the exit path cannot read the browser. */
export function recordRoundSpaceStatus(
  spaceId: number,
  status: RoundSpaceStatus,
): void {
  if (sessionTurn.getStore()?.signal.aborted) return;
  if (status.state === "finished" || status.state === "closed") {
    sessionTurn.getStore()?.observedTasks?.set(spaceId, "finished");
  }
  if (refreshFailures.has(spaceId)) return;
  statuses.set(spaceId, status);
}

/**
 * Drop the cached status at a control boundary (claim, takeover): a terminal
 * state recorded earlier in the round, such as `user_control` after
 * `handOff()`, no longer holds and the round-end refresh must read the space.
 */
export function forgetRoundSpaceStatus(spaceId: number): void {
  checkTurn();
  statuses.delete(spaceId);
  refreshFailures.delete(spaceId);
}

/** Update a cached ready Page list after a Page was opened in this round. */
export function addRoundStatusPage(spaceId: number, page: RoundStatusPage) {
  if (sessionTurn.getStore()?.signal.aborted) return;
  const status = statuses.get(spaceId);
  if (status?.state !== "ready" || !status.pages) return;
  status.pages = sortPages([
    ...status.pages.filter((item) => item.label !== page.label),
    page,
  ]);
}

/** Update a cached ready Page list after a Page was closed in this round. */
export function removeRoundStatusPage(spaceId: number, label: string) {
  if (sessionTurn.getStore()?.signal.aborted) return;
  const status = statuses.get(spaceId);
  if (status?.state !== "ready" || !status.pages) return;
  status.pages = status.pages.filter((item) => item.label !== label);
}

/**
 * Re-read spaces whose last known state still lets the agent operate them.
 * Terminal states recorded by finish(), handOff() or a close are kept as they
 * are, so the user's Pages are never read. Never rejects; a space that cannot
 * be read in time reports `unknown`.
 */
export async function refreshRoundStatus(
  timeoutMs = REFRESH_TIMEOUT_MS,
): Promise<void> {
  const pending = [...touched].filter(([spaceId, space]) => {
    const state = statuses.get(spaceId)?.state;
    return space.refresh && (state === undefined || state === "ready");
  });
  if (pending.length === 0) return;
  const deadline = Date.now() + timeoutMs;
  for (const [spaceId, space] of pending) {
    const remaining = deadline - Date.now();
    const controller = new AbortController();
    // An exhausted shared deadline also means no more time to check this space.
    let status: RoundSpaceStatus | undefined;
    let checkFailed = false;
    if (remaining > 0) {
      activeRefresh = controller;
      try {
        status = await withTimeout(
          space.refresh!(controller.signal),
          remaining,
        );
      } catch {
        checkFailed = true;
      }
      if (controller.signal.aborted) return;
      activeRefresh = undefined;
      // Voluntary handOff() already recorded its terminal status and is
      // excluded from pending. Only a newly observed takeover stops the turn.
      if (status?.state === "user_control") stopTurn(spaceId);
      if (status?.state === "finished" || status?.state === "closed")
        stopIfTaskEnded(spaceId);
      if (sessionTurn.getStore()?.signal.aborted) return;
    }
    if (!status) {
      controller.abort();
      refreshFailures.set(
        spaceId,
        checkFailed ? "status check failed" : "round status deadline reached",
      );
    }
    statuses.set(spaceId, status ?? { state: "unknown", pages: null });
  }
}

/** URL of a Page as read by this round's status refresh, if it was read. */
export function roundStatusPageUrl(
  spaceId: number,
  targetId: string,
): string | undefined {
  return statuses
    .get(spaceId)
    ?.pages?.find((page) => page.targetId === targetId)?.url;
}

/** Whether a round-end refresh has anything to read. */
export function roundStatusNeedsRefresh(): boolean {
  return [...touched].some(([spaceId, space]) => {
    const state = statuses.get(spaceId)?.state;
    return space.refresh && (state === undefined || state === "ready");
  });
}

/**
 * Format the status line. Unhandled Page notices for listed spaces are folded
 * into the line (`p3 new from p1`); the rest are returned for the caller.
 */
export function formatRoundStatus(notices: UnhandledPageNotice[]): {
  line: string;
  remainingNotices: UnhandledPageNotice[];
} {
  if (touched.size === 0) return { line: "", remainingNotices: notices };
  const noticeByTarget = new Map(
    notices.map((notice) => [
      noticeKey(notice.spaceId, notice.targetId),
      notice,
    ]),
  );
  const folded = new Set<UnhandledPageNotice>();
  const parts = [...touched].map(([spaceId, space]) => {
    const status = statuses.get(spaceId) ?? { state: "unknown", pages: null };
    const head = `${spaceId} ${JSON.stringify(space.name)} ${status.state}`;
    if (status.state === "unknown") {
      // The SDK can reach synchronous exit without a completed final check.
      const reason =
        refreshFailures.get(spaceId) ?? "status not verified before exit";
      return `${head} (${reason}, check listTaskSpaces())`;
    }
    const pages = (status.pages ?? []).map((page) => {
      const notice = noticeByTarget.get(noticeKey(spaceId, page.targetId));
      if (notice) folded.add(notice);
      const tags = pageTags(page, notice);
      return `${page.label} ${JSON.stringify(page.title)}${tags.length > 0 ? ` (${tags.join(", ")})` : ""}`;
    });
    return `${pages.length > 0 ? `${head}: ${pages.join(", ")}` : head}${reuseHint(status)}${keptHint(spaceId, status)}`;
  });
  return {
    line: `[${parts.join("; ")}]\n`,
    remainingNotices: notices.filter((notice) => !folded.has(notice)),
  };
}

/** Clear the previous script's status and refresh callbacks. */
export function resetRoundStatus(): void {
  activeRefresh?.abort();
  activeRefresh = undefined;
  touched.clear();
  statuses.clear();
  refreshFailures.clear();
}

/** Ledger-label order: p2 before p10. */
export function sortPages(pages: RoundStatusPage[]): RoundStatusPage[] {
  return [...pages].sort((a, b) => labelNumber(a.label) - labelNumber(b.label));
}

/**
 * Names the agent's own Pages, so that the Page it reuses is not one of the
 * user's or one that an earlier finish() kept for the user.
 */
function reuseHint(status: RoundSpaceStatus): string {
  if (status.state !== "ready") return "";
  const own = (status.pages ?? []).filter((page) => page.createdInTask);
  if (own.length < REUSE_HINT_PAGE_COUNT) return "";
  const labels = own.map((page) => page.label).join(", ");
  return ` | you opened ${own.length} Pages (${labels}); keep at most ${REUSE_HINT_PAGE_COUNT} open — close finished extra Pages with page.close() or reuse them with goto()`;
}

/**
 * After finish() kept Pages for the user, the user's "I'm done" often needs
 * no other browser work, and the kept Pages then stay open for good. Say what
 * to do at the moment they are kept.
 */
function keptHint(spaceId: number, status: RoundSpaceStatus): string {
  if (status.state !== "finished" || status.createdByUser) return "";
  const kept = (status.pages ?? []).filter((page) => page.openedBy === "agent");
  if (kept.length === 0) return "";
  const labels = kept.map((page) => page.label).join(", ");
  const pronoun = kept.length === 1 ? "it" : "them";
  const action = isMcpTurn()
    ? `call takeOverTaskSpace(${spaceId}) and finish({ keep: [] })`
    : "claim the space and call finish({ keep: [] })";
  return ` | kept ${labels} for the user; when the user is done with ${pronoun} (including implicit closure like deciding, buying offline, or cancelling), ${action}`;
}

function pageTags(
  page: RoundStatusPage,
  notice: UnhandledPageNotice | undefined,
): string[] {
  const tags: string[] = [];
  if (page.openedBy !== "agent") tags.push("user");
  if (notice) {
    tags.push(notice.openerLabel ? `new from ${notice.openerLabel}` : "new");
  }
  return tags;
}

function labelNumber(label: string): number {
  const match = /^p(\d+)$/.exec(label);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function noticeKey(spaceId: number, targetId: string): string {
  return `${spaceId}:${targetId}`;
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The timer is deliberately not unref'd: on the SDK path it keeps the event
  // loop alive while `beforeExit` waits for the refresh.
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
