import { PluginError } from "./errors.js";

/**
 * The browser's switch for site plugins. ego lite reports it through
 * ego.getFeatures() ({ sitePlugins }), backed by the kEgoSitePlugins feature
 * (chrome://flags "ego site plugins", off by default). While it is off, or on
 * a browser without getFeatures(), plugins are off as a whole: no hints, no
 * background downloads, and every plugin helper and page.runPlugin() throws.
 * Installed files stay, so plugins work again once the switch is on.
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

/** Throw the error the Agent sees when it calls a plugin helper while off. */
export async function requireSitePlugins(): Promise<void> {
  if (await sitePluginsEnabled()) return;
  throw new PluginError(
    "PLUGINS_DISABLED",
    "site plugins are not enabled in this browser",
  );
}
