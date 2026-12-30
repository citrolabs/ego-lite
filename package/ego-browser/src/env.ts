import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadEnvFile as loadNodeEnvFile } from "node:process";
import { fileURLToPath } from "node:url";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SRC_DIR, "..");

export function agentWorkspace() {
  if (process.env.EGO_BROWSER_AGENT_WORKSPACE) {
    return resolvePath(process.env.EGO_BROWSER_AGENT_WORKSPACE);
  }

  const bundledSkill = resolve(SRC_DIR, "agent-skills", "ego-browser");
  if (existsSync(bundledSkill)) {
    return bundledSkill;
  }

  return resolve(REPO_ROOT, "..", "..", "skills", "ego-browser");
}

/**
 * Root of the per-user state ego-browser keeps between rounds: Page ledgers
 * and the shared download directory.
 */
export function runtimeStateDir() {
  return resolvePath(
    process.env.EGO_BROWSER_STATE_DIR ||
      join(homedir(), ".ego-browser", "state"),
  );
}

/**
 * Root of installed and locally developed tools. Toolsets are user
 * data, so they live next to the runtime state rather than inside it.
 */
export function toolHomeDir() {
  return resolvePath(
    process.env.EGO_BROWSER_TOOL_HOME ||
      join(homedir(), ".ego-browser", "tools"),
  );
}

/**
 * Where toolsets lived while they were called site plugins, or undefined
 * when the tool home is overridden (tests, a custom location).
 */
export function legacyPluginHomeDir() {
  if (process.env.EGO_BROWSER_TOOL_HOME) return undefined;
  return join(homedir(), ".ego-browser", "plugins");
}

function resolvePath(path) {
  if (path.startsWith("~")) {
    return resolve(
      process.env.HOME || process.env.USERPROFILE || ".",
      path.slice(1),
    );
  }
  return resolve(path);
}

function loadEnvFile(path) {
  if (!existsSync(path)) {
    return;
  }
  loadNodeEnvFile(path);
}

export function loadEnv() {
  loadEnvFile(resolve(REPO_ROOT, ".env"));
  loadEnvFile(resolve(agentWorkspace(), ".env"));
}
