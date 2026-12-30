import type { UnhandledPageNotice } from "./page-discovery.js";

/**
 * Round-end browser status: one line listing the task spaces the script
 * operated, so the next script knows which Pages it can use directly and which
 * spaces must be claimed or taken over first.
 *
 *   [7 "research" ready: p1 "Product", p2 "Sign in" (user); 12 "quotes" closed]
 *
 * A Page with tools lists their names, so the next script can call one with
 * page.webmcp.callTool() without first asking what the Page offers:
 *
 *   [7 "shop" ready: p1 "Allbirds" (WebMCP: search_catalog, get_product, +10)]
 *
 * Spaces are listed in the order the script first operated them and joined
 * with `; `. A `ready` or `finished` space lists its open Pages after a colon;
 * the other states list none (the user's tabs are not read). A `ready` space
 * where the agent has many Pages open for the task ends with a suggestion to
 * reuse or close them, and a `finished` space of the agent's that keeps its
 * Pages says to close them once the user is done. Like the rest of the round
 * output, this state is per process.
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
  /** Tab URL from the same inventory read (matched against toolsets). */
  url?: string;
  /** Tools the Page offers: the website's own, then installed toolsets'. */
  tools?: RoundStatusPageTools;
  /** Opened by the agent for the current task, as counted by the Page budget. */
  createdInTask?: boolean;
};

export type RoundStatusPageTools = {
  /** Names safe to print; may be fewer than `count`. */
  names: string[];
  count: number;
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

/**
 * Tool names shown per Page. The line is repeated every round, so a Page with
 * many tools lists the first ones and counts the rest; page.webmcp.tools()
 * has them all.
 */
const TOOL_NAMES_SHOWN = 12;
const TOOL_NAMES_MAX_LENGTH = 240;

const touched = new Map<number, TouchedSpace>();
const statuses = new Map<number, RoundSpaceStatus>();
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
): void {
  touched.set(spaceId, { name, refresh });
}

/** Cache the latest known status; the exit path cannot read the browser. */
export function recordRoundSpaceStatus(
  spaceId: number,
  status: RoundSpaceStatus,
): void {
  if (refreshFailures.has(spaceId)) return;
  statuses.set(spaceId, status);
}

/**
 * Drop the cached status at a control boundary (claim, takeover): a terminal
 * state recorded earlier in the round, such as `user_control` after
 * `handOff()`, no longer holds and the round-end refresh must read the space.
 */
export function forgetRoundSpaceStatus(spaceId: number): void {
  statuses.delete(spaceId);
  refreshFailures.delete(spaceId);
}

/** Update a cached ready Page list after a Page was opened in this round. */
export function addRoundStatusPage(spaceId: number, page: RoundStatusPage) {
  const status = statuses.get(spaceId);
  if (status?.state !== "ready" || !status.pages) return;
  status.pages = sortPages([
    ...status.pages.filter((item) => item.label !== page.label),
    page,
  ]);
}

/** Update a cached ready Page list after a Page was closed in this round. */
export function removeRoundStatusPage(spaceId: number, label: string) {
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
      try {
        status = await withTimeout(
          space.refresh!(controller.signal),
          remaining,
        );
      } catch {
        checkFailed = true;
      }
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
    return `${pages.length > 0 ? `${head}: ${pages.join(", ")}` : head}${reuseHint(status)}${keptHint(status)}`;
  });
  return {
    line: `[${parts.join("; ")}]\n`,
    remainingNotices: notices.filter((notice) => !folded.has(notice)),
  };
}

/** Clear round state. Real runs get a new process; tests can reuse one. */
export function resetRoundStatus(): void {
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
  return ` | you opened ${own.length} Pages (${labels}); to save RAM, consider reusing ones you have already used with goto() or closing them with page.close()`;
}

/**
 * After finish() kept Pages for the user, the user's "I'm done" often needs
 * no other browser work, and the kept Pages then stay open for good. Say what
 * to do at the moment they are kept.
 */
function keptHint(status: RoundSpaceStatus): string {
  if (status.state !== "finished" || status.createdByUser) return "";
  const kept = (status.pages ?? []).filter((page) => page.openedBy === "agent");
  if (kept.length === 0) return "";
  const labels = kept.map((page) => page.label).join(", ");
  return ` | kept ${labels} for the user; when the user is done with ${kept.length === 1 ? "it" : "them"}, claim the space and call finish({ keep: [] })`;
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
  // Last, so everything after "WebMCP:" up to the bracket is tool names.
  const tools = toolsTag(page.tools);
  if (tools) tags.push(tools);
  return tags;
}

function toolsTag(tools: RoundStatusPageTools | undefined): string {
  if (!tools || tools.count <= 0) return "";
  const shown: string[] = [];
  let length = 0;
  for (const name of tools.names.slice(0, TOOL_NAMES_SHOWN)) {
    if (length + name.length > TOOL_NAMES_MAX_LENGTH) break;
    shown.push(name);
    length += name.length + 2;
  }
  const rest = tools.count - shown.length;
  if (shown.length === 0) return `WebMCP: ${tools.count} tools`;
  return `WebMCP: ${shown.join(", ")}${rest > 0 ? `, +${rest}` : ""}`;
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
