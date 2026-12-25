import { assertCurrentRound, isMcpMode } from "../mcp-context.js";
import { randomInt } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";

import { state } from "../state.js";
import { cdp, runtimeValue } from "../cdp-eval.js";
import {
  browserEgo,
  browserSnapshotRefsToRefMap,
  drainBrowserEvents,
  ensureSession,
  isBrowserRuntime,
} from "../browser-runtime.js";
import { assertCliHelper, invokeEgo } from "../ego-errors.js";
import { resolveElementCenter } from "../element-resolver.js";
import { resolveInPageFrames } from "./element-ops.js";
import {
  browserRefMap,
  ensureRefMapForRef,
  registerSnapshotForRefRefresh,
} from "../ref-state.js";

export type SnapshotOptions = {
  scope?: "only_within_viewport" | "full_page" | "subtree";
  root?: number;
  /**
   * Frame that owns `root`. Backend node ids are only unique per renderer, so
   * without it native snapshot prefers a main-document node with the same id.
   */
  frameId?: string;
  includeActionMarks?: boolean;
  includeStableLocator?: boolean;
};

type ScreenshotClip = {
  x: number;
  y: number;
  width: number;
  height: number;
  origin?: "viewport" | "document";
  scale?: number;
};

export type ScreenshotScale = "css";

export type CaptureScreenshotOptions = {
  full?: boolean;
  raw?: boolean;
  clip?: ScreenshotClip;
  scale?: ScreenshotScale;
};

export async function drainEvents() {
  const sessionId = isBrowserRuntime() ? await ensureSession() : undefined;
  return drainBrowserEvents(sessionId);
}

export async function captureSnapshot(
  options: SnapshotOptions = {},
  page?: { targetId: string },
) {
  const request = page
    ? {
        ...options,
        ...page,
        deferRefText: true,
        ...(options.scope === "only_within_viewport"
          ? { includeViewportHint: true }
          : {}),
      }
    : options;
  return invokeEgo("snapshot", () => browserEgo().snapshot(request));
}

export async function snapshot(options: SnapshotOptions = {}) {
  const result = await captureSnapshot(options);
  // Only v1 publishes native ids. A Page subtree can reuse those ids for
  // unrelated nodes before its own registry assigns the public refs.
  browserSnapshotRefsToRefMap(browserRefMap, result.refs || []);
  return result;
}

registerSnapshotForRefRefresh(() => snapshot());

export const snapshotRaw = snapshot;

/**
 * Return snapshot content with agent-friendly defaults.
 * @param {{scope?: "only_within_viewport"|"full_page"|"subtree", root?: number, includeActionMarks?: boolean, includeStableLocator?: boolean}} [options]
 * @returns {Promise<string>}
 */
export async function snapshotText(
  options: Omit<SnapshotOptions, "frameId"> = {},
) {
  const result = await snapshot({
    scope: options.scope ?? "full_page",
    ...(options.root === undefined ? {} : { root: options.root }),
    includeActionMarks: options.includeActionMarks ?? true,
    includeStableLocator: options.includeStableLocator ?? true,
  });
  return result.content || "";
}

export async function elementCenter(selectorOrRef) {
  await ensureRefMapForRef(selectorOrRef);
  return resolveInPageFrames(selectorOrRef, (iframeSessions) =>
    resolveElementCenter(
      { sendRaw: cdp },
      undefined,
      browserRefMap,
      selectorOrRef,
      iframeSessions,
    ),
  );
}

/**
 * Directory and name for a screenshot taken without an explicit path.
 *
 * The embedded host runs every script in one long-lived Node process, giving
 * each run its own `globalThis` but sharing `process.env`, `os.tmpdir()` and
 * the pid. A host that needs per-run output sets
 * `globalThis.EGO_BROWSER_OUTPUT_DIR` to an absolute directory; a random
 * six-digit suffix keeps concurrent runs in the shared default directory from
 * overwriting each other while staying short enough to read back easily.
 */
function defaultScreenshotPath(): string {
  const outputDir = (globalThis as { EGO_BROWSER_OUTPUT_DIR?: unknown })
    .EGO_BROWSER_OUTPUT_DIR;
  let directory = tmpdir();
  if (outputDir !== undefined) {
    // Same rule as an explicit screenshot path: the Node context does not run
    // in the caller's working directory, so a relative directory would land
    // somewhere unexpected (or fail with EPERM on Windows).
    if (
      typeof outputDir !== "string" ||
      outputDir.length === 0 ||
      !isAbsolute(outputDir)
    ) {
      throw new TypeError(
        "globalThis.EGO_BROWSER_OUTPUT_DIR must be an absolute directory path",
      );
    }
    directory = outputDir;
  }
  const suffix = String(randomInt(0, 1_000_000)).padStart(6, "0");
  return join(directory, `ego-browser-shot-${suffix}.png`);
}

export async function captureScreenshot(
  path?: string,
  options: CaptureScreenshotOptions = {},
) {
  // A direct SDK import bypasses helperContext. MCP captures must use Page
  // so that the destination and file budget are checked before any write.
  assertCliHelper("captureScreenshot");
  assertScreenshotScale(options.scale);
  const sessionId = isBrowserRuntime() ? await ensureSession() : undefined;
  return captureScreenshotForSession(path, options, sessionId);
}

/**
 * Capture a screenshot through one explicit target session. Page objects use
 * this entry point so another active tab cannot affect evaluation or capture.
 */
export async function captureScreenshotForSession(
  path?: string,
  options: CaptureScreenshotOptions = {},
  sessionId?: string,
  record?: (bytes: Buffer) => Promise<void>,
) {
  assertScreenshotScale(options.scale);
  const outputPath = path ?? defaultScreenshotPath();
  const full = options.full ?? false;
  // Read the scroll position and pixel ratio together on the target Page.
  // Only a full document capture needs the document's layout dimensions.
  const dimensions =
    full && !options.clip
      ? "w:document.documentElement.scrollWidth,h:document.documentElement.scrollHeight"
      : "w:innerWidth,h:innerHeight";
  const expression = `({dpr:window.devicePixelRatio,sx:scrollX,sy:scrollY,${dimensions}})`;
  const [evaluated, metrics] = await Promise.all([
    cdp("Runtime.evaluate", { expression, returnByValue: true }, sessionId),
    cdp("Page.getLayoutMetrics", {}, sessionId),
  ]);
  const info = runtimeValue(evaluated, expression);
  const dpr = Number(info.dpr) || 1;
  const { layoutViewport, visualViewport, cssVisualViewport } = metrics;
  const zoom = cssVisualViewport?.zoom ?? 1;
  // The physical layout origin is measured from the document's left edge
  // even in RTL. Derive its CSS scale from the two visual viewport widths.
  // Emulated DPR can differ from this ratio, and cssLayoutViewport rounds.
  const cssPerPixel =
    cssVisualViewport?.clientWidth / visualViewport?.clientWidth;
  const layout =
    Number.isFinite(cssPerPixel) && cssPerPixel > 0 && layoutViewport;
  const sx = layout ? layout.pageX * cssPerPixel : info.sx;
  const sy = layout ? layout.pageY * cssPerPixel : info.sy;

  // Existing CLI scripts supply document coordinates. The MCP viewport
  // default accepts getBoundingClientRect() without adding scroll twice.
  const clip: ScreenshotClip = options.clip ?? {
    x: 0,
    y: 0,
    width: info.w,
    height: info.h,
    origin: full ? "document" : "viewport",
  };
  const origin =
    clip.origin ?? (isMcpMode() && !full ? "viewport" : "document");
  let x = origin === "viewport" ? sx + clip.x : clip.x;
  const y = origin === "viewport" ? sy + clip.y : clip.y;
  // Chromium disables viewport emulation for a negative document x. A negative
  // viewport coordinate can still be valid after horizontal scrolling.
  if ((isMcpMode() || clip.origin) && x < 0) {
    if (x < -0.0001) {
      throw new RangeError(
        "Screenshot clip starts left of the document. Check clip.x and clip.origin.",
      );
    }
    x = 0; // Allow floating-point error at the left edge.
  }
  const { width, height } = clip;
  // A legacy clip.scale is a direct CDP scale. An explicit CSS scale wins
  // over raw, which affects output pixels only, never input coordinates.
  const raw = options.raw && options.scale === undefined;
  const scale = clip.scale ?? (raw ? 1 : 1 / dpr);
  const params = {
    format: "png",
    // CDP expects device-independent pixels. Browser zoom maps from CSS
    // pixels to that unit. Output scale accounts for the pixel ratio once.
    clip: {
      x: x * zoom,
      y: y * zoom,
      width: width * zoom,
      height: height * zoom,
      scale,
    },
    // Outside the visible area Chromium can return white or partly painted
    // pixels unless it records the whole document for this capture.
    captureBeyondViewport:
      full ||
      x < sx ||
      y < sy ||
      x + width > sx + info.w ||
      y + height > sy + info.h,
  };
  const result = await cdp("Page.captureScreenshot", params, sessionId);
  const bytes = Buffer.from(result.data, "base64");
  if (record) {
    await record(bytes);
  } else {
    await mkdir(dirname(outputPath), { recursive: true });
    assertCurrentRound();
    await state.writeFile(outputPath, bytes);
  }
  return outputPath;
}

function assertScreenshotScale(
  scale: unknown,
): asserts scale is ScreenshotScale | undefined {
  if (scale !== undefined && scale !== "css") {
    throw new TypeError("captureScreenshot scale must be css");
  }
}
