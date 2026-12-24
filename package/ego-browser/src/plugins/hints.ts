import { isStaleRound } from "../mcp-context.js";
import {
  registerRoundFinalizer,
  type RoundFinalizerResult,
} from "../output-sink.js";
import {
  schemaCallExample,
  schemaOptionalArgs,
  schemaResultShape,
} from "./json-schema.js";
import {
  isApiCompatible,
  siteMatches,
  webUrl,
  type PluginManifest,
} from "./manifest.js";
import {
  pluginPaths,
  readJsonFile,
  withStoreLock,
  writeJsonFile,
} from "./store.js";
import { knownPlugins } from "./catalog.js";
import { sitePluginsEnabled } from "./feature.js";
import { runtimeInstanceId } from "../page-ledger.js";
import { roundStatusPageUrl } from "../round-status.js";

/**
 * Passive plugin discovery. When a round touched a Page on a site that has a
 * plugin, one short hint with the exact call opens that round's output. The Agent learns about the plugin from the page it opened anyway, so
 * discovery costs no extra tool call. Each task space sees the hint for a
 * plugin once; `EGO_BROWSER_PLUGIN_HINTS=0` turns hints off. Nothing is
 * hinted while the browser's site plugins switch is off (feature.ts).
 */

type PageLike = {
  label: string;
  spaceId: number;
  targetId?: string;
};
type TaskLike = {
  name?: string;
  cdp(method: string, params?: unknown, options?: unknown): Promise<any>;
};

type SeenFile = Record<string, number>;

const MAX_PAGES = 5;
const MAX_COMMANDS = 3;
const SEEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SEEN_MAX_ENTRIES = 1000;

const touched = new Map<string, { page: PageLike; task: TaskLike }>();
const usedThisRound = new Set<string>();
let finalizerRegistered = false;

export function hintsEnabled(): boolean {
  const value = process.env.EGO_BROWSER_PLUGIN_HINTS;
  return !(value && ["0", "off", "false"].includes(value.toLowerCase()));
}

export function notePageTouched(page: unknown, task: unknown): void {
  if (!hintsEnabled() || isStaleRound()) return;
  const candidate = page as PageLike;
  if (!candidate || typeof candidate.label !== "string") return;
  const key = `${candidate.spaceId}:${candidate.label}`;
  if (!touched.has(key) && touched.size >= MAX_PAGES) return;
  touched.set(key, { page: candidate, task: task as TaskLike });
  if (!finalizerRegistered) {
    finalizerRegistered = true;
    registerRoundFinalizer(async () =>
      (await sitePluginsEnabled()) ? buildRoundHints() : undefined,
    );
  }
}

/** A plugin the Agent already called needs no hint in that space. */
export function notePluginUsed(
  spaceId: number,
  taskName: string | undefined,
  pluginId: string,
): void {
  if (isStaleRound()) return;
  usedThisRound.add(seenKey(spaceId, taskName, pluginId));
}

export async function buildRoundHints(
  resolveUrl: (
    page: PageLike,
    task: TaskLike,
  ) => Promise<string | undefined> = targetUrl,
): Promise<RoundFinalizerResult | undefined> {
  if (!hintsEnabled() || touched.size === 0) return undefined;
  const seenPath = pluginPaths().hints;
  const seenBefore = pruneSeen(readJsonFile<SeenFile>(seenPath) || {});
  // Only plugins that run now: official ones not downloaded yet are hinted
  // once background maintenance has installed them, and a plugin built for
  // another plugin API never runs here.
  const hintable = knownPlugins().filter(
    (plugin) =>
      plugin.manifest && plugin.installed && isApiCompatible(plugin.manifest),
  );
  // A space that already saw (or used) every plugin needs no URL lookup.
  const pages = [...touched.values()].filter(({ page, task }) =>
    hintable.some((plugin) => {
      const key = seenKey(page.spaceId, task.name, plugin.id);
      return !usedThisRound.has(key) && seenBefore[key] === undefined;
    }),
  );
  const located: Array<{ page: PageLike; task: TaskLike; url: URL }> = [];
  for (const { page, task } of pages) {
    const url = webUrl(await resolveUrl(page, task).catch(() => undefined));
    if (url) located.push({ page, task, url });
  }
  if (located.length === 0) return undefined;

  const plugins = hintable;
  const shown: SeenFile = {};
  const now = Date.now();
  const blocks: string[] = [];
  for (const { page, task, url } of located) {
    const host = url.hostname;
    const matches = plugins.filter((plugin) =>
      siteMatches(url, plugin.manifest!.domains),
    );
    const fresh = matches.filter((plugin) => {
      const key = seenKey(page.spaceId, task.name, plugin.id);
      return (
        !usedThisRound.has(key) &&
        seenBefore[key] === undefined &&
        shown[key] === undefined
      );
    });
    if (fresh.length === 0) continue;
    for (const plugin of fresh)
      shown[seenKey(page.spaceId, task.name, plugin.id)] = now;
    blocks.push(
      formatHint(
        page.label,
        host,
        fresh.map((p) => p.manifest!),
        siteFilter(
          url,
          fresh.map((p) => p.manifest!),
        ),
      ),
    );
  }
  if (blocks.length === 0) return undefined;
  return {
    text: blocks.join(""),
    // Recorded only once the output accepted the hint: a hint computed after
    // the round's deadline is dropped and must be offered again next time.
    commit() {
      try {
        // Another round may have recorded hints since this one read the
        // file; merge into the current file instead of overwriting it.
        // Never wait for the lock: this runs outside the round's deadline.
        withStoreLock(
          () => {
            const current = pruneSeen(readJsonFile<SeenFile>(seenPath) || {});
            writeJsonFile(seenPath, { ...current, ...shown });
          },
          { waitMs: 0 },
        );
      } catch {
        // Without a writable home, or while another process holds the
        // store lock, the hint may repeat; it still helps.
      }
    },
  };
}

/**
 * The plugins() filter that finds the hinted plugins again: the host, plus
 * the path prefix when a plugin is scoped to one (google.com/maps).
 */
export function siteFilter(url: URL, manifests: PluginManifest[]): string {
  for (const manifest of manifests) {
    for (const domain of manifest.domains) {
      const slash = domain.indexOf("/");
      if (slash > 0 && siteMatches(url, [domain]))
        return `${url.hostname}${domain.slice(slash)}`;
    }
  }
  return url.hostname;
}

export function formatHint(
  label: string,
  host: string,
  manifests: PluginManifest[],
  site = host,
): string {
  const lines: string[] = [];
  let shown = 0;
  let total = 0;
  for (const manifest of manifests) {
    for (const [name, command] of Object.entries(manifest.commands)) {
      total += 1;
      if (shown >= MAX_COMMANDS) continue;
      shown += 1;
      const optional = schemaOptionalArgs(command.args);
      lines.push(
        `  ${schemaCallExample(`${manifest.id}/${name}`, command.args)} → ${schemaResultShape(command.returns)}  ${command.description}${optional ? ` Optional: ${optional}.` : ""}`,
      );
    }
  }
  const more = total > shown ? ` (${total - shown} more)` : "";
  const ids = manifests.map((manifest) => manifest.id).join(", ");
  return (
    `[ego-browser:plugins] Page ${label} is on ${host}. Site plugin ${ids} returns structured data without hand-written scraping; prefer it when it fits the task:\n` +
    `${lines.join("\n")}\n` +
    `  plugins(${JSON.stringify(site)}) shows every command and argument${more}. On a plugin error, follow its "Next:" line.\n`
  );
}

async function targetUrl(
  page: PageLike,
  task: TaskLike,
): Promise<string | undefined> {
  if (!page.targetId) return undefined;
  // The round-status refresh just read the tab inventory; reuse its URL.
  const known = roundStatusPageUrl(page.spaceId, page.targetId);
  if (known) return known;
  // A browser-level call: unlike Runtime.evaluate it answers even when the
  // page is busy or shows a JavaScript dialog.
  const result = await task.cdp(
    "Target.getTargetInfo",
    { targetId: page.targetId },
    { timeout: 1_000 },
  );
  return result?.targetInfo?.url;
}

function seenKey(
  spaceId: number,
  taskName: string | undefined,
  pluginId: string,
): string {
  // Space ids restart with the browser: key by browser instance as well, so
  // a reused id or task name in another run still gets its hint.
  return `${runtimeInstanceId()}:${spaceId}:${taskName ?? ""}:${pluginId}`;
}

function pruneSeen(seen: SeenFile): SeenFile {
  const now = Date.now();
  const entries = Object.entries(seen)
    .filter(([, time]) => typeof time === "number" && now - time < SEEN_TTL_MS)
    .sort((a, b) => b[1] - a[1])
    .slice(0, SEEN_MAX_ENTRIES);
  return Object.fromEntries(entries);
}

/** Clear round state. Real rounds get a fresh process; tests reuse one. */
export function resetHints(): void {
  touched.clear();
  usedThisRound.clear();
  finalizerRegistered = false;
}
