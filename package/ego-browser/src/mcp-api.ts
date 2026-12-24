// Both the installed globals and help must apply the same allowlist. Legacy
// helpers address the currently selected tab or space outside the Page model.
const globals = new Set([
  "profiles",
  "plugins",
  "installPlugin",
  "updatePlugin",
  "removePlugin",
  "runPluginMaintenance",
]);

export function isMcpGlobal(name: string): boolean {
  return globals.has(name);
}

export const MCP_TASK_HELP =
  'This helper is unavailable in this session. See help("egoRepl") for the session task.';
