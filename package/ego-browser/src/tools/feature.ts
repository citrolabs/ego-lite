import { ToolError } from "./errors.js";

/**
 * The browser's switch for toolsets. ego lite reports it through
 * ego.getFeatures() ({ sitePlugins }), backed by the kEgoSitePlugins feature
 * (chrome://flags "ego site plugins", off by default); the browser keeps the
 * name the feature had before toolsets were called tools. While it is off, or
 * on a browser without getFeatures(), toolsets are off as a whole: their tools
 * are not listed or run, nothing is downloaded in the background, and every
 * toolset helper throws. Installed files stay, so toolsets work again once
 * the switch is on. Tools a website registers itself do not depend on it.
 */

type FeaturesRuntime = {
  getFeatures?: () => unknown | Promise<unknown>;
};

/** getFeatures() answers from the Node process without a browser round trip. */
const FEATURES_PROBE_MS = 500;

// The switch only changes when the browser restarts, which also restarts the
// Node process; ask each runtime once.
const answers = new WeakMap<object, Promise<boolean>>();

export function sitePluginsEnabled(
  ego: unknown = (globalThis as { ego?: unknown }).ego,
): Promise<boolean> {
  if (!ego || typeof ego !== "object") return Promise.resolve(false);
  let answer = answers.get(ego);
  if (!answer) {
    answer = readSwitch(ego as FeaturesRuntime);
    answers.set(ego, answer);
  }
  return answer;
}

async function readSwitch(ego: FeaturesRuntime): Promise<boolean> {
  if (typeof ego.getFeatures !== "function") return false;
  // A referenced timer: the round must not end while the answer is pending.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const features = (await Promise.race([
      ego.getFeatures(),
      new Promise((resolve) => {
        timer = setTimeout(resolve, FEATURES_PROBE_MS);
      }),
    ])) as { sitePlugins?: unknown } | undefined;
    return features?.sitePlugins === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Throw the error the Agent sees when it calls a toolset helper while off. */
export async function requireSitePlugins(): Promise<void> {
  if (await sitePluginsEnabled()) return;
  throw new ToolError(
    "TOOLS_DISABLED",
    "tools are not enabled in this browser",
  );
}
